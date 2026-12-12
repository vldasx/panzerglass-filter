// Service worker: routes messages, owns the session tag map and the "last processed result" per tab,
// and runs chrome.debugger for trusted input. Raw text only passes glass -> SW -> offscreen.
// The content script only ever receives the cleaned text of the last processed result.

import type { ToBackground, ToOffscreen, ToContent, ProcessResponse, AnalyzeResponse, ErrorResponse, DeliverResponse } from '../shared/messages.ts';
import type { EngineStatus, ProcessResult, TagMap } from '../shared/types.ts';
import { applyTags, normalizeValue } from '../shared/tagger.ts';
import { EXCEPTIONS_KEY, ENABLED_KEY } from '../shared/config.ts';
import { SEND_CHAIN, CHILD_CLAIM_TIMEOUT_MS } from '../shared/config.ts';

// chrome.storage.session: in memory only, never written to disk, cleared when the browser closes.
// Default access level is TRUSTED_CONTEXTS, so content scripts (and the page) cannot read it.
const S = chrome.storage.session;
const pendingKey = (tabId: number) => `pending:${tabId}`;
const targetKey = (tabId: number) => `target:${tabId}`;

interface Pending { id: string; cleaned: string }
interface TargetRef { frameId: number }

// ---------- offscreen engine ----------
let creating: Promise<void> | null = null;
async function ensureOffscreen(): Promise<void> {
  const url = chrome.runtime.getURL('offscreen/offscreen.html');
  const existing = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT], documentUrls: [url] });
  if (existing.length) return;
  if (!creating) {
    creating = chrome.offscreen
      .createDocument({ url, reasons: [chrome.offscreen.Reason.WORKERS], justification: 'Runs the local PII detection model (ONNX/WASM) once for all tabs.' })
      .finally(() => { creating = null; });
  }
  await creating;
}

// Requests to the engine go over a dedicated Port, so raw text is delivered point-to-point
// and is never broadcast to other extension contexts (e.g. glass iframes in other tabs).
let enginePort: chrome.runtime.Port | null = null;
let portWaiters: ((p: chrome.runtime.Port) => void)[] = [];
let reqSeq = 0;
const inflight = new Map<number, (res: unknown) => void>();

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'engine' || port.sender?.url !== chrome.runtime.getURL('offscreen/offscreen.html')) return;
  enginePort = port;
  port.onMessage.addListener((m: { id: number; res: unknown }) => { inflight.get(m.id)?.(m.res); inflight.delete(m.id); });
  port.onDisconnect.addListener(() => {
    if (enginePort === port) enginePort = null;
    for (const [id, cb] of inflight) { cb({ ok: false, error: 'engine restarted' }); inflight.delete(id); }
  });
  portWaiters.forEach((w) => w(port));
  portWaiters = [];
});

async function getEnginePort(): Promise<chrome.runtime.Port> {
  if (enginePort) return enginePort;
  await ensureOffscreen();
  if (enginePort) return enginePort;
  const p = new Promise<chrome.runtime.Port>((resolve) => portWaiters.push(resolve));
  // ask an already-running offscreen document to (re)connect; carries no user data
  chrome.runtime.sendMessage({ target: 'offscreen', type: 'connect' }).catch(() => {});
  return p;
}

async function toOffscreen<T>(msg: ToOffscreen): Promise<T> {
  const port = await getEnginePort();
  const id = ++reqSeq;
  return new Promise<T>((resolve) => {
    inflight.set(id, resolve as (r: unknown) => void);
    port.postMessage({ id, msg });
  });
}

// ---------- serialize tag-map updates across tabs ----------
let chain: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const p = chain.then(fn, fn);
  chain = p.catch(() => {});
  return p;
}

async function process(tabId: number, text: string, allowOnce: string[] = []): Promise<ProcessResponse> {
  const t0 = Date.now();
  const res = await toOffscreen<AnalyzeResponse | ErrorResponse>({ target: 'offscreen', type: 'analyze', text });
  if (!res?.ok) return { ok: false, error: res?.error ?? 'engine unavailable' };
  return serial(async () => {
    const { tagMap } = (await S.get('tagMap')) as { tagMap?: TagMap };
    const map: TagMap = tagMap ?? { byKey: {}, counters: {} };
    // exceptions ("immer erlauben") live in chrome.storage.local, chosen by the user; plus "Nur dieses Mal" values
    const stored = ((await chrome.storage.local.get(EXCEPTIONS_KEY))[EXCEPTIONS_KEY] as string[] | undefined) ?? [];
    const allowed = new Set([...stored, ...allowOnce].map(normalizeValue));
    const { cleaned, spans } = applyTags(text, res.spans, map, allowed);
    const result: ProcessResult = { id: crypto.randomUUID(), original: text, cleaned, spans, ms: Date.now() - t0 };
    await S.set({ tagMap: map, [pendingKey(tabId)]: { id: result.id, cleaned } satisfies Pending });
    return { ok: true, result } as const;
  });
}

