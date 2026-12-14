# PanzerGlas Filter — Spezifikation (Version 2.2.0)

Chrome-Erweiterung, die Text anonymisiert, **bevor** er in irgendein Eingabefeld im Web gelangt (KI-Chats, E-Mail, Formulare).
Die Version ist bewusst minimal: nur Filtern und Anzeigen der Änderungen. Originale werden nicht in die Antwort
zurückgesetzt, nichts wird auf die Festplatte geschrieben, kein Sprachmodell (LLM) innerhalb der Erweiterung.

---

## 1. Ziel und Grenzen

**Macht:**
- erkennt personenbezogene Daten im Text (Deutsch und Englisch) mit einem lokalen Modell;
- zeigt, was entfernt wurde (rot) und wodurch es ersetzt wurde (grün);
- fügt den gefilterten Text in das vom Nutzer gewählte Feld ein und sendet ihn.

**Macht (noch) nicht:**
- Originalwerte in die Antwort zurücksetzen;
- Antworten der Website lesen oder anzeigen;
- Adapter für einzelne Websites;
- irgendetwas auf der Festplatte speichern, Telemetrie, Netzwerkaufrufe außer dem einmaligen Modell-Download;
- Bilder, Dateien, weitere Sprachen.

**Grundregel:** Unbearbeiteter oder geänderter-aber-nicht-neu-gefilterter Text darf niemals in das Feld der Website gelangen.

---

## 2. Ablauf für den Nutzer

```
IDLE ──ziehen──► TARGETING ──ablegen auf Feld──► EDITING ──Enter──► REVIEW ──Senden──► SENDING ──► IDLE
                    │                               ▲                  │
                    └─ablegen daneben─► IDLE        └──Text geändert───┘
```

| Zustand | Was der Nutzer sieht | Was passiert |
|---|---|---|
| **IDLE** | Kleine Scheibe (172 × 92 px) **unten rechts**, frei auf dem ganzen Bildschirm verschiebbar (bleibt liegen, wo kein Eingabefeld ist), ✕ rechts über „i“ und „?“ = Erweiterung aus. Aufschrift „PanzerGlas“, darunter klein „Filter“ und „auf ein Eingabefeld ziehen“. Rechts mattweiß „i“ und „?“. Die Website funktioniert normal. | Nichts. |
| **TARGETING** | Die Scheibe folgt dem Zeiger. Das Eingabefeld unter dem Zeiger bekommt einen dezenten Rahmen. | `elementFromPoint` + Suche nach einem editierbaren Element. |
| **EDITING** | Die große Scheibe öffnet sich mittig über dem Tab. Die Website dahinter ist leicht abgedunkelt und unscharf. Auf dem Glas dezent „eingraviert“ *PanzerGlas Filter*, markierter Eingabebereich. | Nutzer tippt oder fügt ein; gefiltert wird nach jedem fertigen Wort. **Enter** = neue Zeile, Knopf **„Filterung fertig · übernehmen“** = in das Feld der Website (E20). |
| **REVIEW** | Text mit markierten Änderungen: Original rot durchgestrichen, daneben grüne Kennung (`[PERSON_1]`). Unten Knopf **Senden**. | Ändert der Nutzer etwas → Senden verschwindet, zurück zu EDITING, bis erneut gefiltert wird. |
| **SENDING** | Kurze Animation. | Einfügen in das gemerkte Feld + Senden (§6). Die Scheibe kehrt in IDLE zurück. |

### 2.1 Große Änderung 1: Vorschau direkt im Feld (Standard, abschaltbar)

Schalter `STAGE_IN_FIELD` in `src/shared/config.ts` (`false` = alter Ablauf oben).

```
EDITING ──Knopf „übernehmen“──► STAGED ──Senden auf der Website (Knopf/Pfeil/Enter)──► IDLE („gesendet ✓“)
                     │
                     ├─Klick auf den Text in der Scheibe─► EDITING (Text im Feld der Website wird wieder entfernt)
                     └─Esc / ×─► IDLE (Text im Feld der Website wird wieder entfernt)
```

- Nach dem Knopf „Filterung fertig · übernehmen“ steht der gefilterte Text **sofort im Eingabefeld der Website** (seit E20; vorher Enter).
- Die große Scheibe rückt nach oben (über das Feld; ist oben kein Platz, darunter), ohne Abdunklung: Das Feld und sein
  Senden-Knopf bleiben sichtbar und bedienbar.
- Der Nutzer sendet mit dem Knopf oder Pfeil der Website (oder Enter dort). Erkennt die Erweiterung, dass das Feld
  geleert wurde, wandert der Eintrag in den Verlauf und die Scheibe geht in IDLE.
