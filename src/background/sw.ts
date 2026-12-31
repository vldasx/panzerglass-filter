// Service worker: routes messages, owns the session tag map and the "last processed result" per tab,
// (chrome.debugger is used only where a build still grants it; store builds do not). Raw text only passes glass -> SW -> offscreen.
// The content script only ever receives the cleaned text of the last processed result.

import type { ToBackground, ToOffscreen, ToContent, ProcessResponse, AnalyzeResponse, ErrorResponse, DeliverResponse } from '../shared/messages.ts';
import type { EngineStatus, ProcessResult, TagMap } from '../shared/types.ts';
import { applyTags, cleanedUpTo, cutsOf, normalizeValue, type Cut } from '../shared/tagger.ts';
import { EXCEPTIONS_KEY, ENABLED_KEY } from '../shared/config.ts';
import { SEND_CHAIN, CHILD_CLAIM_TIMEOUT_MS } from '../shared/config.ts';
import { hello, helperProblem, nativeCall, nativeEngineReady, nativeHelper, onNativeStatus } from './native.ts';
import { applyOp, findTerms, mergeSpans, sanitize, type SharedData, type SharedOp } from '../shared/shared-data.ts';

// chrome.storage.session: in memory only, never written to disk, cleared when the browser closes.
// Default access level is TRUSTED_CONTEXTS, so content scripts (and the page) cannot read it.
const S = chrome.storage.session;
const pendingKey = (tabId: number) => `pending:${tabId}`;
const targetKey = (tabId: number) => `target:${tabId}`;

/** last result of a tab: the cleaned text and where its replacements sit (no original text) */
interface Pending { id: string; cleaned: string; length?: number; cuts?: Cut[] }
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
  if (!chrome.offscreen) {
    // Firefox: no offscreen documents, but the background page itself runs WASM. Loaded on first use only;
    // Chrome never runs this line (dynamic import is not allowed in service workers).
    const { handle } = await import('../offscreen/handler.ts');
    return (await handle(msg)) as T;
  }
  const port = await getEnginePort();
  const id = ++reqSeq;
  return new Promise<T>((resolve) => {
    inflight.set(id, resolve as (r: unknown) => void);
    port.postMessage({ id, msg });
  });
}

// ---------- engine: Windows helper first (shared model, native ONNX), offscreen document as fallback ----------
onNativeStatus((status) => {
  chrome.runtime.sendMessage({ target: 'glass', type: 'engine-progress', status }).catch(() => {});
});

async function engine<T>(msg: ToOffscreen): Promise<T> {
  if (await nativeEngineReady()) {
    const res = await nativeCall<T & { ok?: boolean; error?: string }>(msg.type === 'analyze' ? { type: 'analyze', text: msg.text } : { type: msg.type });
    // model removed from the shared folder or helper stopped: use the browser engine for this request
    const failed = !res || (res as { error?: string }).error === 'model-missing' || (res as { error?: string }).error === 'helper stopped';
    if (!failed) return res as T;
  }
  return toOffscreen<T>(msg);
}

/** Firefox: the message itself keeps this page alive; after a restart of the page the model is loaded ahead of its use. */
let warmed = false;
async function keepWarm(): Promise<boolean> {
  if (chrome.offscreen || warmed || !(await isEnabled())) return true;
  warmed = true;
  await engine<EngineStatus>({ target: 'offscreen', type: 'warmup' });
  return true;
}

// ---------- the user's lists (DECISIONS E20) ----------
// Shared ("immer"): with the Windows helper one JSON file for all browsers, mirrored into chrome.storage.local;
// without it only chrome.storage.local. Session ("nur dieses Mal"): chrome.storage.session, for all tabs, until the
// browser closes.
const SHARED_KEY = 'shared';
const SHARED_MERGED_FLAG = 'sharedMerged';
const SESSION_LISTS_KEY = 'sessionLists';

