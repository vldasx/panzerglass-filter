// Shared exceptions ("immer erlauben") for all browsers: one small JSON file in %APPDATA%.
// The only user data on disk, chosen explicitly by the user (DECISIONS E13).

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

interface FileShape { version: 1; values: string[] }

export function readExceptions(file: string): string[] | null {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8')) as FileShape;
    return Array.isArray(data.values) ? data.values.filter((v) => typeof v === 'string').slice(0, 10000) : [];
  } catch {
    return null; // no file yet
  }
}

export function writeExceptions(file: string, values: string[]) {
  const clean = [...new Set(values.filter((v) => typeof v === 'string' && v.length <= 1000))].slice(0, 10000);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: 1, values: clean } satisfies FileShape, null, 1), 'utf8');
  renameSync(tmp, file);
  return clean;
}
