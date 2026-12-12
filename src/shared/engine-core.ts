// ENGINE CORE: model loading + text -> raw spans, independent of where it runs.
// Used by the offscreen document (browser, ONNX/WASM, model from Hugging Face or Cache API) and by the
// Windows helper "PanzerglassFilter Dienst" (Node.js, native ONNX Runtime, model from the shared install folder).
// The caller configures transformers.js `env` before the first load. Holds no user data.

import { AutoTokenizer, AutoModelForTokenClassification, Tensor } from '@huggingface/transformers';
import type { PreTrainedTokenizer, PreTrainedModel, ProgressInfo } from '@huggingface/transformers';
import { MODEL_ID, MODEL_DTYPE, CONFIDENCE_THRESHOLD, WINDOW_TOKENS, WINDOW_OVERLAP, IGNORED_LABELS } from './config.ts';
import type { RawSpan, EngineStatus } from './types.ts';
import { alignTokens } from '../offscreen/align.ts';
import { makeWindows } from '../offscreen/windows.ts';
import { buildScheme, decodeSpans, softmaxRowsInto, type LabelScheme } from '../offscreen/decode.ts';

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

export interface EngineOptions {
  /** 'wasm' in the browser, 'cpu' (onnxruntime-node) in the helper */
  device: 'wasm' | 'cpu';
  modelId?: string;
}

export interface Engine {
  load(): Promise<unknown>;
  analyze(text: string): Promise<RawSpan[]>;
  getStatus(): EngineStatus;
  setStatusListener(fn: (s: EngineStatus) => void): void;
}

export function createEngine(opts: EngineOptions): Engine {
  const modelId = opts.modelId ?? MODEL_ID;
  let status: EngineStatus = { state: 'idle', progress: 0 };
  let loading: Promise<Loaded> | null = null;
  let onStatus: (s: EngineStatus) => void = () => {};
  const setStatus = (s: EngineStatus) => { status = s; onStatus(s); };

  function load(): Promise<Loaded> {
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
      const tokenizer = await AutoTokenizer.from_pretrained(modelId, { progress_callback });
      const model = await AutoModelForTokenClassification.from_pretrained(modelId, {
        dtype: MODEL_DTYPE, device: opts.device, progress_callback,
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

  async function analyze(text: string): Promise<RawSpan[]> {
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

  return {
    load,
    analyze,
    getStatus: () => status,
    setStatusListener: (fn) => { onStatus = fn; },
  };
}