// ---------- targets ----------
const childClaimWaiters = new Map<number, (frameId: number | null) => void>();

async function deliver(tabId: number, resultId: string): Promise<DeliverResponse> {
  const store = await S.get([pendingKey(tabId), targetKey(tabId)]);
  const pending = store[pendingKey(tabId)] as Pending | undefined;
  const target = store[targetKey(tabId)] as TargetRef | undefined;
  if (!pending || pending.id !== resultId) return { ok: false, reason: 'stale' };
  if (!target) return { ok: false, reason: 'no-target' };
  const msg: ToContent = { target: 'content', type: 'deliver', text: pending.cleaned, chain: SEND_CHAIN };
  try {
    const res = (await chrome.tabs.sendMessage(tabId, msg, { frameId: target.frameId })) as DeliverResponse | undefined;
    if (!res) return { ok: false, reason: 'target-lost' };
    if (res.ok) await S.remove(pendingKey(tabId));
    return res;
  } catch {
    // frame navigated away / content script gone
    return { ok: false, reason: 'target-lost' };
  }
}

// ---------- Große Änderung 1: staged text in the field ----------
async function stage(tabId: number, resultId: string): Promise<boolean> {
  const store = await S.get([pendingKey(tabId), targetKey(tabId)]);
  const pending = store[pendingKey(tabId)] as Pending | undefined;
  const target = store[targetKey(tabId)] as TargetRef | undefined;
  if (!pending || pending.id !== resultId || !target) return false;
  const msg: ToContent = { target: 'content', type: 'stage', text: pending.cleaned };
  try {
    return !!(await chrome.tabs.sendMessage(tabId, msg, { frameId: target.frameId }));
  } catch {
    return false;
  }
}
async function unstage(tabId: number): Promise<boolean> {
  const target = (await S.get(targetKey(tabId)))[targetKey(tabId)] as TargetRef | undefined;
  if (!target) return true;
  const msg: ToContent = { target: 'content', type: 'unstage' };
  try { return !!(await chrome.tabs.sendMessage(tabId, msg, { frameId: target.frameId })); } catch { return false; }
}
async function stagedSent(tabId: number, frameId: number) {
  const target = (await S.get(targetKey(tabId)))[targetKey(tabId)] as TargetRef | undefined;
  if (!target || target.frameId !== frameId) return;
  await S.remove(pendingKey(tabId));
  chrome.runtime.sendMessage({ target: 'glass', type: 'staged-sent', tabId }).catch(() => {});
}

// ---------- chrome.debugger (trusted input), attached only for the moment of use ----------
async function withDebugger<T>(tabId: number, fn: (t: chrome.debugger.Debuggee) => Promise<T>): Promise<T> {
  const t: chrome.debugger.Debuggee = { tabId };
  await chrome.debugger.attach(t, '1.3');
  try { return await fn(t); } finally { await chrome.debugger.detach(t).catch(() => {}); }
}
const cdp = (t: chrome.debugger.Debuggee, method: string, params?: object) => chrome.debugger.sendCommand(t, method, params);

