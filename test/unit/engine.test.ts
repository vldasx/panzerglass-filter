// Unit tests for the pure engine parts (no model needed): alignment, windows, decoding, tagging.
// Run: npm test   (Node >= 22.18, native TypeScript type stripping)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alignTokens } from '../../src/offscreen/align.ts';
import { makeWindows } from '../../src/offscreen/windows.ts';
import { buildScheme, decodeSpans, splitWords } from '../../src/offscreen/decode.ts';
import { applyTags, normalizeValue } from '../../src/shared/tagger.ts';
import type { TagMap } from '../../src/shared/types.ts';

test('align: sentencepiece pieces map to char offsets', () => {
  const text = 'Hallo Anna Müller, wie geht’s?';
  const toks = ['▁Hallo', '▁Anna', '▁Mü', 'ller', ',', '▁wie', '▁geht', '<0xE2>', '<0x80>', '<0x99>', 's', '?'];
  const off = alignTokens(text, toks);
  const got = off.map(([s, e]) => text.slice(s, e));
  assert.deepEqual(got, ['Hallo', 'Anna', 'Mü', 'ller', ',', 'wie', 'geht', '’', '’', '’', 's', '?']);
});

test('align: newline and unknown tokens do not derail alignment', () => {
  const text = 'Tel.\n+49 30 1234\nok';
  const toks = ['▁Tel', '.', '<0x0A>', '+', '49', '▁30', '▁12', '34', '<unk>', 'ok'];
  const off = alignTokens(text, toks, { special: new Set(['<unk>']) });
  assert.equal(text.slice(...off[3]), '+');
  assert.equal(text.slice(...off[7]), '34');
  assert.equal(text.slice(...off[9]), 'ok');
});

test('align: byte-level BPE (Ġ)', () => {
  const text = 'Mail an Jörg';
  const toks = ['Mail', 'Ġan', 'ĠJ', 'Ã¶', 'rg'];
  const off = alignTokens(text, toks, { byteLevel: true });
  assert.deepEqual(off.map(([s, e]) => text.slice(s, e)), ['Mail', 'an', 'J', 'ö', 'rg']);
});

test('windows: cover everything with overlap, prefer sentence ends', () => {
  const n = 1200;
  const w = makeWindows(n, 510, 128, (i) => i % 100 === 99);
  assert.equal(w[0].start, 0);
  assert.equal(w[w.length - 1].end, n);
  for (let i = 1; i < w.length; i++) assert.ok(w[i].start < w[i - 1].end, 'windows overlap');
  assert.equal(w[0].end, 500); // cut after token 499 (sentence end) instead of 510
  assert.deepEqual(makeWindows(10, 510, 128, () => false), [{ start: 0, end: 10 }]);
});

test('splitWords trims edge punctuation', () => {
  const text = '(Anna) "Müller", 10115 Berlin.';
  assert.deepEqual(splitWords(text).map((w) => text.slice(w.start, w.end)), ['Anna', 'Müller', '10115', 'Berlin']);
});

// ---- decoding with hand-made probabilities ----
const id2label = { 0: 'O', 1: 'B-PERSON_NAME', 2: 'I-PERSON_NAME', 3: 'B-PHONE_NUMBER', 4: 'I-PHONE_NUMBER', 5: 'B-LOCATION', 6: 'I-LOCATION' };
const scheme = buildScheme(id2label);
const C = 7;
function probsFor(labels: (number | [number, number])[]): Float32Array {
  const p = new Float32Array(labels.length * C);
  labels.forEach((l, t) => {
    const [cls, conf] = Array.isArray(l) ? l : [l, 0.95];
    for (let c = 0; c < C; c++) p[t * C + c] = (1 - conf) / (C - 1);
    p[t * C + cls] = conf;
  });
  return p;
}

test('decode: subword names merge into one span, word-aligned', () => {
  const text = 'Hallo Anna Müller, wie geht es?';
  const toks = ['▁Hallo', '▁Anna', '▁Mü', 'ller', ',', '▁wie', '▁geht', '▁es', '?'];
  const off = alignTokens(text, toks);
  const spans = decodeSpans(text, off, probsFor([0, 1, 2, 2, 0, 0, 0, 0, 0]), C, scheme, 0.5);
  assert.equal(spans.length, 1);
  assert.equal(text.slice(spans[0].start, spans[0].end), 'Anna Müller');
  assert.equal(spans[0].label, 'PERSON_NAME');
});

