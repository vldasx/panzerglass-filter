// Per-token label probabilities -> entity spans.
// Word-level decoding modelled on the model card's reference decoder (pii_detector.py):
//  - words are split on whitespace and a few delimiters, edge punctuation trimmed;
//  - each word averages the probabilities of the tokens that overlap it;
//  - word label = argmax over {O, entity types}, where an entity's mass = sum of its B/I(/S/E) probs;
//  - adjacent words of the same type merge across light punctuation, unless the next word
//    starts with a strong B- (a new entity);
//  - simple format checks (phone >= 5 digits, ids >= 2 digits, links look like links);
//  - e-mails found by regex always win.
// Then the spec's confidence threshold is applied (score = mean entity probability).

import type { RawSpan } from '../shared/types.ts';
import type { Offset } from './align.ts';

export interface LabelScheme {
  /** entity type names, index = type id */
  types: string[];
  /** for each class id: -1 for O, otherwise type id */
  classType: Int32Array;
  /** for each class id: true if it marks the beginning of an entity (B-/S-) */
  classBegin: Uint8Array;
}

export function buildScheme(id2label: Record<string | number, string>): LabelScheme {
  const n = Object.keys(id2label).length;
  const types: string[] = [];
  const idx = new Map<string, number>();
  const classType = new Int32Array(n).fill(-1);
  const classBegin = new Uint8Array(n);
  for (let c = 0; c < n; c++) {
    const lab = String(id2label[c] ?? 'O');
    const m = /^([BIESL])[-_](.+)$/.exec(lab);
    if (lab === 'O' || !lab) continue;
    const name = m ? m[2] : lab;
    let t = idx.get(name);
    if (t === undefined) { t = types.length; types.push(name); idx.set(name, t); }
    classType[c] = t;
    classBegin[c] = m && (m[1] === 'B' || m[1] === 'S') ? 1 : 0;
  }
  return { types, classType, classBegin };
}

interface Word { start: number; end: number }

const SPLIT = /[^\s,;|"<>()[\]{}*^]+/g;
const LEAD_TRIM = /^['"`([{«„“‘‚<]+/;
const TAIL_TRIM = /['"`)\]}»“”’.,:;!?>]+$/;

export function splitWords(text: string): Word[] {
  const out: Word[] = [];
  for (const m of text.matchAll(SPLIT)) {
    let s = m.index!, e = s + m[0].length;
    const w = m[0];
    const lead = LEAD_TRIM.exec(w)?.[0].length ?? 0;
    const tail = TAIL_TRIM.exec(w)?.[0].length ?? 0;
    if (lead + tail >= w.length) continue;
    s += lead; e -= tail;
    out.push({ start: s, end: e });
  }
  return out;
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const URLISH = /^(https?:\/\/|www\.)|^[a-z0-9-]+(\.[a-z0-9-]+)+\/\S*/i;
const GAP_OK = /^[ \t\-/.(),]*$/;

function passesFormat(label: string, value: string): boolean {
  const digits = (value.match(/\d/g) ?? []).length;
  if (label === 'PHONE_NUMBER') return digits >= 5;
  if (label === 'IDENTIFYING_LINK') return URLISH.test(value);
  if (/IDENTIFIER$|^PAYMENT_CARD(_SECURITY)?$/.test(label)) return digits >= 2;
  return true;
}

/**
 * @param probs per-token class probabilities, row-major [nTokens * nClasses]
 * @param offsets per-token char offsets (zero-width = unaligned, ignored)
 */
export function decodeSpans(
  text: string,
  offsets: Offset[],
  probs: Float32Array,
  nClasses: number,
  scheme: LabelScheme,
  threshold: number,
  ignored: ReadonlySet<string> = new Set(),
): RawSpan[] {
  const nTypes = scheme.types.length;
  const words = splitWords(text);
  type WL = { start: number; end: number; type: number; score: number; begin: number };
  const labelled: (WL | null)[] = [];

  // tokens are in text order; walk them alongside words
  let t0 = 0;
  for (const w of words) {
    while (t0 < offsets.length && offsets[t0][1] <= w.start) t0++;
    const mass = new Float64Array(nTypes);
    let oMass = 0, weight = 0, begin = -1;
    for (let t = t0; t < offsets.length && offsets[t][0] < w.end; t++) {
      const [s, e] = offsets[t];
      if (e <= s) continue;
      const ov = Math.min(e, w.end) - Math.max(s, w.start);
      if (ov <= 0) continue;
      const row = t * nClasses;
      let b = 0;
      for (let c = 0; c < nClasses; c++) {
        const p = probs[row + c] * ov;
        const ty = scheme.classType[c];
        if (ty < 0) oMass += p; else { mass[ty] += p; if (scheme.classBegin[c]) b += probs[row + c]; }
      }
      if (begin < 0) begin = b;
      weight += ov;
    }
    if (weight === 0) { labelled.push(null); continue; }
    let best = -1, bestP = oMass / weight;
    for (let ty = 0; ty < nTypes; ty++) { const p = mass[ty] / weight; if (p > bestP) { bestP = p; best = ty; } }
    labelled.push(best < 0 ? null : { start: w.start, end: w.end, type: best, score: bestP, begin: Math.max(0, begin) });
  }

  // merge adjacent words of the same type
  const spans: { start: number; end: number; type: number; scoreSum: number; len: number }[] = [];
  let cur: (typeof spans)[number] | null = null;
  for (const w of labelled) {
    if (!w) { cur = null; continue; }
    const gap = cur ? text.slice(cur.end, w.start) : '';
    if (cur && cur.type === w.type && GAP_OK.test(gap) && !gap.includes('\n\n') && w.begin < 0.5) {
      const len = w.end - w.start;
      cur.end = w.end; cur.scoreSum += w.score * len; cur.len += len;
    } else {
      const len = w.end - w.start;
      cur = { start: w.start, end: w.end, type: w.type, scoreSum: w.score * len, len };
      spans.push(cur);
    }
  }

  let out: RawSpan[] = spans
    .map((s) => ({ start: s.start, end: s.end, label: scheme.types[s.type], score: s.scoreSum / s.len }))
    .filter((s) => passesFormat(s.label, text.slice(s.start, s.end)));

  // e-mail override
  const emails: RawSpan[] = [];
  for (const m of text.matchAll(EMAIL)) emails.push({ start: m.index!, end: m.index! + m[0].length, label: 'EMAIL_ADDRESS', score: 1 });
  if (emails.length) {
    out = out.filter((s) => !emails.some((e) => s.start < e.end && e.start < s.end));
    out.push(...emails);
  }

  return out
    .filter((s) => s.score >= threshold && !ignored.has(s.label))
    .sort((a, b) => a.start - b.start);
}

export function softmaxRowsInto(logits: ArrayLike<number>, rowStart: number, nRows: number, nClasses: number, dst: Float32Array, dstRow: number) {
  for (let r = 0; r < nRows; r++) {
    const o = (rowStart + r) * nClasses, d = (dstRow + r) * nClasses;
    let max = -Infinity;
    for (let c = 0; c < nClasses; c++) if (logits[o + c] > max) max = logits[o + c];
    let sum = 0;
    for (let c = 0; c < nClasses; c++) { const v = Math.exp(logits[o + c] - max); dst[d + c] = v; sum += v; }
    for (let c = 0; c < nClasses; c++) dst[d + c] /= sum;
  }
}
