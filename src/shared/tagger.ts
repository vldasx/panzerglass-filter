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
