# PanzerGlas Filter

Browser-Erweiterung (Chrome, Edge, Opera, Firefox; Manifest V3), die Text **lokal** anonymisiert, bevor er ein Eingabefeld im Web erreicht
(KI-Chats, E-Mail, Formulare). Ein kleines lokales Modell erkennt personenbezogene Daten; nichts verlässt den Rechner.

Version 2.4.1 · InteliGNZ Lab · Lizenz: [PolyForm Strict 1.0.0](LICENSE) (kostenlos für nicht-kommerzielle Nutzung)

Spezifikation: [SPEC.md](SPEC.md) · Entscheidungen: [DECISIONS.md](DECISIONS.md)

## Installation unter Windows

`PanzerGlasFilter-Setup-2.4.1.exe` ausführen. Der Installer legt Programm und Modell nach `C:\Program Files\PanzerGlas Filter\`,
lädt das Modell (ca. 0,3 GB) von Hugging Face und richtet den PanzerGlas Filter Dienst für Chrome, Edge, Opera und Firefox ein.
Danach öffnet sich die Anleitung zum Einschalten der Erweiterung im Browser. Details: DECISIONS E18.

Installer bauen (Linux): `npm install && npm run build:installer` → `build/PanzerGlasFilter-Setup-<Version>.exe`.

## Installation (entpackt, ohne Installer)

```bash
npm install
npm run build          # Produktions-Build -> dist/
```

Chrome → `chrome://extensions` → Entwicklermodus → **Entpackte Erweiterung laden** → `dist/` wählen.

Gleich nach der Installation wird das Modell (ca. 0,3 GB) einmalig im Hintergrund von Hugging Face geladen; die Seite
„Symbol anheften“ und die Scheibe zeigen den Fortschritt. Danach läuft alles offline.

`npm run build:dev` baut mit Entwickler-Protokoll (die Konsole zeigt pro Hostname, welcher Sendeschritt funktioniert hat,
niemals Text), Source-Maps und offener Shadow-Root für Tests.

## Benutzung

1. Die kleine Scheibe (unten rechts) auf ein Eingabefeld ziehen. Das Feld wird beim Darüberfahren umrandet.
   Wird sie an einer Stelle ohne Eingabefeld losgelassen, bleibt sie dort liegen (frei auf dem ganzen Bildschirm, Position gespeichert).
   Das ✕ auf der kleinen Scheibe schaltet die Erweiterung aus; wieder ein über das Symbol in der Chrome-Leiste.
2. Die große Scheibe reicht beim Schreiben vom oberen bis zum unteren Rand des Fensters.
   Tippen oder einfügen. Gefiltert wird schon beim Tippen, nach jedem fertigen Wort: Original rot durchgestrichen,
   Ersatzkennung grün. **Enter** = neue Zeile.
3. Die Scheibe sitzt über dem Feld. Jedes fertige Wort landet 2 s später gefiltert direkt im Feld der Website; die letzten
   3 Wörter warten kurz (Namen aus mehreren Wörtern). Noch nicht übernommener Text ist blau gepunktet. Gesendet wird mit dem
   Knopf/Pfeil der Website.
4. **Roter Kreis** neben einem ersetzten Wort: dem LLM zeigen → *Immer erlauben* (gemeinsame Liste), *Nur dieses Mal*
   (bis zum Schließen des Browsers) oder *Abbrechen*.
5. **Eigener Begriff:** Wort oder Wortgruppe markieren → **＋ Platzhalter** → Platzhalter wählen oder selbst eingeben →
   *Immer ersetzen* oder *Nur dieses Mal*.
6. „Immer“-Einträge (erlaubte Wörter, eigene Begriffe, eigene Platzhalter) stehen mit installiertem Dienst in
   `C:\Program Files\PanzerGlas Filter\daten\gemeinsam.json` und gelten in allen Browsern. In der Blase „i“ lassen sie sich
   freigeben oder löschen.
7. Klick in den Text der Scheibe, solange er im Feld der Website steht: Die Scheibe wird wieder groß, der Text verschwindet aus dem
   Feld. **Esc** schließt ohne Senden.
8. Symbol in der Browserleiste: Klick schaltet die Erweiterung aus (grau, „AUS“) und wieder ein.
   Von selbst erscheint die Scheibe nur auf ChatGPT, Claude, Kimi, Gemini, Mistral, Copilot, Perplexity und DeepSeek; auf jeder
   anderen Website bringt sie ein Klick auf das Symbol oder **Alt+Umschalt+P** (kein Zugriff auf alle Websites, DECISIONS E29).
9. Dunkle Scheibe: Mond-Schalter neben den Farbkreisen (Listen-Symbol).

„i“ auf der Scheibe zeigt Version, Lizenz, Modell und Standards, „?“ eine Kurzanleitung.

## Tests

```bash
npm test                         # Unit-Tests: Ausrichtung, Fenster, Span-Dekodierung, Kennungen
npm run build:dev && node test/e2e/smoke.mjs [/pfad/zu/chrome-for-testing]
```

Der E2E-Smoke-Test lädt die Erweiterung in Chrome for Testing (das Marken-Chrome ignoriert `--load-extension`), öffnet
`test/pages/index.html` und prüft Ziehen und Ablegen, Prüfansicht, Senden, Einfügen und jeden Schritt der Sendekette an
Textarea, Contenteditable, Formularfeld, separatem Senden-Knopf, verschachteltem iframe und neu gerendertem Feld. Er setzt
ein fertig gefiltertes Ergebnis ein, statt das Modell auszuführen, und braucht daher kein Netz.

Manuelle Testtexte für das Modell (DE/EN): [test/pages/texts.md](test/pages/texts.md).
Manuelle Website-Checkliste (Spezifikation §8): chatgpt.com, claude.ai, gemini.google.com, Gmail (neue Mail), `test/pages/`.

## Aufbau

```
manifest.json
src/
  content/      Ziehen, Ziel, Einfügen, Sendekette (Content-Script, alle Frames)
  glass/        glass.html + Oberfläche (iframe, Herkunft der Erweiterung)
  offscreen/    Engine: Modell laden, Inferenz, Offsets, Span-Dekodierung
  background/   Service Worker: Nachrichten, Kennungstabelle, chrome.debugger
  shared/       Nachrichtentypen, Konfiguration, Label-Tabelle, Kennungen, Info-/Hilfetexte
test/pages/     lokale Testseiten + Testtexte
test/unit/      node:test Unit-Tests
test/e2e/       Playwright-Smoke-Test
```

Quelltext-Bezeichner und Code-Kommentare sind auf Englisch (üblich im Code); alle sichtbaren Texte und die Dokumentation
sind auf Deutsch.

Erstellt mit Unterstützung von Opus 5.5.