- Kein eigener Senden-Knopf mehr; die Sendekette (§6.4) bleibt als Code für den alten Ablauf.
- Ausnahmen (roter Kreis neben einem ersetzten Wort) und Bearbeiten direkt im gefilterten Text: `DECISIONS.md` E13.
- Symbol in der Chrome-Leiste schaltet die Erweiterung ein/aus: E14.
- Ändert der Nutzer den Text im Feld der Website selbst, gilt das nicht als gesendet.

- Text und Verlauf bleiben **während der ganzen Sitzung** in der Scheibe sichtbar (beim erneuten Öffnen stehen frühere Einträge oben).
- Die große Scheibe lässt sich verschieben; nach dem Senden kehrt sie immer an den rechten Rand zurück.
- `Esc` bringt die Scheibe ohne Senden in IDLE zurück.
- „i“ öffnet eine Blase mit Hersteller, Version, Lizenz, Modell/Engine und Standards; „?“ eine Kurzanleitung.

---

## 3. Architektur (Manifest V3)

```
┌──────────── Tab (beliebige Website) ────────────┐
│  Content-Script (all_frames)                    │
│   - Ziehen/Ablegen, Zielmarkierung              │
│   - gemerktes Ziel-Element                      │
│   - Einfügen des Textes + Senden                │
│   - bindet iframe ein ►┌────────────────────┐   │
│                        │ glass.html (iframe)│   │
│                        │  Oberfläche, Ein-  │   │
│                        │  gabe, Änderungen  │   │
│                        └─────────┬──────────┘   │
└──────────────────────────────────┼──────────────┘
                                   │ chrome.runtime-Nachrichten
                     ┌─────────────▼──────────┐
                     │ Service Worker         │  Nachrichten-Routing,
                     │                        │  chrome.debugger (§6)
                     └─────────────┬──────────┘
                     ┌─────────────▼──────────┐
                     │ Offscreen-Dokument     │  ENGINE: Modell,
                     │                        │  eines für alle Tabs
                     └────────────────────────┘
```

- **glass.html im iframe** (Herkunft der Erweiterung): Das CSS der Website kann die Scheibe nicht zerstören, die Website kann
  nicht mitlesen, was getippt wird. Die Website sieht nur den fertigen, gefilterten Text.
- **Engine im Offscreen-Dokument**: Das Modell (ca. 300 MB im Speicher) wird einmal geladen, nicht pro Tab.
- **Content-Script** ist schlank: Es sieht nie den Rohtext, sondern erhält nur den gefilterten Text im Moment des Sendens.

**Stack:** TypeScript, Vite, `@huggingface/transformers` (transformers.js) mit ONNX Runtime Web (WASM). Kein UI-Framework.

---

## 4. Engine (Erkennung)

- **Modell:** `bardsai/eu-pii-anonimization-multilang-v3` (mmBERT/ModernBERT, 307 Mio. Parameter, Apache-2.0, BIO-Labels,
  37 Entitätstypen, Liste in `config.json` → `id2label`). INT8-Variante `onnx/model_quantized.onnx` (ca. 0,3 GB).
  Zur vollen Genauigkeit (`fp32`) nur wechseln, wenn der DE/EN-Testsatz es verlangt. Begründung: `DECISIONS.md` (E1).
- **Download:** beim ersten Start von Hugging Face, danach lokaler Cache (Cache API). Anzeige „Modell wird heruntergeladen, x %“
  in der Scheibe. Danach funktioniert alles ohne Netz.
- **Verarbeitung:**
  1. Text in Stücke teilen, die in die maximale Modelllänge passen (Grenze am Satzende, mit Überlappung);
  2. Token-Klassifikation → BIO-Tokens zu Bereichen zusammenfassen (`start`, `end`, `label`, `score`);
  3. Konfidenzschwelle (anfangs 0,5, im Code einstellbar); darunter → keine Änderung;
  4. Ersetzen von hinten nach vorne (vom Textende), damit die Offsets stimmen.
- **Kennungen:** `[LABEL_n]`, z. B. `[PERSON_1]`, `[EMAIL_2]`. Namen aus `id2label` (ohne `B-`/`I-`), Abbildung auf Kurznamen in einer Tabelle.
- **Konsistenz in der Sitzung:** Derselbe Wert (normalisiert: getrimmt, ohne Groß-/Kleinschreibung) bekommt in der Sitzung
  immer dieselbe Kennung, über alle Eingaben hinweg. Die Tabelle lebt nur im Arbeitsspeicher (§7).
