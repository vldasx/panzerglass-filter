# Entscheidungen — PanzerGlas Filter

Kurzes Protokoll der Entscheidungen während der Umsetzung. Neueste unten.

## E1 — Modell: v3 statt v1

**Entscheidung:** `bardsai/eu-pii-anonimization-multilang-v3`, INT8 (`onnx/model_quantized.onnx`).

Geprüft auf der Modellkarte (Dez. 2026):

| | v1 (ursprünglich) | v3 |
|---|---|---|
| Lizenz | Apache-2.0 | Apache-2.0, ohne Zugangsbeschränkung |
| Basis | XLM-RoBERTa base | jhu-clsp/mmBERT-base (ModernBERT), 307 Mio. Parameter |
| ONNX | `model.onnx`, `model_quantized.onnx` | `onnx/model.onnx` (FP32, 1,2 GB), `onnx/model_quantized.onnx` (dynamisches INT8, ca. 0,3 GB) |
| Labels | 36 Klassen, BIO | 37 Entitätstypen, BIO (Liste in `config.json` → `id2label`) |
| Kontext | 512 | bis 8192; Karte empfiehlt 512-Token-Fenster, 128 Überlappung |
| PIIMB Masking F2 (Mittel aus 6 Sätzen) | 0,685 | 0,927 |
| Echttext strikt (455 Bereiche) | 0,885 | 0,980 |

Lizenz, ONNX-Verfügbarkeit und Größe passen, die Qualität ist klar besser, also v3.
Zurückwechseln ist eine Zeile: `MODEL_ID` in `src/shared/config.ts` (der Decoder liest die Labels aus `id2label`, daher geht auch v1).
Zuerst INT8; auf `MODEL_DTYPE = 'fp32'` nur wechseln, wenn der DE/EN-Testsatz es verlangt.

**Noch nicht geprüft:** ein echter Inferenzlauf mit v3 im Browser. Hugging Face war aus der Build-Umgebung nicht erreichbar,
der erste echte Modell-Ladevorgang passiert daher auf deinem Rechner. transformers.js 4.3.2 enthält `ModernBertForTokenClassification`.

## E2 — Laufzeit: transformers.js 4.3.2 (WASM), nicht direkt onnxruntime-web

transformers.js liefert Tokenizer, Modell-Laden, Cache-API-Caching und Fortschrittsereignisse. Nur dafür wird es genutzt;
Pipelines werden nicht verwendet, weil die Token-Klassifikations-Pipeline keine Zeichen-Offsets und kein Schiebefenster hat.

- ORT-WASM wird aus der Erweiterung geladen (`dist/ort/`). transformers.js nutzt standardmäßig ein jsDelivr-CDN und blob:-URLs
  für die WASM-Fabrik; beides ist abgeschaltet (`wasmPaths` → URL der Erweiterung, `useWasmCache = false`). MV3 verbietet Fremdcode ohnehin.
- Das Manifest setzt COOP/COEP für Seiten der Erweiterung → Offscreen-Dokument ist `crossOriginIsolated` → mehrfädiges WASM (bis 4 Threads).
  In Chrome geprüft: `crossOriginIsolated === true`.
- Gerät ist `wasm`. WebGPU kann später für mehr Tempo ausprobiert werden (`device: 'webgpu'`), WASM ist die sichere Vorgabe.

## E3 — Offsets und Dekodierung

transformers.js-Tokenizer liefern keine Offset-Zuordnung, daher baut `align.ts` die Zuordnung Token → Zeichen neu auf, indem
Token-Bytes gegen den UTF-8-Text abgeglichen werden (behandelt SentencePiece `▁`, `<0xNN>`-Byte-Fallback und GPT-2-Byte-BPE;
synchronisiert sich bei Abweichungen neu).

Die Dekodierung (`decode.ts`) folgt dem Referenz-Decoder der Modellkarte (`pii_detector.py`) auf Wortebene: Wörter getrennt an
Leerraum und `,;|"<>()[]{}*^`, Randsatzzeichen entfernt; pro Wort Mittelwert der Token-Wahrscheinlichkeiten; Label = argmax über
{O, Entitätstypen}; benachbarte Wörter gleichen Typs werden über leichte Satzzeichen verbunden, außer das nächste Wort beginnt
mit einem starken `B-` (≥ 0,5); Formatprüfungen (Telefon ≥ 5 Ziffern, Kennnummern ≥ 2 Ziffern, Links müssen wie Links aussehen);
E-Mails per Regex gewinnen immer. Danach die Schwelle der Spezifikation: Bereichswert (mittlere Entitätswahrscheinlichkeit) < 0,5 → unverändert.

Fenster: 512 Token inkl. Spezial-Token, 128 Überlappung, Schnitt an einem Satzende, wenn eines in den letzten 128 Token liegt;
Token-Wahrscheinlichkeiten aus überlappenden Fenstern werden gemittelt.

## E4 — Kennungen

- Format `[KURZ_n]`, Zähler **pro Label**: `[PERSON_1]`, `[PERSON_2]`, `[EMAIL_1]`. (Ein globaler Zähler wäre in `tagger.ts` leicht umzustellen.)
- Kurznamen: eine Tabelle in `src/shared/labels.ts`. Unbekannte Labels behalten den Namen des Modells.
- Konsistenzschlüssel = Wert getrimmt, Leerraum zusammengefasst, kleingeschrieben. Der Schlüssel ist label-unabhängig: Gibt das
  Modell demselben Wert später ein anderes Label, behält er seine erste Kennung.
