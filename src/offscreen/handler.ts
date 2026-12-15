// The browser engine's request handler. Runs in the offscreen document (Chrome, Edge, Opera) or, in Firefox,
// directly in the background page, which can run WASM and has no offscreen documents (DECISIONS E21).
import type { ToOffscreen, ToGlass } from '../shared/messages.ts';
import { analyze, getStatus, load, setStatusListener } from './engine.ts';

// Progress broadcast to glass pages (no user data in it).
setStatusListener((status) => {
  const msg: ToGlass = { target: 'glass', type: 'engine-progress', status };
  chrome.runtime.sendMessage(msg).catch(() => {}); // no glass page open -> fine
});

export async function handle(msg: ToOffscreen): Promise<unknown> {
  switch (msg.type) {
    case 'status': return getStatus();
    case 'warmup': load().catch(() => {}); return getStatus();
    case 'analyze': {
      const t0 = performance.now();
      try {
        const spans = await analyze(msg.text);
        return { ok: true, spans, ms: Math.round(performance.now() - t0) };
      } catch (err) {
        // never echo the text in errors
        return { ok: false, error: String((err as Error)?.message ?? err).slice(0, 300) };
      }
    }
    default: return null;
  }
}

export function warm() { load().catch(() => {}); }
