import type { RawSpan, TaggedSpan, TagMap } from './types.ts';
import { shortLabel } from './labels.ts';

/** Normalization for session consistency: trim, collapse whitespace, case-insensitive. */
export function normalizeValue(v: string): string {
  return v.trim().replace(/\s+/g, ' ').toLocaleLowerCase('und');
}

/**
 * Assigns [LABEL_n] tags and builds the cleaned text.
 * The same normalized value always gets the same tag for the whole session (across inputs and tabs),
 * even if the model labels it differently later. Counters are per short label.
 * Mutates `map` (caller persists it).
 */
export function applyTags(text: string, spans: RawSpan[], map: TagMap, allowed: ReadonlySet<string> = new Set()): { cleaned: string; spans: TaggedSpan[] } {
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  // drop overlaps (keep the earlier / longer one)
  const kept: RawSpan[] = [];
  for (const s of sorted) {
    if (s.end <= s.start) continue;
    const last = kept[kept.length - 1];
    if (last && s.start < last.end) continue;
    kept.push(s);
  }
  // assign tags in reading order so numbering follows the text
  const tagged: TaggedSpan[] = kept.map((s) => {
    const key = normalizeValue(text.slice(s.start, s.end));
    if (allowed.has(key)) return { ...s, tag: '', allowed: true }; // exception: stays readable for the LLM
    let tag = map.byKey[key];
    if (!tag) {
      const short = shortLabel(s.label);
      const n = (map.counters[short] ?? 0) + 1;
      map.counters[short] = n;
      tag = `[${short}_${n}]`;
      map.byKey[key] = tag;
    }
    return { ...s, tag };
  });
  // replace from the end so earlier offsets stay valid
  let cleaned = text;
  for (let i = tagged.length - 1; i >= 0; i--) {
    const s = tagged[i];
    if (s.allowed) continue;
    cleaned = cleaned.slice(0, s.start) + s.tag + cleaned.slice(s.end);
  }
  return { cleaned, spans: tagged };
}

/** Where a replacement sits in the original text and what it became; carries no original text. */
export interface Cut { start: number; end: number; tag: string }

/** The replacements of a result, without the original values (kept by the service worker for partial staging). */
export function cutsOf(spans: readonly TaggedSpan[]): Cut[] {
  return spans.filter((s) => !s.allowed).map((s) => ({ start: s.start, end: s.end, tag: s.tag }));
}

/**
 * The cleaned text of the original's first `upTo` characters. A replacement that crosses `upTo` moves the end back
 * to its start, so a value is either fully replaced or not in the prefix at all. Works on `cleaned` alone.
 */
export function cleanedUpTo(cleaned: string, cuts: readonly Cut[], upTo: number): { text: string; upTo: number } {
  let end = Math.max(0, upTo);
  for (const c of cuts) if (c.start < end && c.end > end) end = c.start;
  let shift = 0;
  for (const c of cuts) {
    if (c.end > end) break;
    shift += c.tag.length - (c.end - c.start);
  }
  return { text: cleaned.slice(0, end + shift), upTo: end };
}