- `IGNORED_LABELS` in der Konfiguration ist leer: Jede Klasse, die das Modell ausgibt, wird ersetzt, auch `DATE_TIME` und
  `FINANCIAL_AMOUNT`. **Offene Frage:** Sollen allgemeine Daten/Beträge unverändert bleiben? Das betrifft „Text ohne personenbezogene Daten darf sich nicht ändern“.

## E5 — Wo der Zustand liegt

- Die Offscreen-Engine hält keine Nutzerdaten.
- Der Service Worker besitzt die Kennungstabelle der Sitzung und das „letzte gefilterte Ergebnis“ pro Tab in `chrome.storage.session`
  (nur Arbeitsspeicher, beim Schließen des Browsers gelöscht, übersteht Neuladen). Zugriffsebene bleibt `TRUSTED_CONTEXTS`, Content-Scripts
  und Seiten können es nicht lesen.
- Die Scheibe hält Entwurf und Verlauf pro Tab in `chrome.storage.session` (`ui:<tabId>`), gelöscht beim Schließen des Tabs.
- Kein `localStorage`, keine IndexedDB für Nutzerdaten. Die Cache API enthält nur Modelldateien.

## E6 — Garantie: Nur gefilterter Text erreicht die Website

- Weg des Rohtexts: Scheiben-iframe → `chrome.runtime` → Service Worker → eigener Port → Offscreen. Nie `postMessage`, nie Broadcast.
- Beim Senden schickt die Scheibe nur eine **Ergebnis-ID**. Der Service Worker sucht seine eigene Kopie des gefilterten Texts zu
  dieser ID und gibt sie an den Frame mit dem Ziel. Eine veraltete ID wird abgelehnt. Auch `Input.insertText` über `chrome.debugger`
  nutzt die Kopie des Service Workers, nie Text von der Seite.
- Das Einfügen **ersetzt** den Feldinhalt und wird geprüft (muss dem gefilterten Text entsprechen), bevor ein Sendeschritt läuft.
- `postMessage` zwischen Scheibe und Content-Script trägt nur Koordinaten und Zustände; das Content-Script prüft
  `event.source === iframe.contentWindow && event.origin === Herkunft der Erweiterung`.

## E7 — Ziehen und Ablegen

- Die kleine Scheibe ist der iframe selbst; beim Ziehen bewegt die Elternseite den iframe unter dem Zeiger.
- Pointer-Capture überlebt das Verlassen eines Out-of-Process-iframes nicht, daher zeigt die Elternseite beim Ziehen eine
  durchsichtige Abdeckung über den ganzen Viewport (in unserem geschlossenen Shadow-Root), die den Zeiger empfängt.
- Verschachtelte Frames: Der oberste Frame gibt den Ablegepunkt (nur Koordinaten) an den iframe unter dem Zeiger weiter; dessen
  Content-Script findet das Feld und meldet es beim Service Worker an (nur während der oberste Frame darauf wartet, 1,5 s).
- `backdrop-filter` im iframe sieht die Seite nicht, daher zeichnet die Elternseite Weichzeichnung und Abdunklung
  (ein „pane“-Element unter der Scheibe); der iframe zeichnet Tönung, Kante, Schatten und Gravur.

## E8 — Sendekette

Reihenfolge in `SEND_CHAIN` (Konfiguration): synthetisches Enter → echtes Enter über `chrome.debugger` → Klick auf Senden-/Send-/Submit-Knopf
→ `form.requestSubmit()`. Erfolg = Feld entfernt, geleert oder enthält den Text nicht mehr (800 ms Abfrage).
Hat das echte Enter nur eine neue Zeile eingefügt, wird das Feld vor dem nächsten Schritt wieder auf genau den gefilterten Text gesetzt.
Der Debugger wird pro Aktion angehängt und sofort wieder gelöst.

## E9 — Build

Vite 8 ohne CRXJS: ein Build für Erweiterungsseiten + Modul-Service-Worker, ein zweiter für das Content-Script als klassisches IIFE
(MV3-Content-Scripts können keine ES-Module sein). `scripts/postbuild.mjs` kopiert Manifest und ORT-Dateien.
Kein UI-Framework; die Scheibe sind rund 400 Zeilen reines TypeScript.

## E10 — Glasdesign A („Floatglas“), Version 1.0.2

Aus vier Vorschlägen gewählt (Floatglas, satiniert, dickes Panzerglas, Riffelglas). Überall eckige Kanten, hell bläulich-grüne Tönung,
grüne Glaskante, feine Körnung (Inline-SVG `feTurbulence`), Weichzeichnung der Seite auf 6 px und Abdunklung auf 22 % reduziert,
damit das Glas durchsichtiger wirkt. Die kleine Scheibe ist ein 132-px-Quadrat am rechten Rand, senkrecht mittig.
Mattweißes „i“ (Info) und „?“ (Hilfe) rechts auf beiden Scheiben; die Texte der Blasen stehen in `src/shared/about.ts`.
Für eine Blase an der kleinen Scheibe wird der iframe nach links vergrößert (`tip`-Modus); ein eigenes `tilepane` hält die
Weichzeichnung nur unter der Scheibe.

