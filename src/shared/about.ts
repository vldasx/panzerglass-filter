// Texte für die Blasen „i“ (Info) und „?“ (Hilfe). Alles an einer Stelle: Umbenennen oder Übersetzen ist eine Änderung.

export const APP_NAME = 'Panzerglass';
export const APP_SUBTITLE = 'Filter';
export const APP_FULL_NAME = `${APP_NAME} ${APP_SUBTITLE}`;
export const APP_VERSION = '1.0.2';

export const ABOUT = {
  vendor: 'Miletin software',
  license: 'PolyForm Strict 1.0.0: kostenlos für nicht-kommerzielle Nutzung, keine Weitergabe oder Änderung',
  model: 'bardsai/eu-pii-anonimization-multilang-v3 (307 Mio. Parameter, INT8 ONNX, ca. 300 MB, Apache-2.0)',
  engine: 'transformers.js + ONNX Runtime Web (WASM), läuft vollständig offline im Browser',
  standards: [
    'DSGVO: Datenschutz durch Technikgestaltung (Art. 25), Datenminimierung (Art. 5)',
    'Keine Telemetrie, außer dem Modell wird nichts auf die Festplatte geschrieben',
    'Chrome Manifest V3',
  ],
};

export const HELP = [
  'Die kleine Scheibe auf ein Eingabefeld ziehen. Woanders abgelegt, bleibt sie dort liegen.',
  'Text tippen oder einfügen. Enter = filtern, Umschalt+Enter = neue Zeile.',
  'Nach Enter rückt die Scheibe nach oben, der gefilterte Text steht im Feld der Website: dort ganz normal senden.',
  'Roter Kreis neben einem ersetzten Wort = dieses Wort für das LLM freigeben.',
  'Klick in den Text der Scheibe = weiter bearbeiten, Enter = neu filtern.',
  'Esc schließt die Scheibe, ohne zu senden. ✕ auf der kleinen Scheibe = aus, Symbol in der Chrome-Leiste = wieder ein.',
];
