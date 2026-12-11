# Panzerglass Filter

Browser-Erweiterung (Chrome, Manifest V3), die Text **lokal** anonymisiert, bevor er ein Eingabefeld im Web erreicht
(KI-Chats, E-Mail, Formulare). Ein kleines lokales Modell erkennt personenbezogene Daten; nichts verlässt den Rechner.

Version 1.0.2 · Miletin software · Lizenz: [PolyForm Strict 1.0.0](LICENSE) (kostenlos für nicht-kommerzielle Nutzung)

Spezifikation: [SPEC.md](SPEC.md) · Entscheidungen: [DECISIONS.md](DECISIONS.md)

## Installation (entpackt)

```bash
npm install
npm run build          # Produktions-Build -> dist/
```

Chrome → `chrome://extensions` → Entwicklermodus → **Entpackte Erweiterung laden** → `dist/` wählen.

Beim ersten Ziehen der Scheibe wird das Modell (ca. 0,3 GB) einmalig von Hugging Face geladen; die Scheibe zeigt den
Fortschritt. Danach läuft alles offline.

`npm run build:dev` baut mit Entwickler-Protokoll (die Konsole zeigt pro Hostname, welcher Sendeschritt funktioniert hat,
niemals Text), Source-Maps und offener Shadow-Root für Tests.

## Benutzung

1. Die kleine Scheibe (unten links) auf ein Eingabefeld ziehen. Das Feld wird beim Darüberfahren umrandet.
   Mit dem Griff ≡ oben links lässt sich die Scheibe am linken Rand nach oben/unten verschieben; die Position bleibt gespeichert.
2. Tippen oder einfügen. **Umschalt+Enter** = neue Zeile, **Enter** = filtern.
3. Der gefilterte Text steht sofort im Feld der Website, die Scheibe rückt darüber. Original rot durchgestrichen,
   Ersatzkennung grün. Gesendet wird mit dem Knopf/Pfeil der Website.
4. **Roter Kreis** neben einem ersetzten Wort: „Dem LLM zeigen und zu den Ausnahmen hinzufügen?“ → *Ja, immer erlauben*
   (Ausnahme, in „i“ löschbar), *Nur dieses Mal* oder *Abbrechen*.
5. Klick in den Text der Scheibe: Der Text verschwindet aus dem Feld der Website, man bearbeitet direkt im gefilterten Text,
   **Enter** filtert neu. **Esc** schließt ohne Senden.
6. Symbol in der Chrome-Leiste: Klick schaltet die Erweiterung aus (grau, „AUS“) und wieder ein.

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
