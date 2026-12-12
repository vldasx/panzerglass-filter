// Native Messaging host (PanzerglassFilter Dienst): framing, hello, exceptions, model-missing, Enter outside Windows.
// Needs `node scripts/build-helper.mjs` first (npm test does it).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encode, readFrames } from '../../helper/src/protocol.ts';

const main = join(import.meta.dirname, '../../dist-helper/dienst/main.mjs');

function startHost() {
  const root = mkdtempSync(join(tmpdir(), 'pg-root-'));
  const data = mkdtempSync(join(tmpdir(), 'pg-data-'));
  const p = spawn(process.execPath, [main], { env: { ...process.env, PANZERGLASS_ROOT: root, PANZERGLASS_DATA: data }, stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = new Map<number, (r: any) => void>();
  readFrames(p.stdout, (m: any) => { if (m.id != null) { waiting.get(m.id)?.(m.res); waiting.delete(m.id); } }, () => {});
  let seq = 0;
  const call = (msg: object) => new Promise<any>((resolve) => { const id = ++seq; waiting.set(id, resolve); p.stdin.write(encode({ id, ...msg })); });
  return { p, call, data };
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

test('helper: shared exceptions round trip to the data folder', { skip: !existsSync(main) }, async () => {
  const { p, call, data } = startHost();
  try {
    assert.equal((await call({ type: 'exceptions-get' })).values, null);
    const set = await call({ type: 'exceptions-set', values: ['max mustermann', 'max mustermann', 'berlin'] });
    assert.deepEqual(set.values, ['max mustermann', 'berlin']);
    assert.deepEqual((await call({ type: 'exceptions-get' })).values, ['max mustermann', 'berlin']);
    assert.deepEqual(JSON.parse(readFileSync(join(data, 'ausnahmen.json'), 'utf8')).values, ['max mustermann', 'berlin']);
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
