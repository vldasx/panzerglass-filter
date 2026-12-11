// Glass pane UI. Runs in an extension-origin iframe: the site cannot read what is typed here.
// States (spec §2): IDLE -> TARGETING -> EDITING -> REVIEW -> SENDING -> IDLE.

import type { GlassToParent, ParentToGlass, ToBackground, ToGlass, ProcessResponse, DeliverResponse } from '../shared/messages.ts';
import type { EngineStatus, HistoryEntry, ProcessResult, TaggedSpan } from '../shared/types.ts';
import { STAGE_IN_FIELD } from '../shared/config.ts';
import { ABOUT, APP_FULL_NAME, APP_NAME, APP_SUBTITLE, APP_VERSION, HELP } from '../shared/about.ts';

// 'staged' = Große Änderung 1: cleaned text already waits in the site's field, pane lifted above it
type State = 'idle' | 'targeting' | 'editing' | 'review' | 'staged' | 'sending';

interface UiState { draft: string; last: ProcessResult | null; history: HistoryEntry[] }

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const tile = $('tile'), tileHint = $('tileHint');
const panel = $('panel'), handle = $('handle'), closeBtn = $('close');
const scroll = $('scroll'), historyEl = $('history');
const input = $<HTMLTextAreaElement>('input'), review = $('review');
const statusEl = $('status'), sendBtn = $<HTMLButtonElement>('send');
const loader = $('loader'), loaderText = $('loaderText'), barFill = $('barFill');

const bg = <T>(m: ToBackground) => chrome.runtime.sendMessage(m) as Promise<T>;
const toParent = (m: GlassToParent) => window.parent.postMessage(m, '*'); // carries no text

let state: State = 'idle';
let tabId: number | null = null;
let ui: UiState = { draft: '', last: null, history: [] };
let engine: EngineStatus = { state: 'idle', progress: 0 };
let busy = false;

// ---------- session persistence (chrome.storage.session: memory only, survives reload) ----------
const uiKey = () => `ui:${tabId}`;
let saveTimer = 0;
function save(now = false) {
  if (tabId == null) return;
  clearTimeout(saveTimer);
  const run = () => chrome.storage.session.set({ [uiKey()]: ui });
  if (now) run(); else saveTimer = window.setTimeout(run, 250);
}
async function restore() {
  tabId = await bg<number | null>({ target: 'background', type: 'tab-id' });
  if (tabId == null) return;
  const got = (await chrome.storage.session.get(uiKey()))[uiKey()] as UiState | undefined;
  if (got) ui = got;
}

// ---------- rendering ----------
function renderDiff(original: string, spans: TaggedSpan[]): DocumentFragment {
  const f = document.createDocumentFragment();
  let pos = 0;
  for (const s of spans) {
    if (s.start > pos) f.append(original.slice(pos, s.start));
    const del = document.createElement('del');
    del.className = 'orig';
    del.textContent = original.slice(s.start, s.end);
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = s.tag;
    tag.title = `${s.label} · ${Math.round(s.score * 100)}%`;
    f.append(del, tag);
    pos = s.end;
  }
  if (pos < original.length) f.append(original.slice(pos));
  return f;
}

function renderHistory() {
  historyEl.replaceChildren(...ui.history.map((h) => {
    const li = document.createElement('li');
    li.append(renderDiff(h.original, h.spans));
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = `gesendet ${new Date(h.sentAt).toLocaleTimeString('de-DE')}`;
    li.append(meta);
    return li;
  }));
}

function setStatus(text: string, error = false) {
  statusEl.textContent = text;
  statusEl.classList.toggle('error', error);
}

function hintFor(s: State) {
  if (s === 'editing') return 'Enter = filtern · Umschalt+Enter = neue Zeile · Esc = schließen';
  if (s === 'review') return 'Änderungen prüfen, dann Senden. Jede Bearbeitung führt zurück zur Eingabe.';
  if (s === 'staged') return 'Der gefilterte Text steht schon im Feld darunter: dort senden. Zum Bearbeiten hier auf den Text klicken.';
  return '';
}

function renderEngine() {
  const show = (state === 'editing' || state === 'review' || state === 'staged') && engine.state !== 'ready' && (engine.state === 'loading' || engine.state === 'error');
  loader.hidden = !show || (engine.state === 'loading' && engine.progress >= 1);
  if (engine.state === 'error') {
    loaderText.textContent = 'Das Modell konnte nicht geladen werden.';
    barFill.style.width = '0%';
  } else {
    const pct = Math.round(engine.progress * 100);
    loaderText.textContent = pct > 0 ? `Modell wird heruntergeladen… ${pct} %` : 'Modell wird geladen…';
    barFill.style.width = `${pct}%`;
  }
}

