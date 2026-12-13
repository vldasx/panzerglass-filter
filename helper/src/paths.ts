// Where things live on Windows (DECISIONS E18, E20):
//   <root>         = C:\Program Files\PanzerGlas Filter   program, model, extensions (written by the installer)
//   <root>\daten   shared lists of all browsers (gemeinsam.json); the installer lets every user write here
//   %APPDATA%\PanzerGlas Filter\ausnahmen.json            old place of the exceptions (2.1.0), imported once
// PANZERGLAS_ROOT / PANZERGLAS_DATA override both (tests, development on Linux/macOS).

import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url)); // <root>\dienst
export const ROOT = process.env.PANZERGLAS_ROOT ?? resolve(here, '..');
export const MODEL_DIR = join(ROOT, 'model');
export const SHARED_FILE = join(ROOT, 'daten', 'gemeinsam.json');
export const OLD_DATA_DIR = process.env.PANZERGLAS_DATA
  ?? (process.env.APPDATA ? join(process.env.APPDATA, 'PanzerGlas Filter') : join(homedir(), '.panzerglas-filter'));
export const OLD_EXCEPTIONS_FILE = join(OLD_DATA_DIR, 'ausnahmen.json');