async function cdpEnter(tabId: number) {
  const base = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
  await withDebugger(tabId, async (t) => {
    await cdp(t, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
    await cdp(t, 'Input.dispatchKeyEvent', { type: 'char', ...base, text: '\r', unmodifiedText: '\r' });
    await cdp(t, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  });
}

async function cdpInsert(tabId: number): Promise<boolean> {
  const { [pendingKey(tabId)]: pending } = (await S.get(pendingKey(tabId))) as Record<string, Pending | undefined>;
  if (!pending) return false; // only the last cleaned result can ever be typed
  await withDebugger(tabId, (t) => cdp(t, 'Input.insertText', { text: pending.cleaned }));
  return true;
}

// ---------- router ----------
chrome.runtime.onMessage.addListener((msg: ToBackground, sender, sendResponse) => {
  if (msg?.target !== 'background') return false;
  const tabId = sender.tab?.id;
  const reply = (p: Promise<unknown>) => { p.then(sendResponse, (e) => sendResponse({ ok: false, error: String(e?.message ?? e).slice(0, 300) })); return true; };

  switch (msg.type) {
    case 'tab-id':
      sendResponse(tabId ?? null);
      return false;
    case 'engine-warmup':
      return reply(toOffscreen<EngineStatus>({ target: 'offscreen', type: 'warmup' }));
    case 'engine-status':
      return reply(toOffscreen<EngineStatus>({ target: 'offscreen', type: 'status' }));
    case 'process':
      if (tabId == null || !isGlass(sender)) return false;
      return reply(process(tabId, msg.text, Array.isArray(msg.allowOnce) ? msg.allowOnce.slice(0, 200) : []));
    case 'send':
      if (tabId == null || !isGlass(sender)) return false;
      return reply(deliver(tabId, msg.resultId));

    case 'stage':
      if (tabId == null || !isGlass(sender)) return false;
      return reply(stage(tabId, msg.resultId));
    case 'unstage':
      if (tabId == null || !isGlass(sender)) return false;
      return reply(unstage(tabId));
    case 'staged-sent':
      if (tabId == null || isGlass(sender)) return false;
      void stagedSent(tabId, sender.frameId ?? 0);
      return false;

    case 'register-target':
      if (tabId == null) return false;
      return reply(registerTarget(tabId, sender.frameId ?? 0));
    case 'await-child-claim':
      if (tabId == null || sender.frameId !== 0) return false;
      return reply(new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => { childClaimWaiters.delete(tabId); resolve(false); }, CHILD_CLAIM_TIMEOUT_MS);
        childClaimWaiters.set(tabId, (frameId) => {
          clearTimeout(timer); childClaimWaiters.delete(tabId);
          if (frameId == null) return resolve(false);
          registerTarget(tabId, frameId).then(() => resolve(true));
        });
      }));
    case 'claim-target': {
      // a nested frame may only claim while the top frame is waiting for exactly that
      const waiter = tabId != null ? childClaimWaiters.get(tabId) : undefined;
      if (!waiter || !sender.frameId) { sendResponse(false); return false; }
      waiter(sender.frameId);
      sendResponse(true);
      return false;
    }

    case 'cdp-enter':
      if (tabId == null) return false;
      return reply(cdpEnter(tabId).then(() => true));
    case 'cdp-insert':
      if (tabId == null) return false;
      return reply(cdpInsert(tabId));
  }
  return false;
});

async function registerTarget(tabId: number, frameId: number) {
  const prev = (await S.get(targetKey(tabId)))[targetKey(tabId)] as TargetRef | undefined;
  if (prev && prev.frameId !== frameId) {
    const release: ToContent = { target: 'content', type: 'release-target' };
    chrome.tabs.sendMessage(tabId, release, { frameId: prev.frameId }).catch(() => {});
  }
  await S.set({ [targetKey(tabId)]: { frameId } satisfies TargetRef });
  return true;
}

function isGlass(sender: chrome.runtime.MessageSender): boolean {
  return !!sender.url && sender.url.startsWith(chrome.runtime.getURL('glass/glass.html'));
}

// ---------- toolbar icon: click switches the extension on/off ----------
const iconSet = (on: boolean) => Object.fromEntries([16, 32, 48].map((n) => [n, `/icons/${on ? 'on' : 'off'}-${n}.png`]));
async function showEnabled(on: boolean) {
  await chrome.action.setIcon({ path: iconSet(on) });
  await chrome.action.setBadgeText({ text: on ? '' : 'AUS' });
  await chrome.action.setBadgeBackgroundColor({ color: '#6f7777' });
  await chrome.action.setTitle({ title: on ? 'Panzerglass Filter: ein (Klick = aus)' : 'Panzerglass Filter: aus (Klick = ein)' });
}
async function isEnabled() {
  return ((await chrome.storage.local.get(ENABLED_KEY))[ENABLED_KEY] as boolean | undefined) !== false;
}
chrome.action.onClicked.addListener(async () => {
  const on = !(await isEnabled());
  await chrome.storage.local.set({ [ENABLED_KEY]: on }); // content scripts react to the change
  await showEnabled(on);
});
chrome.runtime.onStartup.addListener(() => { void isEnabled().then(showEnabled); });
chrome.runtime.onInstalled.addListener(() => { void isEnabled().then(showEnabled); });
void isEnabled().then(showEnabled);

chrome.tabs.onRemoved.addListener((tabId) => {
  S.remove([pendingKey(tabId), targetKey(tabId), `ui:${tabId}`]).catch(() => {});
});
