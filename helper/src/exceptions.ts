// Shared lists for all browsers: one JSON file in <root>\daten (DECISIONS E20).
// Every change is a small operation applied to the file as it is on disk right now (read, change, write
// atomically under a lock file), so two browsers writing at the same time do not undo each other.

import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { applyOp, sanitize, EMPTY, type SharedData, type SharedOp } from '../../src/shared/shared-data.ts';

interface FileShape extends SharedData { version: 2 }

export function readShared(file: string): SharedData | null {
  try {
    return sanitize(JSON.parse(readFileSync(file, 'utf8')) as FileShape);
  } catch {
    return null; // no file yet
  }
}

function writeShared(file: string, data: SharedData) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: 2, ...data } satisfies FileShape, null, 1), 'utf8');
  renameSync(tmp, file);
}

function withLock<T>(file: string, fn: () => T): T {
  const lock = `${file}.lock`;
  mkdirSync(dirname(file), { recursive: true });
  for (let i = 0; ; i++) {
    try { closeSync(openSync(lock, 'wx')); break; } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      // a lock older than 10 s belongs to a crashed process
      try { if (Date.now() - statSync(lock).mtimeMs > 10_000) rmSync(lock, { force: true }); } catch { /* gone */ }
      if (i > 200) throw new Error('shared file busy');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try { return fn(); } finally { rmSync(lock, { force: true }); }
}

export function applySharedOps(file: string, ops: SharedOp[]): SharedData {
  return withLock(file, () => {
    let data = readShared(file) ?? EMPTY;
    for (const op of ops) data = applyOp(data, op);
    writeShared(file, data);
    return data;
  });
}

/** 2.1.0 kept the exceptions in %APPDATA%: take them over once, when the shared file does not exist yet. */
export function importOldExceptions(file: string, oldFile: string) {
  if (readShared(file)) return;
  try {
    const old = JSON.parse(readFileSync(oldFile, 'utf8')) as { values?: string[] };
    const values = (old.values ?? []).filter((v) => typeof v === 'string');
    if (values.length) applySharedOps(file, values.map((value) => ({ op: 'add-allowed' as const, value })));
  } catch { /* nothing to import */ }
}
