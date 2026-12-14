// PanzerGlas Filter Dienst: Native Messaging host started by Chrome, Edge or Firefox (one process per browser).
// Runs the same filter engine as the extension, but with native ONNX Runtime and the model from the shared
// install folder; keeps the shared exceptions; presses a real Enter for browsers without chrome.debugger.
// Raw text arrives over the browser's private pipe (stdin) and is never written anywhere.
//
//   main.mjs                       Native Messaging host (started by the browser)
//   main.mjs --download-model [--progress <file>]   download the model (installer / start menu)
//   main.mjs --check               exit 0 when the model is present

// stdout belongs to the Native Messaging frames: anything else goes to stderr.
console.log = console.info = console.debug = console.warn = (...a: unknown[]) => { process.stderr.write(a.map(String).join(' ') + '\n'); };

import { env } from '@huggingface/transformers';
import { createEngine } from '../../src/shared/engine-core.ts';
import { readFrames, writer } from './protocol.ts';
import { MODEL_DIR, SHARED_FILE, OLD_EXCEPTIONS_FILE } from './paths.ts';
import { readShared, applySharedOps, importOldExceptions } from './exceptions.ts';
import type { SharedOp } from '../../src/shared/shared-data.ts';
import { pressEnter } from './enter-win.ts';
import { downloadModel, modelPresent } from './download.ts';
import type { EngineStatus } from '../../src/shared/types.ts';

export const HELPER_VERSION = '2.2.0';

type Req =
  | { id: number; type: 'hello' }
  | { id: number; type: 'status' }
  | { id: number; type: 'warmup' }
  | { id: number; type: 'analyze'; text: string }
  | { id: number; type: 'shared-get' }
  | { id: number; type: 'shared-op'; ops: SharedOp[] }
  | { id: number; type: 'enter' };

async function host() {
  env.allowRemoteModels = false; // never touch the network from the host
  env.allowLocalModels = true;
  env.localModelPath = MODEL_DIR + '/';
  env.useFSCache = false;

  const engine = createEngine({ device: 'cpu' });
  const send = writer(process.stdout);
  engine.setStatusListener((status: EngineStatus) => send({ event: 'status', status }));

  const missing = (): EngineStatus => ({ state: 'error', progress: 0, error: 'model-missing' });

  async function handle(m: Req): Promise<unknown> {
    switch (m.type) {
      case 'hello':
        return { ok: true, version: HELPER_VERSION, model: modelPresent(MODEL_DIR), enter: process.platform === 'win32' };
      case 'status':
        return modelPresent(MODEL_DIR) ? engine.getStatus() : missing();
      case 'warmup':
        if (!modelPresent(MODEL_DIR)) return missing();
        engine.load().catch(() => {});
        return engine.getStatus();
      case 'analyze': {
        if (typeof m.text !== 'string') return { ok: false, error: 'bad request' };
        if (!modelPresent(MODEL_DIR)) return { ok: false, error: 'model-missing' };
        const t0 = performance.now();
        try {
          const spans = await engine.analyze(m.text);
          return { ok: true, spans, ms: Math.round(performance.now() - t0) };
        } catch (err) {
          return { ok: false, error: String((err as Error)?.message ?? err).slice(0, 300) }; // never the text
        }
      }
      case 'shared-get':
        try { importOldExceptions(SHARED_FILE, OLD_EXCEPTIONS_FILE); } catch { /* read-only folder: report below */ }
        return { ok: true, data: readShared(SHARED_FILE) };
      case 'shared-op':
        if (!Array.isArray(m.ops)) return { ok: false, error: 'bad request' };
        try {
          return { ok: true, data: applySharedOps(SHARED_FILE, m.ops.slice(0, 500)) };
        } catch (err) {
          return { ok: false, error: `shared file: ${String((err as Error)?.message ?? err).slice(0, 200)}` };
        }
      case 'enter':
        return pressEnter();
      default:
        return { ok: false, error: 'unknown request' };
    }
  }

  readFrames(process.stdin, (raw) => {
    const m = raw as Req;
    if (!m || typeof m !== 'object' || typeof m.id !== 'number') return;
    handle(m).then((res) => send({ id: m.id, res }), (err) => send({ id: m.id, res: { ok: false, error: String(err?.message ?? err).slice(0, 300) } }));
  }, () => process.exit(0));
}

const args = process.argv.slice(2);
if (args.includes('--download-model')) {
  const i = args.indexOf('--progress');
  const progress = i >= 0 ? args[i + 1] : undefined;
  console.error('PanzerGlas Filter: Modell wird heruntergeladen …');
  downloadModel(MODEL_DIR, progress, (s) => process.stderr.write(s)).then((ok) => process.exit(ok ? 0 : 1));
} else if (args.includes('--check')) {
  process.exit(modelPresent(MODEL_DIR) ? 0 : 1);
} else {
  void host();
}
