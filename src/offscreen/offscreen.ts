import type { ToOffscreen, ToGlass } from '../shared/messages.ts';
import { analyze, getStatus, load, setStatusListener } from './engine.ts';

// Progress broadcast to glass pages (no user data in it).
setStatusListener((status) => {
  const msg: ToGlass = { target: 'glass', type: 'engine-progress', status };
  chrome.runtime.sendMessage(msg).catch(() => {}); // no glass page open -> fine
});

async function handle(msg: ToOffscreen): Promise<unknown> {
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

// Requests come over a Port from the service worker (point-to-point, never broadcast).
let port: chrome.runtime.Port | null = null;
function connect() {
  if (port) return;
  port = chrome.runtime.connect({ name: 'engine' });
  port.onMessage.addListener(async (m: { id: number; msg: ToOffscreen }) => {
    const res = await handle(m.msg);
    port?.postMessage({ id: m.id, res });
  });
  // the service worker went to sleep; it will ask us to reconnect when it needs us
  port.onDisconnect.addListener(() => { port = null; });
}

chrome.runtime.onMessage.addListener((msg: ToOffscreen, _sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return false;
  if (msg.type === 'connect') connect();
  sendResponse(true);
  return false;
});

connect();
load().catch(() => {});