async function localShared(): Promise<SharedData> {
  const got = await chrome.storage.local.get([SHARED_KEY, EXCEPTIONS_KEY]);
  const d = sanitize(got[SHARED_KEY] as SharedData | undefined);
  const legacy = (got[EXCEPTIONS_KEY] as string[] | undefined) ?? []; // 2.1.0 list: taken over once
  if (legacy.length) {
    const merged = sanitize({ ...d, allowed: [...d.allowed, ...legacy] });
    await chrome.storage.local.set({ [SHARED_KEY]: merged });
    await chrome.storage.local.remove(EXCEPTIONS_KEY);
    return merged;
  }
  return d;
}

async function getShared(): Promise<SharedData> {
  const local = await localShared();
  if (!(await nativeHelper())) return local;
  const r = await nativeCall<{ ok: boolean; data: SharedData | null }>({ type: 'shared-get' });
  if (!r?.ok) return local;
  let data = sanitize(r.data);
  const { [SHARED_MERGED_FLAG]: merged } = await chrome.storage.local.get(SHARED_MERGED_FLAG);
  if (!merged) {
    // first contact of this browser with the shared file: bring its own entries along once
    const ops: SharedOp[] = [
      ...local.allowed.filter((v) => !data.allowed.includes(v)).map((value) => ({ op: 'add-allowed' as const, value })),
      ...local.terms.filter((t) => !data.terms.some((x) => x.value === t.value)).map((t) => ({ op: 'add-term' as const, ...t })),
      ...local.placeholders.filter((n) => !data.placeholders.includes(n)).map((name) => ({ op: 'add-placeholder' as const, name })),
    ];
    if (ops.length) {
      const w = await nativeCall<{ ok: boolean; data: SharedData }>({ type: 'shared-op', ops });
      if (w?.ok) data = sanitize(w.data);
    }
    await chrome.storage.local.set({ [SHARED_MERGED_FLAG]: true });
  }
  await chrome.storage.local.set({ [SHARED_KEY]: data });
  return data;
}

async function sharedOps(ops: SharedOp[]): Promise<{ ok: boolean; data: SharedData; error?: string }> {
  if (await nativeHelper()) {
    await getShared(); // first-contact merge before the first write
    const r = await nativeCall<{ ok: boolean; data: SharedData; error?: string }>({ type: 'shared-op', ops });
    if (!r?.ok) return { ok: false, data: await localShared(), error: r?.error ?? 'helper' };
    const data = sanitize(r.data);
    await chrome.storage.local.set({ [SHARED_KEY]: data });
    return { ok: true, data };
  }
  let data = await localShared();
  for (const op of ops) data = applyOp(data, op);
  await chrome.storage.local.set({ [SHARED_KEY]: data });
  return { ok: true, data };
}

async function sessionLists(): Promise<SharedData> {
  return sanitize((await S.get(SESSION_LISTS_KEY))[SESSION_LISTS_KEY] as SharedData | undefined);
}
async function sessionOps(ops: SharedOp[]): Promise<SharedData> {
  let data = await sessionLists();
  for (const op of ops) data = applyOp(data, op);
  await S.set({ [SESSION_LISTS_KEY]: data });
  return data;
}

// ---------- serialize tag-map updates across tabs ----------
let chain: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const p = chain.then(fn, fn);
  chain = p.catch(() => {});
  return p;
}

/** dev builds only: E2E tests set a fixed list of names instead of running the model */
async function fakeAnalyze(text: string): Promise<AnalyzeResponse | null> {
  const o = (await S.get(['__fakeTerms', '__fakeDelay'])) as { __fakeTerms?: [string, string][]; __fakeDelay?: number };
  const terms = o.__fakeTerms;
  if (!terms) return null;
  if (o.__fakeDelay) await new Promise((r) => setTimeout(r, o.__fakeDelay)); // a real model needs time too
  const spans: AnalyzeResponse['spans'] = [];
  for (const [value, label] of terms) {
    for (let i = text.indexOf(value); i >= 0; i = text.indexOf(value, i + 1)) spans.push({ start: i, end: i + value.length, label, score: 0.99 });
  }
  return { ok: true, spans, ms: 1 };
}