## E11 — Name, Sprache, Lizenz

- Name **PanzerGlas Filter**: groß „PanzerGlas“, darunter klein „Filter“. Name und Untertitel stehen an einer Stelle (`src/shared/about.ts`).
  Hinweis: „PanzerGlass“ ist eine eingetragene Marke eines Herstellers von Displayschutzgläsern; vor einer Veröffentlichung im
  Chrome Web Store sollte das geprüft werden.
- Alle sichtbaren Texte und die Dokumentation auf Deutsch. Quelltext-Bezeichner und Code-Kommentare bleiben Englisch.
- Lizenz **PolyForm Strict 1.0.0**: kostenlos für nicht-kommerzielle Zwecke, keine Weitergabe, keine Änderungen.
  Das Modell selbst bleibt unter seiner eigenen Lizenz Apache-2.0 und wird nicht mitgeliefert, sondern von Hugging Face geladen.

## E12 — Große Änderung 1: gefilterter Text wartet im Feld der Website

- Nach dem ersten Enter fügt der Service Worker (über das Content-Script des Ziel-Frames) den gefilterten Text ein, **ohne zu senden**.
  Es gelten dieselben Garantien wie in E6: nur die Kopie des Service Workers, nur zur aktuellen Ergebnis-ID.
- Die Elternseite verkleinert den iframe auf genau die Scheibe und legt ihn über das Ziel (bzw. das iframe, das es enthält);
  keine Abdunklung, keine Abdeckung, daher bleibt die Website bedienbar.
- Das Content-Script fragt das Feld alle 250 ms ab. „Gesendet“ = Feld leer oder aus dem DOM entfernt. Bearbeitet der Nutzer
  den Text dort, wird nichts gemeldet.
- Klick auf den Text in der Scheibe, Esc oder × entfernen den Text wieder aus dem Feld, aber nur, wenn dort noch genau der
  gefilterte Text steht (eigene Eingaben des Nutzers werden nicht gelöscht).
- Zurück zum alten Ablauf: `STAGE_IN_FIELD = false` in `src/shared/config.ts`, oder Rückkehr zum Commit
  „Umbenennung in PanzerGlas Filter …“ (Stand direkt vor dieser Änderung).
- E2E-Tests: Senden über den Knopf der Website, Klick auf den Text (Feld wird geleert), Esc (Feld wird geleert).

## E13 — Ausnahmen und Bearbeiten im gefilterten Text

- Jede Ersetzung ist ein nicht editierbarer „Chip“ (durchgestrichenes Original, roter Kreis ✕, grüne Kennung), der seinen
  Originalwert kennt. Die Scheibe bleibt beim Bearbeiten im gefilterten Text; der Originaltext wird aus Text und Chips
  wieder zusammengesetzt und beim nächsten Enter neu gefiltert. Der eigene Senden-Knopf entfällt im Feld-Ablauf.
- Roter Kreis → Fenster „Dem LLM zeigen und zu den Ausnahmen hinzufügen?“:
  *Ja, immer erlauben* speichert den normalisierten Wert in `chrome.storage.local` (`exceptions`) — die einzigen Nutzerdaten
  auf der Festplatte, vom Nutzer ausdrücklich gewählt, im „i“ einzeln löschbar. *Nur dieses Mal* gilt bis zum Senden
  (Sitzungsspeicher). Danach wird neu gefiltert; freigegebene Werte erscheinen mit ✓ und werden nicht ersetzt.

## E14 — Kleine Scheibe verschiebbar, Ein/Aus über das Symbol

- (Ersetzt durch E15.) Ursprünglich: unten links, Griff ≡ zum Verschieben am Rand.
- Symbol in der Chrome-Leiste (Glasquadrat mit „P“). Klick schaltet `enabled` in `chrome.storage.local` um; aus = graues Symbol,
  Badge „AUS“, Scheibe auf allen Seiten ausgeblendet, offene Scheibe wird ohne Senden geschlossen.

## E15 — Große Scheibe in voller Höhe, kleine Scheibe frei, ✕ zum Ausschalten

- Beim Schreiben reicht die große Scheibe vom oberen bis zum unteren Rand des Fensters (bester Überblick).
  Erst Enter legt den Text ins Feld der Website und hebt die Scheibe an (`placeStaged`: oberhalb des Feldes, die letzten 76 px
  des Feldes mit Senden-Knopf bleiben sichtbar, mindestens 45 % der Fensterhöhe). Klick in den Text = wieder volle Höhe.
  Beim erneuten Öffnen wird nicht automatisch ins Feld gelegt. Keine inneren Scrollleisten außer dem Verlauf.
- Kleine Scheibe unten rechts. Frei über den ganzen Bildschirm ziehbar; ohne Eingabefeld darunter bleibt sie liegen
  (`tilePos {x, y}` in `chrome.storage.local`, beim Ändern der Fenstergröße in den sichtbaren Bereich geklemmt).
- Der Griff ≡ entfällt; an seiner Stelle ein ✕, das `enabled = false` setzt. Wieder ein über das Symbol in der Chrome-Leiste.

## E16 — Kleine Scheibe 172 × 92 px, ✕ rechts, schnelles Ziehen