- **Ausgabe der Engine** (ein Objekt): Originaltext, gefilterter Text, Liste der Bereiche mit Kennungen. Die Oberfläche zeichnet
  Rot/Grün aus dieser Liste.

---

## 5. Oberfläche im Detail (Design A „Floatglas“)

- Glas: hell bläulich-grünlich getönt, klar, leicht mattiert; **eckig, keine abgerundeten Ecken**; grüne Glaskante, feine
  Körnung (SVG-Rauschen), weicher Schatten. Weichzeichnung der Website hinter dem Glas 6 px, Abdunklung 22 %.
- Gleiches Glas, gleiche Kanten für kleine und große Scheibe.
- „Eingraviert“ *PanzerGlas* mit kleinem *Filter* darunter: groß, hell, kaum sichtbar, darf das Lesen nicht stören.
- Kleine Scheibe: 172 × 92 px, unten rechts 24 px vom Rand, Zeiger `grab`; ✕ zum Ausschalten. Große Scheibe beim Schreiben in voller Fensterhöhe.
- Rechts auf beiden Scheiben: mattweißes, „sandgestrahltes“ **i** und **?**; ein Klick öffnet eine schwebende Blase.
- Änderungsanzeige: `<del>` rot für das Original, direkt danach `<span>` grün für die Kennung. Mauszeiger darüber zeigt Typ und Sicherheit.
- Alle sichtbaren Texte auf Deutsch.
- iframe der Scheibe: maximaler `z-index`; im IDLE nimmt nur die Scheibe selbst Ereignisse an.

---

## 6. Einfügen und Senden

### 6.1 Feldauswahl (Ablegen)
Editierbar = `textarea`, `input` (text/search/email/url), Element mit `contenteditable="true"` oder `role="textbox"`. Vom Element
unter dem Zeiger geht es nach oben bis zum ersten editierbaren Vorfahren. Die Referenz auf das Element wird gemerkt; verschwindet
es aus dem DOM (Website hat neu gerendert), erscheint „Ziel verloren: erneut ziehen“.

Felder in verschachtelten iframes: Das Content-Script läuft in allen Frames (`all_frames`, `match_about_blank`); der Frame mit
dem Feld übernimmt das Einfügen.

### 6.2 Einfügen des Textes
1. `textarea`/`input`: nativer Value-Setter (`HTMLTextAreaElement.prototype.value`) + `input`-Ereignis (`bubbles: true`), damit React/Vue die Änderung sehen.
2. `contenteditable` (ProseMirror, Lexical, Quill …): Fokus, Auswahl, synthetisches `paste`-Ereignis mit `DataTransfer` (`text/plain`). Ersatz: `document.execCommand('insertText')`.
3. Prüfung: Danach muss das Feld genau den gefilterten Text enthalten. Sonst → `Input.insertText` über `chrome.debugger`.

### 6.3 Senden — Enter als Hauptweg
Senden soll per **Enter** erfolgen, weil das die meisten Felder akzeptieren.

**Problem:** Per Skript erzeugte Ereignisse haben `isTrusted === false`. Der Browser behandelt sie nicht als menschliche Eingabe,
und viele Websites ignorieren sie ausdrücklich.

**Lösung:** `chrome.debugger`-API (Chrome DevTools Protocol). `Input.dispatchKeyEvent` schickt Ereignisse über denselben Weg wie
eine echte Taste, daher `isTrusted === true` — die Website kann sie nicht von einem menschlichen Tastendruck unterscheiden.
- Preis: Berechtigung `debugger`, und Chrome zeigt kurz die Leiste „… hat mit dem Debuggen dieses Browsers begonnen“.
  Nur für den Moment des Sendens anhängen und sofort wieder lösen.
- Derselbe Mechanismus bietet `Input.insertText` für zuverlässiges Einfügen in jeden Editor.

### 6.4 Sendekette (Reihenfolge einstellbar)
1. synthetisches Enter (`keydown`/`keypress`/`keyup`, `key: "Enter"`, `keyCode: 13`);
2. echtes Enter über `chrome.debugger` → `Input.dispatchKeyEvent` (`rawKeyDown`, `char`, `keyUp`);
3. Klick auf den Senden-Knopf neben dem Feld: `button[type=submit]` im selben Formular oder ein Knopf, dessen `aria-label`/Text „Send“/„Senden“/„Submit“ enthält;
4. `form.requestSubmit()`, wenn das Feld in einem Formular steht;
5. nichts hat funktioniert → Text bleibt im Feld, die Scheibe meldet „Text eingefügt: zum Senden Enter drücken“.

