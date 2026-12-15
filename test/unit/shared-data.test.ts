import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyOp, findTerms, mergeSpans, sanitize, cleanPlaceholder, EMPTY } from '../../src/shared/shared-data.ts';
import { applyTags } from '../../src/shared/tagger.ts';

test('shared data: add/remove, allowed wins over own term and the other way round', () => {
  let d = applyOp(EMPTY, { op: 'add-term', value: '  Projekt   Adler ', label: 'projekt' });
  assert.deepEqual(d.terms, [{ value: 'projekt adler', label: 'PROJEKT' }]);
  d = applyOp(d, { op: 'add-allowed', value: 'Projekt Adler' });
  assert.deepEqual(d.terms, []);
  assert.deepEqual(d.allowed, ['projekt adler']);
  d = applyOp(d, { op: 'add-term', value: 'projekt adler', label: 'ORG' });
  assert.deepEqual(d.allowed, []);
  d = applyOp(d, { op: 'add-placeholder', name: 'Kunde Nr' });
  assert.deepEqual(d.placeholders, ['KUNDE_NR']);
  d = applyOp(d, { op: 'remove-placeholder', name: 'KUNDE_NR' });
  assert.deepEqual(sanitize(d), { allowed: [], terms: [{ value: 'projekt adler', label: 'ORG' }], placeholders: [] });
  assert.equal(cleanPlaceholder('Straße ä'), 'STRASSE_A');
});

test('own terms: whole words, case-insensitive, any spacing, win over model spans, tagged like model spans', () => {
  const text = 'Das Projekt  Adler startet. Adlerhorst nicht. ADLER schon.';
  const own = findTerms(text, [{ value: 'projekt adler', label: 'PROJEKT' }, { value: 'adler', label: 'TIER' }]);
  assert.deepEqual(own.map((s) => text.slice(s.start, s.end)), ['Projekt  Adler', 'ADLER']);
  const model = [{ start: 12, end: 19, label: 'ORGANIZATION_NAME', score: 0.9 }];
  const spans = mergeSpans(model, own);
  assert.equal(spans.length, 2);
  const { cleaned } = applyTags(text, spans, { byKey: {}, counters: {} });
  assert.equal(cleaned, 'Das [PROJEKT_1] startet. Adlerhorst nicht. [TIER_1] schon.');
});