async function process(tabId: number, text: string): Promise<ProcessResponse> {
  const t0 = Date.now();
  const res = (__DEV__ && (await fakeAnalyze(text))) || await engine<AnalyzeResponse | ErrorResponse>({ target: 'offscreen', type: 'analyze', text });
  if (!res?.ok) return { ok: false, error: res?.error ?? 'engine unavailable' };
  const [shared, session] = await Promise.all([getShared().catch(() => localShared()), sessionLists()]);
  return serial(async () => {
    const { tagMap } = (await S.get('tagMap')) as { tagMap?: TagMap };
    const map: TagMap = tagMap ?? { byKey: {}, counters: {} };
    // own terms (always + this session) win over the model; allowed values (always + this session) stay readable
    const spans = mergeSpans(res.spans, findTerms(text, [...shared.terms, ...session.terms]));
    const allowed = new Set([...shared.allowed, ...session.allowed].map(normalizeValue));
    const { cleaned, spans: tagged } = applyTags(text, spans, map, allowed);
    const result: ProcessResult = { id: crypto.randomUUID(), original: text, cleaned, spans: tagged, ms: Date.now() - t0 };
    await S.set({ tagMap: map, [pendingKey(tabId)]: { id: result.id, cleaned, length: text.length, cuts: cutsOf(tagged) } satisfies Pending });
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
async function stage(tabId: number, resultId: string, upTo?: number): Promise<boolean> {
  const store = await S.get([pendingKey(tabId), targetKey(tabId)]);
  const pending = store[pendingKey(tabId)] as Pending | undefined;
  const target = store[targetKey(tabId)] as TargetRef | undefined;
  if (!pending || pending.id !== resultId || !target) return false;
  // live typing: only the part the pane has finished (a replacement is never cut in half)
  const text = typeof upTo === 'number' && pending.cuts && upTo < (pending.length ?? Infinity)
    ? cleanedUpTo(pending.cleaned, pending.cuts, upTo).text
    : pending.cleaned;
  const msg: ToContent = { target: 'content', type: 'stage', text };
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
  if (!chrome.debugger) {
    // Firefox & co.: no chrome.debugger -> the helper presses a real Enter (only into this browser's foreground window)
    const r = await nativeCall<{ ok: boolean; reason?: string }>({ type: 'enter' });
    if (!r?.ok) throw new Error(`enter: ${r?.reason ?? 'no helper'}`);
    return;
  }
  const base = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
  await withDebugger(tabId, async (t) => {
    await cdp(t, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
    await cdp(t, 'Input.dispatchKeyEvent', { type: 'char', ...base, text: '\r', unmodifiedText: '\r' });
    await cdp(t, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  });
}

async function cdpInsert(tabId: number): Promise<boolean> {
  if (!chrome.debugger) return false; // DOM insertion only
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
      return reply(engine<EngineStatus>({ target: 'offscreen', type: 'warmup' }));
    case 'engine-status':
      return reply(engine<EngineStatus>({ target: 'offscreen', type: 'status' }));
    case 'process':
      if (tabId == null || !isGlass(sender)) return false;
      return reply(process(tabId, msg.text));
    case 'keep-warm':
      if (!isGlass(sender)) return false;
      return reply(keepWarm());
    case 'ui-get':
      if (tabId == null || !isGlass(sender)) return false;
      return reply(S.get(`ui:${tabId}`).then((o) => o[`ui:${tabId}`] ?? null));
    case 'ui-set':
      if (tabId == null || !isGlass(sender)) return false;
      return reply(S.set({ [`ui:${tabId}`]: msg.ui }).then(() => true));
    case 'helper-info':
      return reply(nativeHelper().then((h) => ({ connected: !!h, version: h?.version ?? null, model: !!h?.model, problem: helperProblem() })));
    case 'lists-get':
      if (!isGlass(sender)) return false;
      return reply(Promise.all([getShared().catch(() => localShared()), sessionLists()]).then(([shared, session]) => ({ shared, session, helper: !!hello() })));
    case 'lists-op':
      if (!isGlass(sender) || !Array.isArray(msg.ops)) return false;
      return reply(msg.scope === 'session' ? sessionOps(msg.ops.slice(0, 100)).then((data) => ({ ok: true, data })) : sharedOps(msg.ops.slice(0, 100)));
    case 'send':
      if (tabId == null || !isGlass(sender)) return false;
      return reply(deliver(tabId, msg.resultId));

    case 'stage':
      if (tabId == null || !isGlass(sender)) return false;
      return reply(stage(tabId, msg.resultId, msg.upTo));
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
  await chrome.action.setTitle({ title: on ? 'PanzerGlas Filter: ein (Klick = aus)' : 'PanzerGlas Filter: aus (Klick = ein)' });
}
async function isEnabled() {
  return ((await chrome.storage.local.get(ENABLED_KEY))[ENABLED_KEY] as boolean | undefined) !== false;
}
// ---------- toolbar icon / shortcut (2.4.1, DECISIONS E29) ----------
// The content script runs by itself only on the chat sites listed in the manifest. On every other site a click on the
// icon (or Alt+Shift+P) puts it into that tab via activeTab: no standing access to all websites.
// Click where the pane is already shown = off (all tabs), click when off = on again and shown in this tab.
async function hasContentScript(tabId: number): Promise<boolean> {
  const ping: ToContent = { target: 'content', type: 'ping' };
  return chrome.tabs.sendMessage(tabId, ping, { frameId: 0 }).then((r) => r === true, () => false);
}
async function injectInto(tabId: number): Promise<boolean> {
  try {
    // all frames the tab grants access to (activeTab covers the top frame's site; other sites' frames are skipped)
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['content/content.js'] });
    return true;
  } catch {
    return false; // chrome:// pages, the Web Store, PDF viewer …
  }
}
chrome.action.onClicked.addListener(async (tab) => {
  const on = await isEnabled();
  const present = tab.id != null && (await hasContentScript(tab.id));
  if (on && present) {
    await chrome.storage.local.set({ [ENABLED_KEY]: false }); // content scripts react to the change
    await showEnabled(false);
    return;
  }
  if (!on) { await chrome.storage.local.set({ [ENABLED_KEY]: true }); await showEnabled(true); }
  if (tab.id != null && !present) await injectInto(tab.id);
});

// ---------- after installing: model in the background, "pin the icon" page ----------
async function warmupAfterInstall() {
  // the Windows helper brings its own model; otherwise the browser engine downloads it now, not at the first use
  await engine<EngineStatus>({ target: 'offscreen', type: 'warmup' }).catch(() => {});
}
/** tabs of the listed chat sites that were open before the install get the pane without reloading */
async function injectIntoOpenChatTabs() {
  const matches = chrome.runtime.getManifest().content_scripts?.[0]?.matches ?? [];
  if (!matches.length) return;
  const tabs = await chrome.tabs.query({ url: matches }).catch(() => [] as chrome.tabs.Tab[]);
  for (const t of tabs) if (t.id != null && !t.discarded && !(await hasContentScript(t.id))) await injectInto(t.id);
}
chrome.runtime.onInstalled.addListener((d) => {
  void isEnabled().then(showEnabled);
  if (d.reason === 'install') {
    void injectIntoOpenChatTabs();
    void warmupAfterInstall();
    // Chrome, Edge, Opera hide new icons in the extensions menu; Firefox puts it on the toolbar itself (default_area)
    if (chrome.offscreen) void chrome.tabs.create({ url: chrome.runtime.getURL('welcome/welcome.html') });
  }
});
chrome.runtime.onStartup.addListener(() => { void isEnabled().then(showEnabled); });
void isEnabled().then(showEnabled);

chrome.tabs.onRemoved.addListener((tabId) => {
  S.remove([pendingKey(tabId), targetKey(tabId), `ui:${tabId}`]).catch(() => {});
});
