// ENGINE: loads the model once (one offscreen document for all tabs) and turns text into raw spans.
// Stateless with respect to user data: nothing is stored here; the tag map lives in the service worker.

import { AutoTokenizer, AutoModelForTokenClassification, env, Tensor } from '@huggingface/transformers';
import type { PreTrainedTokenizer, PreTrainedModel, ProgressInfo } from '@huggingface/transformers';
import { MODEL_ID, MODEL_DTYPE, CONFIDENCE_THRESHOLD, WINDOW_TOKENS, WINDOW_OVERLAP, IGNORED_LABELS } from '../shared/config.ts';
import type { RawSpan, EngineStatus } from '../shared/types.ts';
import { alignTokens } from './align.ts';
import { makeWindows } from './windows.ts';
import { buildScheme, decodeSpans, softmaxRowsInto, type LabelScheme } from './decode.ts';

// --- runtime configuration: everything local except the model files from Hugging Face ---
env.allowLocalModels = false;
env.allowRemoteModels = true;
env.useBrowserCache = true; // Cache API, extension origin -> offline after first download
// transformers.js defaults ORT's WASM to a CDN and caches the factory as a blob: URL.
// Both are forbidden here (no remote code, CSP script-src 'self'), so serve ORT from the extension.
env.useWasmCache = false;
const onnx = env.backends.onnx;
if (onnx.wasm) {
  onnx.wasm.wasmPaths = {
    mjs: chrome.runtime.getURL('ort/ort-wasm-simd-threaded.asyncify.mjs'),
    wasm: chrome.runtime.getURL('ort/ort-wasm-simd-threaded.asyncify.wasm'),
  };
  onnx.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1;
  onnx.wasm.proxy = false;
}

interface Loaded {
  tokenizer: PreTrainedTokenizer;
  model: PreTrainedModel;
  scheme: LabelScheme;
  nClasses: number;
  prefix: number[];
  suffix: number[];
  byteLevel: boolean;
  special: Set<string>;
}

let status: EngineStatus = { state: 'idle', progress: 0 };
let loading: Promise<Loaded> | null = null;
let onStatus: (s: EngineStatus) => void = () => {};

export function getStatus(): EngineStatus { return status; }
export function setStatusListener(fn: (s: EngineStatus) => void) { onStatus = fn; }
function setStatus(s: EngineStatus) { status = s; onStatus(s); }

export function load(): Promise<Loaded> {
  if (loading) return loading;
  setStatus({ state: 'loading', progress: 0 });
  let lastEmit = 0;
  const progress_callback = (p: ProgressInfo) => {
    if (p.status === 'progress_total') {
      const now = Date.now();
      if (now - lastEmit > 200) { lastEmit = now; setStatus({ state: 'loading', progress: Math.min(0.99, p.progress / 100) }); }
    }
  };
  loading = (async () => {
    const tokenizer = await AutoTokenizer.from_pretrained(MODEL_ID, { progress_callback });
    const model = await AutoModelForTokenClassification.from_pretrained(MODEL_ID, {
      dtype: MODEL_DTYPE, device: 'wasm', progress_callback,
    });
    const id2label = (model.config as unknown as { id2label: Record<string, string> }).id2label;
    const scheme = buildScheme(id2label);
    const nClasses = Object.keys(id2label).length;

    // find which special tokens the tokenizer wraps a sequence with
    const inner = tokenizer._tokenizer.encode('x', { add_special_tokens: false }).ids;
    const full = tokenizer._tokenizer.encode('x', { add_special_tokens: true }).ids;
    let at = 0;
    for (; at + inner.length <= full.length; at++) if (inner.every((v, i) => full[at + i] === v)) break;
    const prefix = full.slice(0, at), suffix = full.slice(at + inner.length);

    const tj = (tokenizer as unknown as { _tokenizerJSON?: { pre_tokenizer?: { type?: string }; decoder?: { type?: string } } })._tokenizerJSON;
    const byteLevel = tj?.pre_tokenizer?.type === 'ByteLevel' || tj?.decoder?.type === 'ByteLevel';
    const special = new Set<string>([...(tokenizer._tokenizer.get_added_tokens_decoder().values())].filter((t) => t.special).map((t) => t.content));

    const loaded: Loaded = { tokenizer, model, scheme, nClasses, prefix, suffix, byteLevel, special };
    // warm-up pass so the first real request is fast
    await runWindow(loaded, tokenizer._tokenizer.encode('Hallo Welt.', { add_special_tokens: false }).ids);
    setStatus({ state: 'ready', progress: 1 });
    return loaded;
  })().catch((err) => {
    loading = null;
    setStatus({ state: 'error', progress: 0, error: String(err?.message ?? err) });
    throw err;
  });
  return loading;
}

async function runWindow(L: Loaded, ids: number[]): Promise<{ data: Float32Array; len: number }> {
  const all = [...L.prefix, ...ids, ...L.suffix];
  const input_ids = new Tensor('int64', BigInt64Array.from(all, BigInt), [1, all.length]);
  const attention_mask = new Tensor('int64', new BigInt64Array(all.length).fill(1n), [1, all.length]);
  const out = await L.model({ input_ids, attention_mask });
  return { data: out.logits.data as Float32Array, len: all.length };
}

export async function analyze(text: string): Promise<RawSpan[]> {
  const L = await load();
  if (!text.trim()) return [];
  const enc = L.tokenizer._tokenizer.encode(text, { add_special_tokens: false });
  const ids = enc.ids, tokens = enc.tokens;
  const n = ids.length;
  const offsets = alignTokens(text, tokens, { byteLevel: L.byteLevel, special: L.special });

  const maxContent = WINDOW_TOKENS - L.prefix.length - L.suffix.length;
  const sentenceEnd = (i: number) => {
    const [s, e] = offsets[i];
    if (e <= s) return false;
    const last = text[e - 1];
    const next = text[e] ?? '';
    return /[.!?…]/.test(last) && (next === '' || /\s/.test(next)) || next === '\n';
  };
  const windows = makeWindows(n, maxContent, WINDOW_OVERLAP, sentenceEnd);

  // average probabilities over overlapping windows
  const C = L.nClasses;
  const probs = new Float32Array(n * C);
  const counts = new Uint16Array(n);
  const tmp = new Float32Array(maxContent * C);
  for (const w of windows) {
    const { data } = await runWindow(L, ids.slice(w.start, w.end));
    const len = w.end - w.start;
    softmaxRowsInto(data, L.prefix.length, len, C, tmp, 0);
    for (let t = 0; t < len; t++) {
      const g = w.start + t;
      for (let c = 0; c < C; c++) probs[g * C + c] += tmp[t * C + c];
      counts[g]++;
    }
  }
  for (let t = 0; t < n; t++) if (counts[t] > 1) for (let c = 0; c < C; c++) probs[t * C + c] /= counts[t];

  return decodeSpans(text, offsets, probs, C, L.scheme, CONFIDENCE_THRESHOLD, IGNORED_LABELS);
}
