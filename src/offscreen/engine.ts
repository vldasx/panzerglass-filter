// Browser engine: one offscreen document for all tabs, ONNX/WASM, model from Hugging Face (cached in the Cache API).
// Used only when the Windows helper "PanzerGlas Filter Dienst" is not installed (see DECISIONS E18).

import { env } from '@huggingface/transformers';
import { createEngine } from '../shared/engine-core.ts';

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

const engine = createEngine({ device: 'wasm' });
export const { load, analyze, getStatus, setStatusListener } = engine;
