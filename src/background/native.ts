// Connection to the Windows helper "PanzerGlas Filter Dienst" over Native Messaging (DECISIONS E18).
// The browser starts the helper and gives us a private pipe to it: no network, no port, no other reader.
// When the helper is not installed (or has no model), everything falls back to the offscreen engine.

import { NATIVE_HOST } from '../shared/config.ts';
import type { EngineStatus } from '../shared/types.ts';

interface Hello { ok: true; version: string; model: boolean; enter: boolean }

let port: chrome.runtime.Port | null = null;
let helloMsg: Hello | null = null;
let probing: Promise<Hello | null> | null = null;
/** why the last probe found no helper (shown in the "i" bubble); null while connected or never probed */
let lastProblem: string | null = null;
export function helperProblem(): string | null { return helperState() === 'ok' ? null : lastProblem; }
function helperState() { return helloMsg ? 'ok' : 'none'; }
let seq = 0;
const inflight = new Map<number, (res: unknown) => void>();
let statusListener: (s: EngineStatus) => void = () => {};

export function onNativeStatus(fn: (s: EngineStatus) => void) { statusListener = fn; }

function disconnect() {
  port = null;
  helloMsg = null;
  probing = null;
  for (const [id, cb] of inflight) { cb({ ok: false, error: 'helper stopped' }); inflight.delete(id); }
}

function rawCall<T>(msg: object): Promise<T> {
  return new Promise<T>((resolve) => {
    if (!port) return resolve({ ok: false, error: 'helper not connected' } as T);
    const id = ++seq;
    inflight.set(id, resolve as (r: unknown) => void);
    try { port.postMessage({ id, ...msg }); } catch { inflight.delete(id); resolve({ ok: false, error: 'helper not connected' } as T); }
  });
}

/** Connects once per service-worker lifetime; null = no helper (not installed, or not allowed for this extension id). */
export function nativeHelper(): Promise<Hello | null> {
  if (helloMsg) return Promise.resolve(helloMsg);
  if (probing) return probing;
  if (!chrome.runtime.connectNative) return Promise.resolve(null);
  probing = new Promise<Hello | null>((resolve) => {
    let p: chrome.runtime.Port;
    try { p = chrome.runtime.connectNative(NATIVE_HOST); } catch (err) { lastProblem = String((err as Error)?.message ?? err); probing = null; return resolve(null); }
    port = p;
    p.onMessage.addListener((m: { id?: number; res?: unknown; event?: string; status?: EngineStatus }) => {
      if (m.id != null) { inflight.get(m.id)?.(m.res); inflight.delete(m.id); }
      else if (m.event === 'status' && m.status) statusListener(m.status);
    });
    p.onDisconnect.addListener(() => {
      // "Specified native messaging host not found." when not installed, "Access … forbidden" for a foreign id
      lastProblem = chrome.runtime.lastError?.message ?? (p as unknown as { error?: { message?: string } }).error?.message ?? 'Dienst beendet';
      const wasProbing = !helloMsg;
      disconnect();
      if (wasProbing) resolve(null);
    });
    // first start after install: virus scanners may check the 70 MB runtime for a while
    const timer = setTimeout(() => { if (!helloMsg) { lastProblem = 'keine Antwort nach 25 s'; try { p.disconnect(); } catch { /* gone */ } disconnect(); resolve(null); } }, 25000);
    rawCall<Hello>({ type: 'hello' }).then((h) => {
      clearTimeout(timer);
      if (h && (h as { ok?: boolean }).ok) { helloMsg = h; lastProblem = h.model ? null : 'Modell fehlt im Programmordner'; resolve(h); } else resolve(null);
    });
  });
  return probing;
}

/** Hello of the connected helper, or null (no probe). */
export function hello(): Hello | null { return helloMsg; }

/** The helper can filter: installed and the model is in the shared folder. */
export async function nativeEngineReady(): Promise<boolean> {
  const h = await nativeHelper();
  return !!h?.model;
}

export async function nativeCall<T>(msg: object): Promise<T | null> {
  if (!(await nativeHelper())) return null;
  return rawCall<T>(msg);
}