- Kleine Scheibe 30 % breiter und 30 % niedriger (172 × 92 px). ✕, „i“ und „?“ stehen untereinander rechts.
- Schnelles Ziehen: Das Glas setzt beim Drücken sofort Pointer Capture (ohne Umweg über die Seite) und meldet
  Bildschirmkoordinaten; die Seite rechnet sie mit einem beim Start festgelegten Versatz um. Bildschirmkoordinaten
  verschieben sich nicht mit dem iframe, daher kein Zittern. Der Schild der Seite liefert dieselben Werte als zweite Quelle.
- Abgelegte Scheibe über einem Feld: Die Scheibe steht über dem Feld, sobald darüber mindestens 220 px Platz sind
  (z. B. das mittige Feld bei claude.ai); darunter nur, wenn das Feld ganz oben im Fenster sitzt.
- Maßgeblich ist der **sichtbare** Teil des Feldes: Bei langem Text scrollt der Text im Eingabekasten (Kimi, Claude),
  das Editierelement selbst beginnt dann weit oberhalb des Fensters. Ohne diese Korrektur landete die Scheibe unter dem Feld.
- Prüfung: Claude in Chrome entfernt die iframes anderer Erweiterungen aus den Tabs, die es steuert; die Scheibe ist dort
  nicht sichtbar. Geprüft wird daher mit der echten Erweiterung auf Nachbauten mit den im Browser des Nutzers gemessenen
  Maßen von ChatGPT, Claude und Kimi (1536 × 650).

## E17 — Installation (geplant): Modell und gemeinsame Dateien in einem gemeinsamen Ordner