test('decode: strong B- starts a new entity; low confidence is left alone', () => {
  const text = 'Anna Ben und Carl';
  const toks = ['▁Anna', '▁Ben', '▁und', '▁Carl'];
  const off = alignTokens(text, toks);
  const spans = decodeSpans(text, off, probsFor([1, 1, 0, [1, 0.35]]), C, scheme, 0.5);
  assert.deepEqual(spans.map((s) => text.slice(s.start, s.end)), ['Anna', 'Ben']);
});

test('decode: phone needs >= 5 digits; e-mail regex always wins', () => {
  const text = 'Ruf 123 an oder schreib an anna.mueller@example.de bitte';
  const toks = ['▁Ruf', '▁123', '▁an', '▁oder', '▁schreib', '▁an', '▁anna', '.', 'mueller', '@', 'example', '.', 'de', '▁bitte'];
  const off = alignTokens(text, toks);
  const spans = decodeSpans(text, off, probsFor([0, 3, 0, 0, 0, 0, 1, 2, 2, 2, 2, 2, 2, 0]), C, scheme, 0.5);
  assert.deepEqual(spans.map((s) => [text.slice(s.start, s.end), s.label]), [['anna.mueller@example.de', 'EMAIL_ADDRESS']]);
});

test('decode: text without PII stays untouched', () => {
  const text = 'The weather is nice today.';
  const toks = ['▁The', '▁weather', '▁is', '▁nice', '▁today', '.'];
  const spans = decodeSpans(text, alignTokens(text, toks), probsFor([0, 0, 0, 0, 0, 0]), C, scheme, 0.5);
  assert.equal(spans.length, 0);
});

test('tagger: same value -> same tag across inputs, case/space-insensitive; per-label counters', () => {
  const map: TagMap = { byKey: {}, counters: {} };
  const t1 = 'Anna Müller called Bob.';
  const r1 = applyTags(t1, [
    { start: 0, end: 11, label: 'PERSON_NAME', score: 0.9 },
    { start: 19, end: 22, label: 'PERSON_NAME', score: 0.9 },
  ], map);
  assert.equal(r1.cleaned, '[PERSON_1] called [PERSON_2].');
  const t2 = 'Mail an  anna   müller, Tel. 0301234567';
  const r2 = applyTags(t2, [
    { start: 8, end: 22, label: 'PERSON_NAME', score: 0.8 },
    { start: 29, end: 39, label: 'PHONE_NUMBER', score: 0.9 },
  ], map);
  assert.equal(r2.cleaned, 'Mail an [PERSON_1], Tel. [PHONE_1]');
  assert.equal(normalizeValue('  Anna \n Müller '), 'anna müller');
});

test('tagger: overlapping spans are dropped, replacement keeps offsets right', () => {
  const map: TagMap = { byKey: {}, counters: {} };
  const t = 'Max Mustermann, Berlin';
  const r = applyTags(t, [
    { start: 16, end: 22, label: 'LOCATION', score: 0.9 },
    { start: 0, end: 14, label: 'PERSON_NAME', score: 0.9 },
    { start: 4, end: 14, label: 'PERSON_NAME', score: 0.9 },
  ], map);
  assert.equal(r.cleaned, '[PERSON_1], [LOCATION_1]');
  assert.equal(r.spans.length, 2);
});

test('tagger: allowed values (exceptions) stay readable and get no tag', () => {
  const map: TagMap = { byKey: {}, counters: {} };
  const t = 'Bitte an Marko Petrović, marko@beispiel.de schicken.';
  const r = applyTags(t, [
    { start: 9, end: 23, label: 'PERSON_NAME', score: 0.9 },
    { start: 25, end: 42, label: 'EMAIL', score: 0.99 },
  ], map, new Set([normalizeValue('MARKO  petrović')]));
  assert.equal(r.cleaned, 'Bitte an Marko Petrović, [EMAIL_1] schicken.');
  assert.equal(r.spans[0].allowed, true);
  assert.equal(r.spans[0].tag, '');
  assert.equal(r.spans[1].tag, '[EMAIL_1]');
});
