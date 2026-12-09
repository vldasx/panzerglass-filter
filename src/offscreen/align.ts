// Token -> character offset alignment.
// transformers.js tokenizers do not return offset mappings, so we rebuild them
// by walking the tokens' bytes against the text's UTF-8 bytes.
// Handles SentencePiece ("▁" = space, <0xNN> byte fallback, used by mmBERT/Gemma and XLM-R)
// and GPT-2 style byte-level BPE ("Ġ"). Whitespace is skipped on both sides; if a token
// does not match at the cursor we resync by searching a short distance ahead.

export type Offset = [start: number, end: number];

const enc = new TextEncoder();

let byteDecoder: Map<string, number> | null = null;
function gpt2ByteDecoder(): Map<string, number> {
  if (byteDecoder) return byteDecoder;
  const bs: number[] = [];
  for (let i = 33; i <= 126; i++) bs.push(i);
  for (let i = 161; i <= 172; i++) bs.push(i);
  for (let i = 174; i <= 255; i++) bs.push(i);
  const cs = [...bs];
  let n = 0;
  for (let b = 0; b < 256; b++) if (!bs.includes(b)) { bs.push(b); cs.push(256 + n++); }
  byteDecoder = new Map(bs.map((b, i) => [String.fromCharCode(cs[i]), b]));
  return byteDecoder;
}

export function tokenBytes(piece: string, byteLevel: boolean): Uint8Array {
  const m = /^<0x([0-9A-Fa-f]{2})>$/.exec(piece);
  if (m) return Uint8Array.of(parseInt(m[1], 16));
  if (byteLevel) {
    const dec = gpt2ByteDecoder();
    const out: number[] = [];
    for (const ch of piece) { const b = dec.get(ch); if (b !== undefined) out.push(b); else out.push(...enc.encode(ch)); }
    return Uint8Array.from(out);
  }
  return enc.encode(piece.replace(/▁/g, ' ').replace(/^##/, ''));
}

const isWs = (b: number) => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d || b === 0x0b || b === 0x0c;
const lower = (b: number) => (b >= 0x41 && b <= 0x5a ? b + 32 : b);

function matchAt(text: Uint8Array, pos: number, core: Uint8Array, ci: boolean): boolean {
  if (pos + core.length > text.length) return false;
  for (let i = 0; i < core.length; i++) {
    const a = text[pos + i], b = core[i];
    if (a !== b && !(ci && lower(a) === lower(b))) return false;
  }
  return true;
}

export function alignTokens(text: string, tokens: string[], opts: { byteLevel?: boolean; special?: Set<string> } = {}): Offset[] {
  const tb = enc.encode(text);
  // byte index -> UTF-16 index (start of the char containing that byte); extra entry for end
  const b2c = new Int32Array(tb.length + 1);
  {
    let bi = 0, ci = 0;
    for (const ch of text) {
      const n = enc.encode(ch).length;
      for (let k = 0; k < n; k++) b2c[bi + k] = ci;
      bi += n; ci += ch.length;
    }
    b2c[tb.length] = text.length;
  }
  // byte end -> UTF-16 end, rounding up to the end of a partially covered char
  const endChar = (be: number) => {
    if (be >= tb.length) return text.length;
    let e = be;
    while (e < tb.length && (tb[e] & 0xc0) === 0x80) e++; // continuation byte -> extend
    return b2c[e];
  };

  const out: Offset[] = [];
  let cur = 0;
  for (const piece of tokens) {
    if (opts.special?.has(piece)) { out.push([b2c[cur], b2c[cur]]); continue; }
    const raw = tokenBytes(piece, !!opts.byteLevel);
    let s = 0, e = raw.length;
    while (s < e && isWs(raw[s])) s++;
    while (e > s && isWs(raw[e - 1])) e--;
    const core = raw.subarray(s, e);
    if (core.length === 0) { out.push([b2c[cur], b2c[cur]]); continue; }
    let p = cur;
    while (p < tb.length && isWs(tb[p])) p++;
    let found = -1;
    if (matchAt(tb, p, core, false)) found = p;
    else {
      const limit = Math.min(tb.length, p + 64);
      for (let q = p; q < limit && found < 0; q++) if (matchAt(tb, q, core, false)) found = q;
      if (found < 0) for (let q = p; q < limit && found < 0; q++) if (matchAt(tb, q, core, true)) found = q;
    }
    if (found < 0) { out.push([b2c[p] ?? text.length, b2c[p] ?? text.length]); continue; }
    out.push([b2c[found], endChar(found + core.length)]);
    cur = found + core.length;
  }
  return out;
}
