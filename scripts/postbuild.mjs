// Copies the manifest and the ONNX Runtime WASM files into dist/.
// ORT must be served from the extension itself: MV3 forbids remote code and
// the spec forbids any network call except the one-time model download.
import { cpSync, mkdirSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = resolve(root, 'dist');
cpSync(resolve(root, 'manifest.json'), resolve(dist, 'manifest.json'));
if (existsSync(resolve(root, 'icons'))) cpSync(resolve(root, 'icons'), resolve(dist, 'icons'), { recursive: true });

// Use the onnxruntime-web that transformers.js itself depends on (nested copy first, then hoisted).
const candidates = [
  resolve(root, 'node_modules/@huggingface/transformers/node_modules/onnxruntime-web/dist'),
  resolve(root, 'node_modules/onnxruntime-web/dist'),
];
const ortDir = candidates.find((d) => existsSync(d));
if (!ortDir) throw new Error('onnxruntime-web not found');
mkdirSync(resolve(dist, 'ort'), { recursive: true });
// transformers.js imports onnxruntime-web/webgpu, whose runtime is the "asyncify" build
for (const f of ['ort-wasm-simd-threaded.asyncify.mjs', 'ort-wasm-simd-threaded.asyncify.wasm']) {
  cpSync(resolve(ortDir, f), resolve(dist, 'ort', f));
}
// Vite also emits a copy of the wasm next to the bundle (unused, we set wasmPaths); drop the duplicate
for (const f of readdirSync(resolve(dist, 'assets'))) if (f.endsWith('.wasm')) rmSync(resolve(dist, 'assets', f));
console.log('postbuild: manifest + ORT wasm copied');
