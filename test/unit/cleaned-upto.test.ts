import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyTags, cleanedUpTo, cutsOf } from '../../src/shared/tagger.ts';

const text = 'Hallo, ich bin Anna Müller aus Berlin. Bitte';
const spans = [
  { start: 15, end: 26, label: 'PERSON_NAME', score: 0.9 },
  { start: 31, end: 37, label: 'LOCATION', score: 0.9 },
];

test('prefix of the cleaned text follows the original offsets', () => {
  const { cleaned, spans: tagged } = applyTags(text, spans, { byKey: {}, counters: {} });
  const cuts = cutsOf(tagged);
  assert.equal(cleanedUpTo(cleaned, cuts, 15).text, 'Hallo, ich bin ');
  assert.equal(cleanedUpTo(cleaned, cuts, 27).text, 'Hallo, ich bin [PERSON_1] ');
  assert.equal(cleanedUpTo(cleaned, cuts, text.length).text, cleaned);
});

test('a replacement is never cut in half', () => {
  const { cleaned, spans: tagged } = applyTags(text, spans, { byKey: {}, counters: {} });
  const r = cleanedUpTo(cleaned, cutsOf(tagged), 20); // inside "Anna Müller"
  assert.equal(r.text, 'Hallo, ich bin ');
  assert.equal(r.upTo, 15);
  assert.ok(!r.text.includes('Anna'));
});

test('allowed values carry no cut and stay as they are', () => {
  const { cleaned, spans: tagged } = applyTags(text, spans, { byKey: {}, counters: {} }, new Set(['anna müller']));
  assert.equal(cleanedUpTo(cleaned, cutsOf(tagged), 27).text, 'Hallo, ich bin Anna Müller ');
});
