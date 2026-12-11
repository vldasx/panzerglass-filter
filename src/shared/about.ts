// Texts for the "i" (about) and "?" (help) bubbles. One place, so renaming / translating is one edit.

export const APP_NAME = 'Glasscheibe';
export const APP_VERSION = '1.0.2';

export const ABOUT = {
  vendor: 'Miletin software',
  license: 'PolyForm Noncommercial 1.0.0 — free for non-commercial use',
  model: 'bardsai/eu-pii-anonimization-multilang-v3 (307M parameters, INT8 ONNX, ~300 MB, Apache-2.0)',
  engine: 'transformers.js + ONNX Runtime Web (WASM), runs fully offline in the browser',
  standards: [
    'GDPR / DSGVO: privacy by design (Art. 25), data minimisation (Art. 5)',
    'No telemetry, nothing written to disk except the model',
    'Chrome Manifest V3',
  ],
};

export const HELP = [
  'Drag the small glass onto a text field.',
  'Type or paste. Enter = clean, Shift+Enter = new line.',
  'Check red (removed) and green (replacement), then Send.',
  'Esc closes the glass without sending.',
];
