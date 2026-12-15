// CI check on a real Windows machine after a silent install: starts the helper exactly like a browser does
// (cmd.exe + start-dienst.bat, Native Messaging frames on stdin/stdout) and filters a German sample text
// with the real model from C:\Program Files\PanzerGlas Filter\model.
import { spawn } from 'node:child_process';

const dir = process.argv[2] ?? 'C:\\Program Files\\PanzerGlas Filter\\dienst';
const p = spawn('cmd.exe', ['/d', '/c', `${dir}\\start-dienst.bat`], { stdio: ['pipe', 'pipe', 'inherit'] });
let buf = Buffer.alloc(0);
const waiting = new Map();
p.stdout.on('data', (c) => {
  buf = Buffer.concat([buf, c]);
  while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
    const len = buf.readUInt32LE(0);
    const m = JSON.parse(buf.subarray(4, 4 + len).toString('utf8'));
    buf = buf.subarray(4 + len);
    if (m.id) waiting.get(m.id)?.(m.res); else console.log('event', JSON.stringify(m));
  }
});
let seq = 0;
const call = (msg) => new Promise((resolve) => {
  const id = ++seq; waiting.set(id, resolve);
  const body = Buffer.from(JSON.stringify({ id, ...msg })); const head = Buffer.alloc(4); head.writeUInt32LE(body.length);
  p.stdin.write(Buffer.concat([head, body]));
});

const fail = (msg) => { console.error('FAIL', msg); process.exit(1); };
const hello = await call({ type: 'hello' });
console.log('hello', JSON.stringify(hello));
if (!hello.ok || !hello.model) fail('helper or model missing');

const text = 'Hallo, ich bin Anna Müller aus Berlin. Meine E-Mail ist anna.mueller@example.com und meine Telefonnummer 0171 2345678.';
const t0 = Date.now();
const r = await call({ type: 'analyze', text });
console.log(`analyze: ${Date.now() - t0} ms (inkl. Laden), Modell ${r.ms} ms`);
if (!r.ok) fail(r.error);
for (const s of r.spans) console.log(' ', s.label.padEnd(16), JSON.stringify(text.slice(s.start, s.end)), s.score.toFixed(3));
// the pipeline must find a name and the e-mail; what else the model finds is model quality, printed for review
const found = (w) => r.spans.some((s) => text.slice(s.start, s.end).includes(w));
for (const w of ['Anna', 'anna.mueller@example.com']) if (!found(w)) fail(`not found: ${w}`);
for (const sample of ['Mein Name ist Anna Mueller.', 'Mein Name ist Anna Müller und ich wohne in Berlin.', 'Ich bin Thomas Becker aus Hamburg.']) {
  const x = await call({ type: 'analyze', text: sample });
  console.log(JSON.stringify(sample), '->', JSON.stringify(x.spans?.map((s) => [s.label, sample.slice(s.start, s.end), +s.score.toFixed(2)])));
}

const t1 = Date.now();
const r2 = await call({ type: 'analyze', text: 'Bitte schick die Rechnung an Peter Schmidt, Hauptstraße 5, 80331 München.' });
console.log(`second analyze: ${Date.now() - t1} ms`, JSON.stringify(r2.spans?.map((s) => [s.label, s.score.toFixed(2)])));

// shared lists in <install>\daten\gemeinsam.json, the same file for every browser
const op = await call({ type: 'shared-op', ops: [{ op: 'add-allowed', value: 'Anna Müller' }, { op: 'add-term', value: 'Projekt Nord', label: 'PROJEKT' }] });
const got = await call({ type: 'shared-get' });
console.log('shared', JSON.stringify(op), JSON.stringify(got));
if (!got.ok || !got.data.allowed.includes('anna müller') && !got.data.allowed.includes('Anna Müller')) fail('shared list not written');
const enter = await call({ type: 'enter' });
console.log('enter', JSON.stringify(enter));
if (!enter.ok && enter.reason === 'failed') fail(`SendInput/FFI: ${enter.detail}`);
p.stdin.end();
console.log('PASS');
process.exit(0);
