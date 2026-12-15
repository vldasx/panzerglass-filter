// The user's own lists, shared by all browsers (DECISIONS E20):
//   allowed       values that are never replaced ("immer erlauben")
//   terms         words / groups of words the user marked himself, with their placeholder
//   placeholders  placeholder names the user created ("PROJEKT" -> [PROJEKT_1])
// With the Windows helper they live in one JSON file in the install folder; without it in chrome.storage.local.
// "Nur dieses Mal" entries live in chrome.storage.session (browser session, memory only).

import { normalizeValue } from './tagger.ts';
import type { RawSpan } from './types.ts';

export interface Term { value: string; label: string }
export interface SharedData { allowed: string[]; terms: Term[]; placeholders: string[] }
export type SharedOp =
  | { op: 'add-allowed'; value: string }
  | { op: 'remove-allowed'; value: string }
  | { op: 'add-term'; value: string; label: string }
  | { op: 'remove-term'; value: string }
  | { op: 'add-placeholder'; name: string }
  | { op: 'remove-placeholder'; name: string };

export const EMPTY: SharedData = { allowed: [], terms: [], placeholders: [] };
const MAX = 5000;

/** Placeholder names: letters, digits, underscore; upper case; 1..32 chars. */
export function cleanPlaceholder(name: string): string {
  return name.normalize('NFKD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32);
}

export function sanitize(d: Partial<SharedData> | null | undefined): SharedData {
  const str = (v: unknown) => typeof v === 'string' && v.trim().length > 0 && v.length <= 500;
  const allowed = [...new Set((d?.allowed ?? []).filter(str).map(normalizeValue))].slice(0, MAX);
  const seen = new Set<string>();
  const terms: Term[] = [];
  for (const t of d?.terms ?? []) {
    if (!t || !str(t.value) || typeof t.label !== 'string') continue;
    const value = normalizeValue(t.value), label = cleanPlaceholder(t.label);
    if (!label || seen.has(value)) continue;
    seen.add(value);
    terms.push({ value, label });
  }
  const placeholders = [...new Set((d?.placeholders ?? []).filter((p) => typeof p === 'string').map(cleanPlaceholder).filter(Boolean))].slice(0, 200);
  return { allowed, terms: terms.slice(0, MAX), placeholders };
}

export function applyOp(d: SharedData, op: SharedOp): SharedData {
  const out = sanitize(d);
  switch (op.op) {
    case 'add-allowed': {
      const v = normalizeValue(op.value);
      if (v && !out.allowed.includes(v)) out.allowed.push(v);
      out.terms = out.terms.filter((t) => t.value !== v); // allowed wins over an own placeholder
      break;
    }
    case 'remove-allowed': out.allowed = out.allowed.filter((v) => v !== normalizeValue(op.value)); break;
    case 'add-term': {
      const v = normalizeValue(op.value), label = cleanPlaceholder(op.label);
      if (!v || !label) break;
      out.terms = [...out.terms.filter((t) => t.value !== v), { value: v, label }];
      out.allowed = out.allowed.filter((a) => a !== v);
      break;
    }
    case 'remove-term': out.terms = out.terms.filter((t) => t.value !== normalizeValue(op.value)); break;
    case 'add-placeholder': { const n = cleanPlaceholder(op.name); if (n && !out.placeholders.includes(n)) out.placeholders.push(n); break; }
    case 'remove-placeholder': out.placeholders = out.placeholders.filter((p) => p !== cleanPlaceholder(op.name)); break;
  }
  return out;
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/**
 * Finds the user's own terms in `text` (case-insensitive, whole words, any whitespace between words) and returns
 * them as spans with score 1. The caller lets them win over overlapping model spans.
 */
export function findTerms(text: string, terms: Term[]): RawSpan[] {
  const out: RawSpan[] = [];
  // longer terms first, so "Projekt Adler" wins over "Adler"
  for (const t of [...terms].sort((a, b) => b.value.length - a.value.length)) {
    const pattern = t.value.split(' ').map(esc).join('\\s+');
    const re = new RegExp(`(?<![\\p{L}\\p{N}_])${pattern}(?![\\p{L}\\p{N}_])`, 'giu');
    for (const m of text.matchAll(re)) {
      const start = m.index!, end = start + m[0].length;
      if (out.some((s) => start < s.end && end > s.start)) continue;
      out.push({ start, end, label: t.label, score: 1 });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/** Own terms first; model spans that overlap one of them are dropped. */
export function mergeSpans(model: RawSpan[], own: RawSpan[]): RawSpan[] {
  const kept = model.filter((m) => !own.some((o) => m.start < o.end && m.end > o.start));
  return [...own, ...kept].sort((a, b) => a.start - b.start);
}
