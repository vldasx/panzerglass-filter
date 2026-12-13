// Texte für die Blasen „i“ (Info) und „?“ (Hilfe). Alles an einer Stelle: Umbenennen oder Übersetzen ist eine Änderung.

export const APP_NAME = 'PanzerGlas';
export const APP_SUBTITLE = 'Filter';
export const APP_FULL_NAME = `${APP_NAME} ${APP_SUBTITLE}`;
export const APP_VERSION = '2.1.0';

export const ABOUT = {
  vendor: 'Software house - Gang runter, rechts.',
  contact: 'PanzerglasFilter@gmail.com',
  license: 'PolyForm Strict 1.0.0: kostenlos für nicht-kommerzielle Nutzung, keine Weitergabe oder Änderung',
  model: 'bardsai/eu-pii-anonimization-multilang-v3 (307 Mio. Parameter, INT8 ONNX, ca. 300 MB, Apache-2.0)',
  engine: 'transformers.js + ONNX Runtime (WASM im Browser oder nativ im Windows-Dienst), läuft vollständig offline',
  standards: [
    'DSGVO: Datenschutz durch Technikgestaltung (Art. 25), Datenminimierung (Art. 5)',
    'Keine Telemetrie. Auf die Festplatte kommen nur das Modell und Ihre eigenen Listen',
    'Chrome Manifest V3',
  ],
};

export const HELP = [
  'Die kleine Scheibe auf ein Eingabefeld ziehen. Woanders abgelegt, bleibt sie dort liegen.',
  'Text tippen oder einfügen. Gefiltert wird schon beim Tippen, nach jedem fertigen Wort. Enter = neue Zeile.',
  'Knopf unten rechts „Filterung fertig · übernehmen“: der gefilterte Text kommt ins Feld der Website, die Scheibe rückt nach oben. Dort ganz normal senden.',
  'Roter Kreis neben einem ersetzten Wort = dieses Wort für das LLM freigeben (immer oder nur dieses Mal).',
  'Wort oder Wortgruppe markieren, dann „＋ Platzhalter“ = eigenen Begriff ersetzen lassen. Platzhalter auswählen oder selbst eingeben.',
  '„Immer“ gilt in allen Browsern (gemeinsame Liste im Programmordner), „Nur dieses Mal“ bis zum Schließen des Browsers. Die Listen stehen in der Info-Blase „i“: dort freigeben oder löschen.',
  'Klick in den Text der Scheibe, solange er im Feld der Website steht = weiter bearbeiten.',
  'Esc schließt die Scheibe, ohne zu senden. ✕ auf der kleinen Scheibe = aus, Symbol in der Browserleiste = wieder ein.',
];