function setState(s: State) {
  if (tipFor && s !== state) closeTip();
  state = s;
  document.body.className = s;
  const shown = s === 'review' || s === 'staged';
  // with the text staged in the site's field the site sends it; no own Senden button (Große Änderung 1)
  sendBtn.hidden = STAGE_IN_FIELD || !shown;
  input.hidden = shown;
  review.hidden = !shown;
  if (s === 'editing' || shown) setStatus(hintFor(s));
  renderEngine();
  if (s === 'editing' || s === 'review') requestAnimationFrame(reportPanelRect);
}

function reportPanelRect() {
  const r = panel.getBoundingClientRect();
  toParent({ gs: 1, type: 'panel-rect', x: r.left, y: r.top, w: r.width, h: r.height });
}

function openPanel() {
  renderHistory();
  input.value = ui.draft;
  if (ui.last && ui.last.original === ui.draft) {
    review.replaceChildren(renderDiff(ui.last.original, ui.last.spans));
    setState('review');
    review.focus();
    if (STAGE_IN_FIELD) void stageInField(ui.last.id, `${ui.last.spans.length} ${ui.last.spans.length === 1 ? 'Ersetzung' : 'Ersetzungen'}`);
  } else {
    setState('editing');
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }
  scroll.scrollTop = scroll.scrollHeight;
  bg<EngineStatus>({ target: 'background', type: 'engine-status' }).then((s) => { if (s) { engine = s; renderEngine(); } }).catch(() => {});
}

function collapse() {
  if (state === 'staged') void unstage(); // close without sending: take the staged text out of the field again
  save(true);
  panel.style.removeProperty('--dx'); panel.style.removeProperty('--dy');
  setState('idle');
  toParent({ gs: 1, type: 'collapse' });
}

const HINT_IDLE = 'auf ein Eingabefeld ziehen';
let hintTimer = 0;
function flashTile(text: string, ms = 4000) {
  tileHint.textContent = text;
  clearTimeout(hintTimer);
  hintTimer = window.setTimeout(() => { tileHint.textContent = HINT_IDLE; }, ms);
}

// ---------- IDLE / TARGETING: drag the tile ----------
tile.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || (e.target as HTMLElement).closest('.mark')) return;
  closeTip();
  tile.setPointerCapture(e.pointerId);
  setState('targeting');
  toParent({ gs: 1, type: 'drag-start', x: e.clientX, y: e.clientY });
});
tile.addEventListener('pointermove', (e) => {
  if (state !== 'targeting') return;
  toParent({ gs: 1, type: 'drag-move', x: e.clientX, y: e.clientY });
});
const endDrag = (e: PointerEvent) => {
  if (state !== 'targeting') return;
  toParent({ gs: 1, type: 'drag-end', x: e.clientX, y: e.clientY });
};
tile.addEventListener('pointerup', endDrag);
tile.addEventListener('pointercancel', endDrag);
// if the pointer leaves the tile the parent's shield takes over; it reports the drop via 'drop-result'

// ---------- messages from the parent content script ----------
window.addEventListener('message', (e) => {
  if (e.source !== window.parent) return;
  const m = e.data as ParentToGlass;
  if (m?.gs !== 1) return;
  if (m.type === 'drop-result') {
    if (m.found) openPanel();
    else { setState('idle'); flashTile('kein Eingabefeld hier', 2500); }
  } else if (m.type === 'collapsed' && state !== 'idle' && state !== 'sending') {
    setState('idle');
  }
});

// engine progress broadcast
chrome.runtime.onMessage.addListener((m: ToGlass) => {
  if (m?.target === 'glass' && m.type === 'engine-progress') { engine = m.status; renderEngine(); }
  if (m?.target === 'glass' && m.type === 'staged-sent' && m.tabId === tabId && state === 'staged') stagedSent();
  return false;
});

// ---------- EDITING ----------
input.addEventListener('input', () => {
  ui.draft = input.value;
  if (ui.last && ui.last.original !== ui.draft) ui.last = null;
  save();
});

input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    void processDraft();
  }
});

