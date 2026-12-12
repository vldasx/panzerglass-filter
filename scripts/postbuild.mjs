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

// ---------- Firefox variant: dist-firefox/ (DECISIONS E18) ----------
// Same code; Firefox has no offscreen documents and no chrome.debugger: filtering and the real Enter
// come from the Windows helper "PanzerglassFilter Dienst". Background runs as an event page module.
import { readFileSync, writeFileSync } from 'node:fs';
const ff = resolve(root, 'dist-firefox');
rmSync(ff, { recursive: true, force: true });
cpSync(dist, ff, { recursive: true, filter: (src) => !src.includes(`${dist}/ort`) && !src.includes(`${dist}/offscreen`) && !src.includes("assets/offscreen-") });
const m = JSON.parse(readFileSync(resolve(root, 'manifest.json'), 'utf8'));
delete m.key;
delete m.minimum_chrome_version;
delete m.cross_origin_embedder_policy;
delete m.cross_origin_opener_policy;
m.permissions = m.permissions.filter((p) => p !== 'offscreen' && p !== 'debugger');
m.background = { scripts: ['background/sw.js'], type: 'module' };
m.content_scripts = m.content_scripts.map(({ match_origin_as_fallback, ...c }) => c);
m.content_security_policy.extension_pages = m.content_security_policy.extension_pages.replace(/ connect-src [^;]*;/, " connect-src 'self';");
m.browser_specific_settings = { gecko: { id: 'panzerglass-filter@miletin-software', strict_min_version: '128.0', data_collection_permissions: { required: ['none'] } } };
writeFileSync(resolve(ff, 'manifest.json'), JSON.stringify(m, null, 2));
console.log('postbuild: dist-firefox/ written');

// ---------- Web Store variant: dist-store/ (Chrome Web Store, Edge Add-ons) ----------
// The stores assign their own extension id and refuse the "key" field; everything else is identical to dist/.
const store = resolve(root, 'dist-store');
rmSync(store, { recursive: true, force: true });
cpSync(dist, store, { recursive: true });
const sm = JSON.parse(readFileSync(resolve(root, 'manifest.json'), 'utf8'));
delete sm.key;
writeFileSync(resolve(store, 'manifest.json'), JSON.stringify(sm, null, 2));
console.log('postbuild: dist-store/ written');
