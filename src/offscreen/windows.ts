// Splits a token sequence into overlapping windows that fit the model.
// Windows prefer to end at a sentence boundary (spec §4.1) when one exists in the last part of the window.

export interface Window { start: number; end: number }

export function makeWindows(n: number, maxContent: number, overlap: number, isSentenceEnd: (i: number) => boolean): Window[] {
  if (n <= maxContent) return [{ start: 0, end: n }];
  const out: Window[] = [];
  let start = 0;
  while (start < n) {
    let end = Math.min(n, start + maxContent);
    if (end < n) {
      // look back up to `overlap` tokens for a sentence end
      for (let i = end - 1; i >= end - overlap && i > start; i--) {
        if (isSentenceEnd(i)) { end = i + 1; break; }
      }
    }
    out.push({ start, end });
    if (end >= n) break;
    const next = Math.max(start + 1, end - overlap);
    start = next;
  }
  return out;
}
