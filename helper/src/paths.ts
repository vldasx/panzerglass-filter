// Where things live on Windows (DECISIONS E18):
//   <root>  = C:\Program Files\Panzerglass Filter      program, model, extensions (written only by the installer)
//   <data>  = %APPDATA%\Panzerglass Filter             shared exceptions + settings (written by the helper)
// PANZERGLASS_ROOT / PANZERGLASS_DATA override both (tests, development on Linux/macOS).

import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url)); // <root>\dienst
export const ROOT = process.env.PANZERGLASS_ROOT ?? resolve(here, '..');
export const MODEL_DIR = join(ROOT, 'model');
export const DATA_DIR = process.env.PANZERGLASS_DATA
  ?? (process.env.APPDATA ? join(process.env.APPDATA, 'Panzerglass Filter') : join(homedir(), '.panzerglass-filter'));
export const EXCEPTIONS_FILE = join(DATA_DIR, 'ausnahmen.json');