async function processDraft() {
  const text = input.value;
  if (!text.trim() || busy) return;
  busy = true;
  setStatus(engine.state === 'ready' ? 'Wird gefiltert…' : 'Warte auf das Modell…');
  try {
    const res = await bg<ProcessResponse>({ target: 'background', type: 'process', text });
    if (input.value !== text || state !== 'editing') return; // changed meanwhile -> ignore stale result
    if (!res?.ok) { setStatus(`Text konnte nicht gefiltert werden: ${res?.error ?? 'keine Antwort'}`, true); return; }
    ui.last = res.result;
    ui.draft = text;
    save(true);
    review.replaceChildren(renderDiff(res.result.original, res.result.spans));
    setState('review');
    const n = res.result.spans.length;
    const summary = `${n === 0 ? 'Nichts zu ersetzen' : `${n} ${n === 1 ? 'Ersetzung' : 'Ersetzungen'}`} · ${res.result.ms} ms`;
    setStatus(summary);
    review.focus();
    if (STAGE_IN_FIELD) await stageInField(res.result.id, summary);
  } finally {
    busy = false;
  }
}

// ---------- Große Änderung 1: text waits in the site's field ----------
async function stageInField(resultId: string, summary: string) {
  const ok = await bg<boolean>({ target: 'background', type: 'stage', resultId }).catch(() => false);
  if (state !== 'review' || ui.last?.id !== resultId) { if (ok) void unstage(); return; }
  if (!ok) { setStatus(`${summary} · Einfügen ins Feld nicht möglich: Scheibe erneut auf das Feld ziehen`, true); return; }
  setState('staged');
  setStatus(`${summary} · ${hintFor('staged')}`);
  toParent({ gs: 1, type: 'stage', on: true });
}
function unstage() {
  return bg<boolean>({ target: 'background', type: 'unstage' }).catch(() => false);
}
function stagedSent() {
  const result = ui.last;
  if (result) ui.history.push({ original: result.original, cleaned: result.cleaned, spans: result.spans, sentAt: Date.now() });
  ui.draft = ''; ui.last = null;
  input.value = '';
  save(true);
  panel.style.removeProperty('--dx'); panel.style.removeProperty('--dy');
  setState('idle');
  toParent({ gs: 1, type: 'collapse' });
  flashTile('gesendet ✓', 2500);
}

// ---------- REVIEW: any edit hides Send and returns to EDITING ----------
function backToEditing() {
  if (state === 'staged') {
    void unstage(); // the staged text disappears from the site's field
    toParent({ gs: 1, type: 'stage', on: false });
  }
  ui.last = null;
  save();
  setState('editing');
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}
review.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' || e.key === 'Tab' || e.metaKey || e.ctrlKey && e.key !== 'v' || e.altKey) return;
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); return; } // Enter in review: nothing to do
  const editing = e.key.length === 1 || e.key === 'Backspace' || e.key === 'Delete' || e.key === 'Enter' || (e.ctrlKey && e.key === 'v');
  if (editing) backToEditing(); // focus moves now, so the key lands in the textarea
});
review.addEventListener('click', backToEditing);

// ---------- SENDING ----------
sendBtn.addEventListener('click', async () => {
  const result = ui.last;
  if ((state !== 'review' && state !== 'staged') || !result) return;
  setState('sending');
  await new Promise((r) => setTimeout(r, 280)); // fly-away animation
  // collapse first so focus can move to the site's field
  toParent({ gs: 1, type: 'collapse' });
  const res = await bg<DeliverResponse>({ target: 'background', type: 'send', resultId: result.id }).catch(() => null);
  const pushHistory = () => {
    ui.history.push({ original: result.original, cleaned: result.cleaned, spans: result.spans, sentAt: Date.now() });
    ui.draft = ''; ui.last = null;
    input.value = '';
  };
  if (res?.ok) { pushHistory(); flashTile('gesendet ✓', 2500); }
  else if (res && res.reason === 'not-sent') { pushHistory(); flashTile('Text eingefügt: zum Senden Enter drücken', 6000); }
  else if (res && (res.reason === 'target-lost' || res.reason === 'no-target')) flashTile('Ziel verloren: erneut ziehen', 6000);
  else if (res && res.reason === 'insert-failed') flashTile('Einfügen fehlgeschlagen: erneut ziehen', 6000);
  else flashTile('Senden fehlgeschlagen: erneut ziehen', 6000);
  save(true);
  panel.style.removeProperty('--dx'); panel.style.removeProperty('--dy');
  setState('idle');
});

// ---------- panel: Esc, close, move ----------
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && (state === 'editing' || state === 'review' || state === 'staged')) {
    e.preventDefault();
    collapse();
  }
});
closeBtn.addEventListener('click', collapse);

