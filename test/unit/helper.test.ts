// Native Messaging host (PanzerGlas Filter Dienst): framing, hello, exceptions, model-missing, Enter outside Windows.
// Needs `node scripts/build-helper.mjs` first (npm test does it).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encode, readFrames } from '../../helper/src/protocol.ts';

const main = join(import.meta.dirname, '../../dist-helper/dienst/main.mjs');

function startHost() {
  const root = mkdtempSync(join(tmpdir(), 'pg-root-'));
  const data = mkdtempSync(join(tmpdir(), 'pg-data-'));
  const p = spawn(process.execPath, [main], { env: { ...process.env, PANZERGLAS_ROOT: root, PANZERGLAS_DATA: data }, stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = new Map<number, (r: any) => void>();
  readFrames(p.stdout, (m: any) => { if (m.id != null) { waiting.get(m.id)?.(m.res); waiting.delete(m.id); } }, () => {});
  let seq = 0;
  const call = (msg: object) => new Promise<any>((resolve) => { const id = ++seq; waiting.set(id, resolve); p.stdin.write(encode({ id, ...msg })); });
  return { p, call, data, root };
}

test('helper: hello, status without model, analyze refuses without model', { skip: !existsSync(main) }, async () => {
  const { p, call } = startHost();
  try {
    const hello = await call({ type: 'hello' });
    assert.equal(hello.ok, true);
    assert.equal(hello.model, false);
    assert.equal((await call({ type: 'status' })).error, 'model-missing');
    const a = await call({ type: 'analyze', text: 'Max Mustermann, max@example.com' });
    assert.deepEqual(a, { ok: false, error: 'model-missing' });
  } finally { p.kill(); }
});

test('helper: shared lists in <root>\\daten, old %APPDATA% exceptions imported once', { skip: !existsSync(main) }, async () => {
  const { p, call, data, root } = startHost();
  try {
    writeFileSync(join(data, 'ausnahmen.json'), JSON.stringify({ version: 1, values: ['berlin'] }));
    assert.deepEqual((await call({ type: 'shared-get' })).data, { allowed: ['berlin'], terms: [], placeholders: [] });
    const r = await call({ type: 'shared-op', ops: [
      { op: 'add-term', value: 'Projekt Adler', label: 'projekt' },
      { op: 'add-placeholder', name: 'projekt' },
      { op: 'remove-allowed', value: 'Berlin' },
    ] });
    assert.deepEqual(r.data, { allowed: [], terms: [{ value: 'projekt adler', label: 'PROJEKT' }], placeholders: ['PROJEKT'] });
    const file = JSON.parse(readFileSync(join(root, 'daten', 'gemeinsam.json'), 'utf8'));
    assert.equal(file.version, 2);
    assert.deepEqual(file.terms, [{ value: 'projekt adler', label: 'PROJEKT' }]);
    // the deleted old exception is not imported again
    assert.deepEqual((await call({ type: 'shared-get' })).data.allowed, []);
  } finally { p.kill(); }
});

test('helper: Enter is refused outside Windows, host exits when the browser closes the pipe', { skip: !existsSync(main) }, async () => {
  const { p, call } = startHost();
  const r = await call({ type: 'enter' });
  if (process.platform !== 'win32') assert.deepEqual(r, { ok: false, reason: 'unsupported' });
  const exited = new Promise<number | null>((resolve) => p.on('exit', resolve));
  p.stdin.end();
  assert.equal(await exited, 0);
});

test('protocol: frames split across chunks are reassembled', async () => {
  const { PassThrough } = await import('node:stream');
  const s = new PassThrough();
  const got: unknown[] = [];
  readFrames(s, (m) => got.push(m), () => {});
  const buf = Buffer.concat([encode({ a: 'ä€' }), encode({ b: 2 })]);
  for (let i = 0; i < buf.length; i += 3) s.write(buf.subarray(i, i + 3));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(got, [{ a: 'ä€' }, { b: 2 }]);
});
