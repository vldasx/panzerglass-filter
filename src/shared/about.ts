// Texte für die Blasen „i“ (Info) und „?“ (Hilfe). Alles an einer Stelle: Umbenennen oder Übersetzen ist eine Änderung.

export const APP_NAME = 'PanzerGlas';
export const APP_SUBTITLE = 'Filter';
export const APP_FULL_NAME = `${APP_NAME} ${APP_SUBTITLE}`;
export const APP_VERSION = '2.4.1';

export const ABOUT = {
  vendor: 'InteliGNZ Lab',
  contact: 'PanzerglasFilter@gmail.com',
  license: 'PolyForm Strict 1.0.0: kostenlos für nicht-kommerzielle Nutzung, keine Weitergabe oder Änderung',
  /** Erkennungsmodell: stammt von einer anderen Firma, nicht vom Herausgeber */
  model: {
    company: 'bards.ai',
    url: 'https://bards.ai',
    name: 'eu-pii-anonimization-multilang-v3',
    page: 'https://huggingface.co/bardsai/eu-pii-anonimization-multilang-v3',
    detail: '307 Mio. Parameter, INT8 ONNX, ca. 300 MB, Lizenz Apache-2.0',
  },
  /** Laufzeit, ebenfalls Fremdsoftware */
  engine: [
    { name: 'transformers.js', company: 'Hugging Face', url: 'https://huggingface.co' },
    { name: 'ONNX Runtime', company: 'Microsoft', url: 'https://onnxruntime.ai' },
  ],
  engineNote: 'läuft vollständig offline: im Browser (WASM) oder nativ im Windows-Dienst',
  standards: [
    'DSGVO: Datenschutz durch Technikgestaltung (Art. 25), Datenminimierung (Art. 5)',
    'Keine Telemetrie. Auf die Festplatte kommen nur das Modell und Ihre eigenen Listen',
    'Chrome Manifest V3',
  ],
};

export const HELP = [
  'Die kleine Scheibe auf ein Eingabefeld ziehen. Die Scheibe rückt über das Feld, das Feld bleibt sichtbar. Woanders abgelegt, bleibt sie dort liegen.',
  'Text tippen oder einfügen. Jedes fertige Wort wird 2 Sekunden später geprüft und landet gefiltert direkt im Chatfeld. Enter = neue Zeile.',
  'Die letzten 3 Wörter warten kurz, bis klar ist, ob sie zusammengehören (z. B. Vor- und Nachname). Nach einer Pause von 2 Sekunden geht alles ins Feld.',
  'Blau mit gepunkteter Linie = noch nicht im Chatfeld. Unten steht dann „… Wörter in Arbeit“. Grüner Punkt = alles ist gefiltert im Chatfeld: dort ganz normal senden.',
  'Roter Kreis neben einem ersetzten Wort = dieses Wort für das LLM freigeben (immer oder nur dieses Mal).',
  'Wort oder Wortgruppe markieren, dann „＋ Platzhalter“ = eigenen Begriff ersetzen lassen. Platzhalter auswählen oder selbst eingeben.',
  '„Immer“ gilt in allen Browsern (gemeinsame Liste im Programmordner), „Nur dieses Mal“ bis zum Schließen des Browsers. Die Listen öffnet das Listen-Symbol unter „i“ und „?“: dort freigeben oder löschen.',
  'Die Scheibe lässt sich am oberen Rand verschieben und an der Ecke unten rechts vergrößern.',
  '✕ oder Esc schließt die Scheibe, der gefilterte Text bleibt im Feld. ✕ auf der kleinen Scheibe = aus, Symbol in der Browserleiste = wieder ein.',
  'Auf ChatGPT, Claude, Kimi, Gemini, Mistral, Copilot, Perplexity und DeepSeek ist die Scheibe von selbst da. Auf jeder anderen Website: Symbol in der Browserleiste anklicken oder Alt+Umschalt+P.',
  'Farbe der Scheibe und dunkle Scheibe (Mond-Schalter): oben im Listen-Symbol.',
];