let moving: { x: number; y: number; dx: number; dy: number } | null = null;
handle.addEventListener('pointerdown', (e) => {
  if ((e.target as HTMLElement).closest('button') || state === 'staged') return;
  handle.setPointerCapture(e.pointerId);
  const dx = parseFloat(panel.style.getPropertyValue('--dx')) || 0;
  const dy = parseFloat(panel.style.getPropertyValue('--dy')) || 0;
  moving = { x: e.clientX, y: e.clientY, dx, dy };
});
handle.addEventListener('pointermove', (e) => {
  if (!moving) return;
  panel.style.setProperty('--dx', `${moving.dx + e.clientX - moving.x}px`);
  panel.style.setProperty('--dy', `${moving.dy + e.clientY - moving.y}px`);
  reportPanelRect();
});
handle.addEventListener('pointerup', () => { moving = null; });
window.addEventListener('resize', () => { if (state === 'editing' || state === 'review') reportPanelRect(); });
panel.addEventListener('animationend', () => { if (state === 'editing' || state === 'review') reportPanelRect(); });

// ---------- "i" and "?" bubbles ----------
const tip = $('tip'), tipBody = $('tipBody');
let tipFor: HTMLElement | null = null;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, cls?: string) {
  const n = document.createElement(tag);
  if (text != null) n.textContent = text;
  if (cls) n.className = cls;
  return n;
}
function fillTip(kind: 'info' | 'help') {
  if (kind === 'help') {
    const ol = el('ol');
    ol.append(...HELP.map((t) => el('li', t)));
    tipBody.replaceChildren(el('h3', 'So funktioniert es'), ol);
    return;
  }
  const dl = el('dl');
  const row = (k: string, v: string) => dl.append(el('dt', k), el('dd', v));
  row('Version', APP_VERSION);
  row('Lizenz', ABOUT.license);
  row('Modell', ABOUT.model);
  row('Engine', ABOUT.engine);
  const ul = el('ul');
  ul.append(...ABOUT.standards.map((t) => el('li', t)));
  tipBody.replaceChildren(el('h3', `${APP_FULL_NAME} · ${ABOUT.vendor}`), dl, el('div', 'Ausgelegt nach', 'note'), ul);
}
function placeTip(btn: HTMLElement) {
  const b = btn.getBoundingClientRect();
  const t = tip.getBoundingClientRect();
  // on the small tile (bottom left) the bubble opens to the right of the tile; in the panel, left of the button
  const onTile = state === 'idle';
  tip.classList.toggle('right', onTile);
  const left = onTile ? tile.getBoundingClientRect().right + 10 : Math.max(8, b.left - t.width - 10);
  const top = Math.min(Math.max(8, b.top + b.height / 2 - 22), window.innerHeight - t.height - 8);
  tip.style.left = `${left}px`;
  tip.style.top = `${top}px`;
  tip.style.setProperty('--arrow-y', `${Math.round(b.top + b.height / 2 - top - 7)}px`);
  tip.style.visibility = 'visible';
}
function closeTip() {
  if (!tipFor) return;
  tipFor.setAttribute('aria-expanded', 'false');
  tipFor = null;
  tip.hidden = true;
  if (state === 'idle') toParent({ gs: 1, type: 'tip', open: false });
}
document.querySelectorAll<HTMLElement>('.mark[data-tip]').forEach((btn) => {
  btn.setAttribute('aria-expanded', 'false');
  btn.addEventListener('pointerdown', (e) => e.stopPropagation());
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (tipFor === btn) { closeTip(); return; }
    closeTip();
    tipFor = btn;
    btn.setAttribute('aria-expanded', 'true');
    fillTip(btn.dataset.tip as 'info' | 'help');
    tip.hidden = false;
    tip.style.visibility = 'hidden'; // shown once placed
    if (state === 'idle') toParent({ gs: 1, type: 'tip', open: true }); // parent enlarges the iframe; we place after resize
    else placeTip(btn);
  });
});
window.addEventListener('resize', () => { if (tipFor && !tip.hidden) placeTip(tipFor); });
document.addEventListener('pointerdown', (e) => { if (tipFor && !tip.contains(e.target as Node)) closeTip(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && tipFor) { e.stopImmediatePropagation(); closeTip(); } }, true);

// ---------- names ----------
document.title = APP_FULL_NAME;
document.querySelectorAll('#tileName, .eng-name').forEach((n) => { n.textContent = APP_NAME; });
document.querySelectorAll('#tileSub, .eng-sub').forEach((n) => { n.textContent = APP_SUBTITLE; });

// dev builds only: lets the E2E test stage a seeded result without running the model
if (__DEV__) (window as unknown as { __pgStage?: () => Promise<void> }).__pgStage = () => (ui.last && state === 'review' ? stageInField(ui.last.id, 'Test') : Promise.resolve());

// ---------- boot ----------
restore().finally(() => {
  setState('idle');
  toParent({ gs: 1, type: 'ready' });
});