**Erfolgserkennung** nach jedem Schritt (ca. 800 ms warten): Feld geleert oder ersetzt, oder aus dem DOM entfernt. Ohne Änderung → nächster Schritt.

Im Entwicklermodus: Konsolenprotokoll, welcher Schritt auf welcher Website funktioniert hat (nur Hostname und Schrittnummer, nie Text).

### 6.5 Andere Browser
- **Edge, Brave, Opera, Vivaldi** (Chromium): wie Chrome, inklusive `chrome.debugger`.
- **Firefox, Safari:** keine `debugger`-API, daher kein echtes Enter aus der Erweiterung. Optionen: Knopfsuche (bricht bei
  Layoutänderungen), ein kleines Hilfsprogramm des Installers, das eine echte Taste auf Betriebssystemebene drückt (Native Messaging),
  oder als sicherer Rückfall: Text einfügen und der Nutzer drückt selbst Enter.

---

## 7. Daten und Datenschutz

- Eingabe, Kennungstabelle und Sitzungsverlauf: **nur im Arbeitsspeicher**, in `chrome.storage.session` (wird nicht auf die
  Festplatte geschrieben, wird beim Schließen des Browsers gelöscht; übersteht ein Neuladen der Seite).
- Kein `localStorage`, keine `IndexedDB`, keine Datei für Nutzerdaten. Cache API nur für die Modelldateien.
- Netzwerk: nur der Modell-Download von Hugging Face. Keine Telemetrie, keine Analyse, keine fremden Skripte.
- Strenge CSP für Seiten der Erweiterung (`wasm-unsafe-eval` nur wegen ONNX/WASM).
- Protokolle enthalten niemals Nutzertext.

---

## 8. Testplan

**Test-Websites:** chatgpt.com, claude.ai, gemini.google.com, Gmail (neue Mail), einfache HTML-Seite mit `textarea` und
`contenteditable` (im Repo, `test/pages/`).

**Für jede Website notieren:** Erkennt das Ablegen das Feld, funktioniert das Einfügen, welcher Schritt aus 6.4 sendet die Nachricht.

**Testtexte (DE und EN):** Namen, Adressen, E-Mails, Telefonnummern, IBAN, Geburtsdaten, gemischter Text, Text ohne
personenbezogene Daten (darf nichts ändern), derselbe Name mehrfach (gleiche Kennung).

---

## 9. Abnahmekriterien

1. Bei einer frischen Installation funktioniert die Erweiterung nach dem Modell-Download ohne Netz.
2. Scheibe ziehen → auf ein Feld ablegen → die große Scheibe öffnet sich, auf allen fünf Test-Websites.
3. Enter filtert 2 000 Zeichen in < 2 s auf einem durchschnittlichen Laptop (nach dem ersten Laden des Modells).
4. Änderungen werden rot/grün angezeigt; derselbe Name hat in der Sitzung immer dieselbe Kennung.
5. Eine Änderung nach dem Filtern blendet Senden aus, bis erneut gefiltert wurde.
6. Senden fügt **nur** den gefilterten Text ein und sendet ihn auf mindestens 4 von 5 Test-Websites ohne manuelles Enter.
7. Nach dem Senden kehrt die Scheibe an den rechten Rand zurück; beim erneuten Öffnen ist der frühere Text sichtbar.
8. Das Schließen des Browsers löscht alle Nutzerdaten; auf der Festplatte liegt nichts außer dem Modell.

---

## 10. Aufbau des Repos

```
panzerglas-filter/
  manifest.json
  src/
    content/      # Ziehen, Ziel, Einfügen, Sendekette
    glass/        # glass.html + Oberfläche
    offscreen/    # Engine: Modell laden, Inferenz, Bereiche
    background/   # Service Worker, Nachrichten, chrome.debugger
    shared/       # Nachrichtentypen, Label-Tabelle, Info-/Hilfetexte
  test/pages/     # lokale Testseiten
  SPEC.md
  DECISIONS.md
  LICENSE
```

---

## 11. Offene Fragen (für spätere Versionen)

- Originale in die Antwort zurücksetzen (erfordert Lesen der Antwort → Adapter pro Website).
- Regex-Schicht für das, was das Modell übersieht (IBAN-Prüfsumme, API-Schlüssel, Passwörter).
- Kontextprüfung (ist eine Person auch ohne Namen erkennbar?).
- Schutz-Prompts und Dummy-Anfragen (1–2 %) zur Messung der Reaktion.
- Bilder und Dateien.
- Installer (Windows .exe) mit Modell-Download, Firefox-/Safari-Fassung.
