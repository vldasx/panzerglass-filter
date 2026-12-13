import type { ToOffscreen } from '../shared/messages.ts';
import { handle, warm } from './handler.ts';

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
warm();
