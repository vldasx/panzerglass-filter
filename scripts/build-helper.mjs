// Builds the Windows helper "PanzerglassFilter Dienst" into dist-helper/dienst/main.mjs (one ES module file).
// Native modules stay outside the bundle and are copied by installer/build.sh: onnxruntime-node, koffi.
// sharp (images) is never used by a token classifier and is replaced by an empty module.
import { build } from 'esbuild';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, writeFileSync } from 'node:fs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = resolve(root, 'dist-helper/dienst');
mkdirSync(out, { recursive: true });

await build({
  entryPoints: [resolve(root, 'helper/src/main.ts')],
  outfile: resolve(out, 'main.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  conditions: ['node'],
  mainFields: ['module', 'main'],
  external: ['onnxruntime-node', 'koffi'],
  plugins: [{
    name: 'no-sharp',
    setup(b) {
      b.onResolve({ filter: /^sharp$/ }, () => ({ path: 'sharp', namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: "export default function sharp() { throw new Error('images not supported'); }", loader: 'js' }));
    },
  }],
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  logLevel: 'warning',
});
writeFileSync(resolve(out, 'package.json'), JSON.stringify({ type: 'module', private: true }, null, 1));
console.log('build-helper: dist-helper/dienst/main.mjs');