- Heute liegt das Modell im Cache Storage der Erweiterung im Chrome-Profil (pro Browser-Profil, für den Nutzer unsichtbar).
- Der geplante Windows-Installer legt das Modell (~300 MB) in einen gemeinsamen, sichtbaren Ordner
  (z. B. `C:\Program Files\PanzerGlas Filter\`), zusammen mit den gemeinsamen Dateien, die alle Browser nutzen
  (Modell, Tokenizer, Engine/WASM, gemeinsame Konfiguration und Ausnahmen). Die Erweiterungen der einzelnen Browser
  greifen darauf zu, statt jeweils eine eigene Kopie zu laden. Zugriffsweg (Native Messaging oder lokaler Dienst) wird
  in der Installer-Phase entschieden.

## E18 — Windows-Installer und PanzerGlas Filter Dienst (Version 2.1.0)

Umsetzung von E17. Ein `PanzerGlasFilter-Setup-2.1.0.exe` (NSIS, Deutsch, ca. 50 MB) installiert nach
`C:\Program Files\PanzerGlas Filter\`:

| Ordner / Datei | Inhalt |
|---|---|
| `dienst\` | PanzerGlas Filter Dienst: `panzerglas-dienst.exe` (Node.js 22 für Windows, umbenannt), `main.mjs`, ONNX Runtime (nativ), koffi |
| `model\bardsai\eu-pii-anonimization-multilang-v3\` | Modell, während der Installation von Hugging Face geladen (Fortsetzen nach Abbruch, SHA-256 aus `X-Linked-ETag`) |
| `erweiterung\chrome\`, `erweiterung\firefox\` | dieselbe Erweiterung für Chrome/Edge/Opera bzw. Firefox |
| `Anleitung.html` | die Klicks zum Einschalten der Erweiterung pro Browser |

- **Zugriff auf das Modell: Native Messaging.** Eine Erweiterung darf keine beliebigen Dateien lesen. Der Installer meldet den Dienst als
  Native-Messaging-Host `com.zgnsoftware.panzerglas_filter` an (Registry, 64- und 32-Bit-Ansicht): Google-Schlüssel (Chrome, Opera),
  Edge-Schlüssel, Mozilla-Schlüssel (Firefox). Der Browser startet den Dienst selbst und spricht über eine private Pipe mit ihm;
  kein Port, kein Netzwerk. Der Dienst lädt nie etwas aus dem Netz (`allowRemoteModels = false`).
- **Dieselbe Engine.** `src/shared/engine-core.ts` enthält Laden + Analyse; das Offscreen-Dokument nutzt es mit WASM, der Dienst mit
  `onnxruntime-node` (`device: 'cpu'`). Ausrichtung, Dekodierung, Fenster sind unverändert.
- **Ablauf in der Erweiterung:** Der Service Worker fragt zuerst den Dienst (`hello`); ist er da und das Modell vorhanden, filtert der Dienst,
  sonst das Offscreen-Dokument wie bisher (z. B. ohne Installer oder ohne Modell). Die Garantien aus E6 bleiben: Rohtext nur
  Scheibe → Service Worker → Dienst; eingefügt wird nur die Kopie des Service Workers.
- **Fester Erweiterungs-ID:** `key` im Manifest → ID `nngddbbjoalafdnhojhedcmbombpnemp` (nur diese darf den Dienst starten).
  Achtung: Eine früher entpackt geladene Version hatte eine andere ID; deren Ausnahmen und Scheibenposition werden nicht übernommen.
- **Gemeinsame Ausnahmen:** `%APPDATA%\PanzerGlas Filter\ausnahmen.json` (Program Files ist für Benutzer schreibgeschützt).
  Beim ersten Kontakt wird die Liste des Browsers mit der gemeinsamen zusammengeführt, danach gilt die gemeinsame; Änderungen
  gehen sofort an den Dienst, vor jedem Filtern wird neu gelesen.
- **Echtes Enter ohne `chrome.debugger` (Firefox):** Der Dienst drückt Enter über `SendInput`, aber nur, wenn das Vordergrundfenster
  einem seiner Elternprozesse gehört (dem Browser, der ihn gestartet hat). Der Dienst tippt nie Text.
- **Firefox:** `dist-firefox/` (gleicher Code, Hintergrundskript statt Service Worker, ohne `offscreen`/`debugger`,
  ID `panzerglas-filter@zgn-software`). Vorläufig als temporäres Add-on; filtert seit E21 auch ohne Dienst.
- **Chrome/Edge/Opera:** Ohne Web Store darf ein Installer auf einem privaten Windows-Rechner keine Erweiterung selbst einspielen;
  daher „Entpackte Erweiterung laden“ aus `erweiterung\chrome`. Mit Web-Store-Eintrag kann der Installer sie später per Registry anbieten.
- **Ein Dienst pro Browser:** Jeder offene Browser startet seinen eigenen Prozess, der das Modell einmal in den Speicher lädt (ca. 0,3–0,6 GB).
- **Unsigniert:** Windows SmartScreen warnt beim ersten Start („Weitere Informationen“ → „Trotzdem ausführen“), bis ein
  Code-Signing-Zertifikat vorhanden ist.
- Bauen: `npm run build:installer` (Linux, braucht `nsis`, `imagemagick`). Die GitHub-Action `Windows-Installer` baut den Installer,
  installiert ihn still auf einem Windows-Rechner (mit echtem Modell-Download), filtert einen Beispieltext über den Dienst wie ein Browser
  und deinstalliert wieder.
- Name: Alle Hinweise auf den früheren Projektnamen sind entfernt; Version 2.1.0.

## E19 — Vertrieb: Web Store + Installer als Ergänzung

- Gewählt: Chrome Web Store (auch für Opera, Brave, Vivaldi) und Edge Add-ons als Hauptweg; der Windows-Installer bleibt optional
  für das gemeinsame Modell und das echte Enter in Firefox. Google Play scheidet aus (Chrome für Android hat keine Erweiterungen).
- Name im Store: „PanzerGlas Filter“. Hinweis auf die Marke „PanzerGlass“: siehe E11; das Risiko einer Beschwerde bleibt.
- `dist-store/` = `dist/` ohne `key` (die Stores vergeben eigene IDs). Paket: `PanzerGlasFilter-<Version>-webstore.zip`.
- Sobald die Store-IDs feststehen, kommen sie in `installer/store-ids.json`: Der Dienst erlaubt dann auch diese IDs, und der Installer
  schreibt die Registry-Schlüssel für externe Erweiterungen (`update_url` des jeweiligen Stores), sodass Chrome/Edge die Erweiterung
  beim nächsten Start anbieten. Ohne IDs bleibt alles wie in E18.

## E20 — Runde Dezember 2026: Knopf statt Enter, Filtern beim Tippen, eigene Listen

- **Name:** „PanzerGlas Filter“ (Glas = Scheibe, nicht Glass = Becher auf Englisch); Herausgeber
  „ZGN Software“. Native-Messaging-Name `com.zgnsoftware.panzerglas_filter`,
  Firefox-ID `panzerglas-filter@zgn-software`, Installationsordner `C:\Program Files\PanzerGlas Filter`.
- **Enter in der Scheibe = neue Zeile.** Übernommen wird mit dem Knopf unten rechts „Filterung fertig · übernehmen“
  (ist der Text seit dem letzten Filtern geändert: „Filtern und übernehmen“). Danach steht der gefilterte Text im Feld
  der Website und die Scheibe rückt nach oben wie bisher (STAGED); gesendet wird mit dem Knopf der Website.
- **Filtern beim Tippen:** nach jedem fertigen Wort (Leerzeichen, Satzzeichen, neue Zeile), nach Einfügen sofort,
  nach Löschen mit 700 ms Pause. Ältere Ergebnisse werden verworfen, wenn inzwischen weitergetippt wurde. Der Editor ist
  ein `contenteditable` mit Chips; die Schreibmarke bleibt beim Neuzeichnen erhalten.
- **Eigene Begriffe:** Wort oder Wortgruppe markieren → „＋ Platzhalter“ → vorgegebenen Platzhalter wählen oder eigenen
  eingeben (Großbuchstaben, Ziffern, `_`, höchstens 32 Zeichen). Treffer: ganze Wörter, Groß-/Kleinschreibung egal,
  beliebige Leerzeichen dazwischen; eigene Begriffe gewinnen gegen Modelltreffer im selben Bereich.
- **„Immer“ = gemeinsame Liste** in `<Programmordner>\daten\gemeinsam.json` (Version 2: `allowed`, `terms`, `placeholders`).
  Jeder Browser liest und schreibt sie über den Dienst; Schreiben mit Sperrdatei und atomarem Ersetzen. Der Installer
  gibt der Gruppe „Benutzer“ Schreibrechte auf `daten`. Die alte Liste `%APPDATA%\PanzerGlas Filter\ausnahmen.json`
  wird einmal übernommen. Ohne Dienst bleibt die Liste im Browser (`chrome.storage.local`) und wird beim ersten Kontakt
  mit dem Dienst in die gemeinsame Datei übernommen.
- **„Nur dieses Mal“** = bis zum Schließen des Browsers (`chrome.storage.session`), gilt für Freigaben und eigene Begriffe.
- Erlaubt und eigener Begriff schließen sich aus: Wer ein Wort erlaubt, entfernt es aus den eigenen Begriffen und umgekehrt.
- Die Listen stehen in der Info-Blase „i“: dort freigeben oder löschen.

## E21 — Firefox ohne Dienst

- Firefox hat keine Offscreen-Dokumente, aber die Hintergrundseite kann WASM ausführen. Ohne Dienst lädt sie die Engine
  beim ersten Filtern per `import()` (gleicher Code wie das Offscreen-Dokument, `src/offscreen/handler.ts`); das Modell kommt
  dann wie in Chrome von Hugging Face und liegt im Cache des Browsers. Damit ist die Erweiterung für addons.mozilla.org
  eigenständig; der Dienst bleibt für das gemeinsame Modell, die gemeinsamen Listen und das echte Enter.
- Firefox kann die Hintergrundseite nach längerer Pause beenden; dann lädt das Modell beim nächsten Filtern aus dem Cache neu.
- Mindestversion Firefox 140 (wegen `data_collection_permissions`).

## E22 — Ohne `debugger`

- Seit E20 sendet die Website selbst; ein echtes Enter der Erweiterung wird nicht mehr gebraucht. Die Berechtigung `debugger`
  ist entfernt (Chrome zeigt sonst eine Warnung, und die Store-Prüfung dauert länger).
- Lehnt ein Editor das Einfügen ab, kopiert die Scheibe den **gefilterten** Text in die Zwischenablage und sagt „mit Strg+V
  einfügen“. Der Code für `chrome.debugger` bleibt, läuft aber nur, wenn ein Build die Berechtigung wieder erhält.

## E23 — Versionsnummern

- Jede ausgelieferte Änderung bekommt eine neue Nummer (die Stores verlangen für jedes neue Paket eine höhere Version).
  Kleine Korrekturen: dritte Stelle (2.1.1), neue Funktionen: zweite Stelle (2.2.0).
- Stellen: `package.json` (daraus Installer und Dateinamen), `manifest.json`, `src/shared/about.ts`, `helper/src/main.ts`,
  `installer/files/Anleitung.html`, README, SPEC.
- 2.1.1: ohne `debugger` (E22), Kontaktadresse.

## E24 — Runde 2.2.0

- Herausgeber „ZGN Software“; Native-Messaging-Name `com.zgnsoftware.panzerglas_filter`, Firefox-ID `panzerglas-filter@zgn-software`
  (vor der ersten Einreichung bei Mozilla geändert; danach bleibt die ID fest).
- ✕/Esc, während der gefilterte Text im Feld der Website steht: Der Text bleibt dort, die Scheibe geht zu, der Eintrag kommt in den Verlauf.
  Nur das Ausschalten der Erweiterung nimmt ihn wieder heraus.
- Die gehobene Scheibe liegt nie mehr über dem Feld (vorher bis auf die letzten 76 px), lässt sich verschieben (oberer Rand) und in der
  Größe ändern (Ecke unten rechts). Die große Scheibe ebenso; ihre Größe wird gespeichert.
- Eigene Listen haben ein eigenes Symbol (Liste, unter „i“ und „?“) und eine eigene, scrollbare Blase; „i“ zeigt nur noch die Info.
  Die kleine Scheibe ist dafür 112 px hoch.
- Die Scheibe fragt den Modellzustand alle 1,5 s nach, solange „Modell wird geladen“ steht (Firefox kann Meldungen der
  Hintergrundseite verlieren); ein erfolgreiches Filtern gilt als „bereit“.

## E25 — 2.2.1: Dienst-Diagnose

- Die Erweiterung wartet beim ersten Kontakt bis zu 25 s auf den Dienst (vorher 5 s): Virenscanner prüfen die 70 MB große
  Laufzeit beim ersten Start oft länger. Fehlt der Dienst ganz, meldet der Browser das sofort; es wird nicht gewartet.
- Die Blase „i“ zeigt „Windows-Dienst: verbunden, Version …“ oder „nicht verbunden (Grund des Browsers)“.
- Gehobene Scheibe: Eine gespeicherte Größe der großen Scheibe galt auch dort und schob ✕ aus dem Bild; jetzt füllt sie immer ihr iframe.
- ✕, i, ? und Listen liegen über der Ladeanzeige und bleiben bedienbar.
- Einfügen filtert sofort (nicht erst nach dem nächsten Leerzeichen).

## E26 — 2.3.0: direkt ins Chatfeld, InteliGNZ Lab

- Kein Knopf „übernehmen“ mehr. Jedes fertige Wort wird 2 s danach gefiltert; der gefilterte Teil steht sofort im Feld der Website.
  Die letzten 3 Wörter warten, bis klar ist, ob sie eine Einheit sind (z. B. „Thomas“ + „Becker“). Eine Pause von 2 s,
  Einfügen und ✕/Esc schicken alles. Der Dienst (Service Worker) schneidet den gefilterten Text selbst zu und schneidet nie mitten
  in einer Ersetzung; dafür hält er nur Lage und Platzhalter der Ersetzungen, keinen Originaltext.
- Noch nicht im Feld: blau, gepunktet unterstrichen, leicht hinterlegt (Variante C, CSS Custom Highlight API, Chrome ≥ 105,
  Firefox ≥ 140). Unten „N Wörter in Arbeit …“ bzw. grüner Punkt „Gefilterter Text steht bereits im Chatfeld“.
- Die Scheibe sitzt von Anfang an über dem Feld (vorher erst nach dem Knopf). Sendet die Website, bleibt ein noch nicht übernommener Rest in der Scheibe.
- Rich-Text-Felder brauchen zum Füllen kurz den Fokus. Tasten, die in diesem Moment im Feld der Website ankämen, werden dort
  abgefangen und an die Scheibe zurückgegeben; danach bekommt die Scheibe den Fokus zurück. Textfelder werden ohne Fokus gefüllt.
- Nimmt ein Feld den Text nicht an: Knopf „Gefilterten Text kopieren“.
- Herausgeber „InteliGNZ Lab“. Native-Messaging-Name `com.intelignz.panzerglas_filter`, Firefox-ID `panzerglas-filter@intelignz-lab`
  (noch vor der ersten Einreichung). Der Installer entfernt die alten Registry-Schlüssel `com.zgnsoftware…`.

## E27 — 2.3.1: Wörter blieben beim Tippen blau, „i“/„?“ scrollen

- Fehler aus 2.3.0: Pausen-Timer und Wort-Timer feuerten oft gleichzeitig (letzte Taste „.“ oder Leerzeichen), oder das Modell
  brauchte länger als die Pause. Zwei Läufe verwarfen dann gegenseitig ihr Filterergebnis und füllten das Feld der Website
  gleichzeitig; danach war kein Timer mehr übrig, die letzten Wörter blieben blau. Jetzt läuft immer nur ein Übernehmen;
  Anfragen währenddessen werden zu einem Folgelauf zusammengefasst („alles“ gewinnt). Bleiben nach einem Teil-Lauf Wörter offen,
  folgt nach 2 s ein Lauf für alles.
- Nach dem Füllen des Feldes fokussierte die Seite das iframe erneut, auch wenn es den Fokus schon hatte. Das nahm dem Textfeld
  der Scheibe den Fokus, die nächsten Tasten gingen verloren. Jetzt nur noch, wenn das iframe den Fokus nicht hat; bekommt es ihn
  zurück, setzt die Scheibe das Textfeld samt Cursor wieder.
- Der Cursor wird beim Neuzeichnen auch dann gehalten, wenn die Tastatur kurz im Feld der Website war (sonst landeten Zeichen
  an falscher Stelle, ein Leerzeichen rutschte ans Ende).
- „i“ und „?“ sind nie höher als das Fenster; der Rest scrollt (die angehobene Scheibe ist oft nur ~240 px hoch).
- Nur Dev-Build: `__fakeDelay` lässt das Test-Modell langsam antworten (E2E „einfügen, dann weitertippen“).

## E28 — 2.4.0: Verlauf bleibt, Glasfarben, Modell/Engine mit Herkunft, Version lesbar

- Der ganze bisherige Verlauf des Tabs steht auch in der angehobenen Scheibe über dem Textfeld („Bisheriger Verlauf“, eigene
  Scrollleiste, höchstens 45 % der Höhe; bei weniger als 300 px Höhe ausgeblendet). Schließen und erneut Öffnen zeigt ihn wieder.
  Höchstens 200 Einträge pro Tab, gelöscht beim Schließen des Tabs (wie bisher `chrome.storage.session`).
- Fünf Glasfarben ganz oben in der Listen-Blase: Aqua (Design A), Lavendel, Rosé, Sand, Rauchgrau; alle hell und durchscheinend,
  ohne Beschriftung, die aktive mit rotem Ring. Gespeichert in `chrome.storage.local` (`glassTint`), gilt sofort in allen Tabs.
- „i“: eigener Block „Modell und Engine“: Modell von bards.ai (bards.ai, Link zur Modellseite), Engine transformers.js von
  Hugging Face und ONNX Runtime von Microsoft, jeweils mit Web-Adresse. Die Info-Blase ist 360 px breit.
- Versionsnummer auf der großen Scheibe dunkelgrau statt weiß (war auf dem hellen Glas kaum lesbar).

## E29 — 2.4.1: kein Zugriff auf alle Websites, Modell gleich nach der Installation, dunkle Scheibe

- Chrome Web Store meldete für 2.4.0 „Broad Host Permissions“ (`<all_urls>` im Content-Script) und damit eine lange Prüfung.
  2.4.1 läuft von selbst nur auf den KI-Chats ChatGPT (chatgpt.com, chat.openai.com), Claude, Kimi (kimi.com, www.kimi.com),
  Gemini, Mistral, Copilot, Perplexity und DeepSeek (`host_permissions` + `content_scripts.matches`, dieselbe Liste).
  Auf jeder anderen Website: Klick auf das Symbol oder Alt+Umschalt+P (`commands._execute_action`) → `activeTab` +
  `scripting.executeScript` setzt das Content-Script in diesen Tab (alle Frames, für die `activeTab` gilt).
  Das Symbol: Scheibe schon im Tab → aus (alle Tabs, wie bisher); aus → ein und in diesen Tab; ein, aber nicht im Tab → einsetzen.
  Keine `optional_host_permissions` für „alle Websites“: auch optional könnte die Prüfung sie als breit werten.
  `web_accessible_resources` bleibt `<all_urls>` (gibt keinen Zugriff auf Seiten, nur das iframe der Scheibe darf überall laden).
  Dev-Builds (`build:dev`) nehmen `http://127.0.0.1/*` dazu, damit der E2E-Test ohne Klick läuft.
- Nach der Installation lädt der Hintergrund sofort das Modell (`engine-warmup`; mit Windows-Dienst dessen Modell), damit es vor der
  ersten Benutzung fertig ist. Offene Tabs der Chat-Seiten bekommen die Scheibe ohne Neuladen.
- Chrome, Edge, Opera: nach der Installation öffnet sich `welcome/welcome.html` („Symbol anheften“ mit Bild der Leiste: Puzzleteil →
  Stecknadel), wo die Scheibe erscheint, und der Fortschritt des Modell-Downloads. Eine Erweiterung kann sich nicht selbst anheften.
  Firefox: `action.default_area: "navbar"`, das Symbol steht gleich in der Leiste, keine Seite.
- „Gefilterten Text kopieren“ (das Feld nimmt den Text nicht an) erscheint erst nach 5 s (`COPY_OFFER_DELAY_MS`), zusammen mit dem
  Hinweis; klappt das Einfügen inzwischen, erscheint nichts.
- Dunkle Scheibe: Rauchglas mit heller Schrift, jede der fünf Farben in einer dunklen Variante; Blasen, Fenster, Knöpfe und die
  blaue „in Arbeit“-Markierung angepasst. Schalter mit Mond rechts neben den Farbkreisen (`glassDark`, alle Tabs). Ohne Wahl folgt
  sie der Systemeinstellung. Das Dokument bleibt `color-scheme: light`, sonst malt Chrome das iframe undurchsichtig.
- Fehler aus dem Test: Langer Text eingefügt, im Feld stand schon früherer Text → ChatGPT übernahm das Einfügen erst nach mehr als
  1,2 s; die Scheibe meldete „nimmt den Text nicht an“, obwohl er im Feld stand, bis zum nächsten Enter. Jetzt: Hat der Editor das
  Einfügen angenommen (`defaultPrevented`), wartet die Scheibe bis 3 s; steht der Text schon im Feld, wird nicht erneut eingefügt;
  und bevor nach 5 s „kopieren“ erscheint, versucht sie es einmal mit dem ganzen Text. Testseite: „Langsamer Editor“.

## E30 — 2.4.2: Firefox schließt die Scheibe wieder und lädt das Modell nicht jedes Mal neu

- Schließen: Firefox gibt einem Erweiterungs-iframe in einer Website kein `chrome.storage.session`. Das Speichern vor dem Schließen
  brach deshalb mit einem Fehler ab: Text weg, große Scheibe blieb, auch nach Aus/Ein. Jetzt speichert dort die Hintergrundseite
  (`ui-get`/`ui-set`), ein Speicherfehler kann das Schließen nicht mehr verhindern, und Ausschalten setzt immer auf die kleine Scheibe
  zurück. Entwurf und Verlauf bleiben damit auch in Firefox erhalten.
- Geschwindigkeit: Firefox beendet die Hintergrundseite nach 30 s Ruhe (auch mitten in einer Anfrage) und mit ihr das Modell; fast
  jedes Filtern lud es neu. Jetzt meldet sich die Scheibe alle 20 s (`KEEP_WARM_MS`), solange der Tab sichtbar ist und 10 Minuten
  danach, und lädt das Modell beim Öffnen des Chats vor. Preis: Das Modell bleibt so lange im Speicher, wie in Chrome auch.
- Geprüft und verworfen: ONNX Runtime ohne „asyncify“ für Firefox (nur etwa 10 % schneller). Mehrere Threads gehen in Firefox nicht
  (Seiten der Erweiterung sind dort nicht `crossOriginIsolated`).
- Chrome, Edge und Opera: unverändert (Speichern direkt, kein Wachhalten).

## Bekannte Einschränkungen / auf echten Websites zu prüfen

- Erster echter Modelllauf im Dienst unter Windows (E18): prüft die GitHub-Action.
- Programmatischer `focus()` in einen Cross-Origin-iframe kann von Chrome ohne Nutzergeste abgelehnt werden; der Gmail-Editor ist
  heute nicht in einem iframe, braucht aber den Test aus §8.
- Seiten mit sehr strenger CSP `frame-src` könnten das iframe der Erweiterung theoretisch blockieren; Chrome nimmt Erweiterungsressourcen normalerweise aus.
- Playwright-Hinweis: Nachdem `chrome.debugger` benutzt wurde, erreicht Playwrights CDP-Maus das iframe der Erweiterung nicht mehr,
  daher startet der E2E-Smoke-Test pro Fall einen frischen Browser. Echte Mauseingaben sind davon nicht betroffen.
