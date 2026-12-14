// Glass pane UI. Runs in an extension-origin iframe: the site cannot read what is typed here.
// States: IDLE -> TARGETING -> EDITING (typing, filtered after every finished word) -> STAGED (text waits in the
// site's field, pane lifted above it; the site sends) -> IDLE. Enter is a new line; the button bottom right takes over.

import type { GlassToParent, ParentToGlass, ToBackground, ToGlass, ProcessResponse, ListsResponse, HelperInfo } from '../shared/messages.ts';
import type { EngineStatus, HistoryEntry, ProcessResult, TaggedSpan } from '../shared/types.ts';
import { ENABLED_KEY } from '../shared/config.ts';
import { cleanPlaceholder, type SharedData, type SharedOp } from '../shared/shared-data.ts';
import { ABOUT, APP_FULL_NAME, APP_NAME, APP_SUBTITLE, APP_VERSION, HELP } from '../shared/about.ts';

type State = 'idle' | 'targeting' | 'editing' | 'staged';

interface UiState { draft: string; last: ProcessResult | null; history: HistoryEntry[] }

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const tile = $('tile'), tileHint = $('tileHint');
const panel = $('panel'), handle = $('handle'), closeBtn = $('close');
const scroll = $('scroll'), historyEl = $('history');
const editor = $('review');
const statusEl = $('status'), sendBtn = $<HTMLButtonElement>('send');
const loader = $('loader'), loaderText = $('loaderText'), barFill = $('barFill');

const bg = <T>(m: ToBackground) => chrome.runtime.sendMessage(m) as Promise<T>;
const toParent = (m: GlassToParent) => window.parent.postMessage(m, '*'); // carries no text

let state: State = 'idle';
let tabId: number | null = null;
let ui: UiState = { draft: '', last: null, history: [] };
let engine: EngineStatus = { state: 'idle', progress: 0 };
/** Große Änderung 1: the pane sits above the site's field (parent in 'staged' layout) until it closes */
let lifted = false;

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
// Each replacement is one non-editable "chip" that remembers its original value, so the text stays editable around
// it and the original text can always be rebuilt (readEditor) for the next filtering run.
function renderDiff(original: string, spans: TaggedSpan[], interactive = false): DocumentFragment {
  const f = document.createDocumentFragment();
  let pos = 0;
  for (const s of spans) {
    if (s.start > pos) f.append(original.slice(pos, s.start));
    const value = original.slice(s.start, s.end);
    const chip = document.createElement('span');
    chip.className = s.allowed ? 'chip ok' : 'chip';
    chip.contentEditable = 'false';
    chip.dataset.orig = value;
    if (s.allowed) {
      const a = document.createElement('span');
      a.className = 'allowed';
      a.textContent = value;
      const ok = document.createElement('span');
      ok.className = 'okmark';
      ok.textContent = '✓';
      ok.title = 'Freigegeben für das LLM';
      chip.append(a, ok);
    } else {
      const del = document.createElement('del');
      del.className = 'orig';
      del.textContent = value;
      chip.append(del);
      if (interactive) {
        const x = document.createElement('button');
        x.className = 'x';
        x.type = 'button';
        x.tabIndex = -1;
        x.textContent = '×';
        x.title = 'Für das LLM freigeben';
        x.setAttribute('aria-label', `„${value}“ für das LLM freigeben`);
        chip.append(x);
      }
      const tag = document.createElement('span');
      tag.className = 'tag';
      tag.textContent = s.tag;
      tag.title = `${s.label} · ${Math.round(s.score * 100)}%`;
      chip.append(tag);
    }
    f.append(chip);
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

const HINT_EDIT = 'Enter = neue Zeile · Wörter markieren = eigener Platzhalter · Esc = schließen';
const HINT_STAGED = 'Der gefilterte Text steht im Feld darunter: dort senden. Zum Bearbeiten hier auf den Text klicken.';

let enginePoll = 0;
function renderEngine() {
  // messages can get lost (Firefox restarts its background page): ask again while the loader is up
  if ((engine.state === 'loading' || engine.state === 'idle') && (state === 'editing' || state === 'staged')) {
    if (!enginePoll) enginePoll = window.setInterval(() => {
      bg<EngineStatus>({ target: 'background', type: 'engine-status' }).then((s) => { if (s) { engine = s; renderEngine(); } }).catch(() => {});
    }, 1500);
  } else if (enginePoll) { clearInterval(enginePoll); enginePoll = 0; }
  const show = (state === 'editing' || state === 'staged') && (engine.state === 'loading' || engine.state === 'error');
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
  if (s === 'idle' || s === 'targeting') lifted = false;
  document.body.className = s;
  document.body.classList.toggle('lifted', lifted);
  sendBtn.hidden = s !== 'editing';
  if (s === 'editing') updateSendBtn();
  if (s !== 'editing') hideMarkBtn();
  renderEngine();
  if (s === 'editing' && !lifted) requestAnimationFrame(reportPanelRect);
}

function reportPanelRect() {
  const r = panel.getBoundingClientRect();
  toParent({ gs: 1, type: 'panel-rect', x: r.left, y: r.top, w: r.width, h: r.height });
}

// ---------- the editor: text + chips, original text rebuilt from it ----------
function readFrom(root: Node, stop?: { node: Node; offset: number }): string {
  let out = '';
  let done = false;
  const walk = (n: Node) => {
    if (done) return;
    if (stop && n === stop.node && n.nodeType === Node.TEXT_NODE) { out += (n.nodeValue ?? '').slice(0, stop.offset); done = true; return; }
    if (n.nodeType === Node.TEXT_NODE) { out += n.nodeValue ?? ''; return; }
    if (!(n instanceof HTMLElement)) return;
    if (n.classList.contains('chip')) { out += n.dataset.orig ?? ''; return; }
    if (n.tagName === 'BR') { out += '\n'; return; }
    const block = n !== root && (n.tagName === 'DIV' || n.tagName === 'P');
    if (block && out && !out.endsWith('\n')) out += '\n';
    const kids = [...n.childNodes];
    for (let i = 0; i < kids.length && !done; i++) {
      if (stop && n === stop.node && i === stop.offset) { done = true; return; }
      walk(kids[i]);
    }
    if (stop && n === stop.node && kids.length === stop.offset) done = true;
  };
  walk(root);
  return out;
}
/** Original text (chips give back their original value). */
function readEditor(): string { return readFrom(editor).replace(/\n$/, ''); }

/** Caret position as an offset into the original text, or null when the caret is elsewhere. */
function caretOffset(): number | null {
  const sel = getSelection();
  if (!sel || !sel.rangeCount || !editor.contains(sel.focusNode)) return null;
  return readFrom(editor, { node: sel.focusNode!, offset: sel.focusOffset }).length;
}
function setCaret(offset: number) {
  let left = offset;
  const sel = getSelection();
  if (!sel) return;
  const place = (node: Node, at: number) => { const r = document.createRange(); r.setStart(node, at); r.collapse(true); sel.removeAllRanges(); sel.addRange(r); };
  for (const n of [...editor.childNodes]) {
    const len = n.nodeType === Node.TEXT_NODE ? (n.nodeValue ?? '').length
      : n instanceof HTMLElement && n.classList.contains('chip') ? (n.dataset.orig ?? '').length
      : n instanceof HTMLElement && n.tagName === 'BR' ? 1 : (n.textContent ?? '').length;
    if (left <= len) {
      if (n.nodeType === Node.TEXT_NODE) return place(n, left);
      const i = [...editor.childNodes].indexOf(n as ChildNode);
      return place(editor, left === 0 ? i : i + 1); // never inside a chip
    }
    left -= len;
  }
  place(editor, editor.childNodes.length);
}

let renderedSig = '';
const sig = (r: ProcessResult | null) => r ? JSON.stringify([r.original, r.spans.map((s) => [s.start, s.end, s.tag, !!s.allowed])]) : '';
/** Shows `result` in the editor; keeps the caret where it was (in original-text coordinates). */
function renderEditor(result: ProcessResult | null, text: string) {
  const nextSig = result ? sig(result) : JSON.stringify([text]);
  if (nextSig === renderedSig && readEditor() === text) return;
  const caret = document.activeElement === editor ? caretOffset() : null;
  const top = editor.scrollTop;
  editor.replaceChildren(result ? renderDiff(result.original, result.spans, true) : document.createTextNode(text));
  // a trailing line break needs a <br> to be visible in contenteditable
  if (text.endsWith('\n')) editor.append(document.createElement('br'));
  renderedSig = nextSig;
  editor.scrollTop = top;
  if (caret != null) setCaret(caret);
}

// ---------- filtering while typing: after every finished word ----------
const WORD_END = /[\s.,;:!?)\]}"'»“”‘’…/\\-]$/u;
let liveTimer = 0;
let liveSeq = 0;
let inFlight = 0;

function fresh(): boolean { return !!ui.last && ui.last.original === readEditor(); }
function updateSendBtn() {
  const text = readEditor();
  if (!text.trim()) { sendBtn.disabled = true; sendBtn.textContent = 'Filterung fertig · übernehmen'; return; }
  if (inFlight) { sendBtn.disabled = true; sendBtn.textContent = 'Wird gefiltert …'; return; }
  sendBtn.disabled = false;
  sendBtn.textContent = fresh() ? 'Filterung fertig · übernehmen' : 'Filtern und übernehmen';
}
function summary(r: ProcessResult) {
  const n = r.spans.filter((s) => !s.allowed).length;
  return `${n === 0 ? 'Nichts zu ersetzen' : `${n} ${n === 1 ? 'Ersetzung' : 'Ersetzungen'}`} · ${r.ms} ms`;
}
function scheduleFilter(delay = 60) {
  clearTimeout(liveTimer);
  liveTimer = window.setTimeout(() => void filterNow(), delay);
}
/** Filters the editor's text now. Resolves with the result, or null when the text changed meanwhile / failed. */
async function filterNow(): Promise<ProcessResult | null> {
  clearTimeout(liveTimer);
  const text = readEditor();
  if (!text.trim()) { ui.last = null; updateSendBtn(); return null; }
  if (fresh()) return ui.last;
  const seq = ++liveSeq;
  inFlight++;
  updateSendBtn();
  if (engine.state !== 'ready') setStatus('Warte auf das Modell…');
  try {
    const res = await bg<ProcessResponse>({ target: 'background', type: 'process', text });
    if (seq !== liveSeq || readEditor() !== text) return null; // typed on meanwhile: a newer run follows
    if (!res?.ok) { setStatus(`Text konnte nicht gefiltert werden: ${res?.error ?? 'keine Antwort'}`, true); return null; }
    if (engine.state !== 'ready') { engine = { state: 'ready', progress: 1 }; renderEngine(); }
    ui.last = res.result;
    ui.draft = text;
    save();
    if (state === 'editing' || state === 'staged') renderEditor(res.result, text);
    setStatus(`${summary(res.result)} · ${HINT_EDIT}`);
    return res.result;
  } finally {
    inFlight--;
    updateSendBtn();
  }
}

function openPanel() {
  renderHistory();
  renderedSig = '';
  renderEditor(ui.last && ui.last.original === ui.draft ? ui.last : null, ui.draft);
  setState('editing');
  setStatus(HINT_EDIT);
  editor.focus();
  setCaret(ui.draft.length);
  if (ui.draft.trim() && !fresh()) scheduleFilter(0);
  historyEl.scrollTop = historyEl.scrollHeight;
  bg<EngineStatus>({ target: 'background', type: 'engine-status' }).then((s) => { if (s) { engine = s; renderEngine(); } }).catch(() => {});
}

/** ✕ / Esc. While the filtered text waits in the site's field it stays there (the user sends it on the site). */
function collapse() {
  if (state === 'staged') { keepStaged(); return; }
  closePanel();
}
/** Extension switched off: close without sending and take a staged text out of the field again. */
function forceClose() {
  if (state === 'staged') void unstage();
  closePanel();
}
function keepStaged() {
  const result = ui.last;
  if (result) ui.history.push({ original: result.original, cleaned: result.cleaned, spans: result.spans, sentAt: Date.now() });
  ui.draft = ''; ui.last = null;
  editor.replaceChildren();
  renderedSig = '';
  closePanel();
  flashTile('Text steht im Feld ✓', 2500);
}
function closePanel() {
  save(true);
  closeAllow(); closeMark();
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
  if (e.button !== 0 || (e.target as HTMLElement).closest('.mark, .tile-off')) return;
  closeTip();
  // Pointer capture at once (no round trip to the parent), so a fast flick that leaves the small pane at once
  // still reaches us. Moves are reported in screen coordinates: they do not shift while the iframe itself moves.
  try { tile.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  setState('targeting');
  toParent({ gs: 1, type: 'drag-start', x: e.clientX, y: e.clientY, sx: e.screenX, sy: e.screenY });
});
tile.addEventListener('pointermove', (e) => {
  if (state !== 'targeting') return;
  toParent({ gs: 1, type: 'drag-move', x: e.clientX, y: e.clientY, sx: e.screenX, sy: e.screenY });
});
const endDrag = (e: PointerEvent) => {
  if (state !== 'targeting') return;
  toParent({ gs: 1, type: 'drag-end', x: e.clientX, y: e.clientY, sx: e.screenX, sy: e.screenY });
};
tile.addEventListener('pointerup', endDrag);
tile.addEventListener('pointercancel', endDrag);

// ---------- ✕ on the small pane: switch the extension off (the toolbar icon switches it on again) ----------
$('tileOff').addEventListener('pointerdown', (e) => e.stopPropagation());
$('tileOff').addEventListener('click', (e) => {
  e.stopPropagation();
  closeTip();
  void chrome.storage.local.set({ [ENABLED_KEY]: false }); // the content script hides the pane, the SW greys the icon
});

// ---------- messages from the parent content script ----------
window.addEventListener('message', (e) => {
  if (e.source !== window.parent) return;
  const m = e.data as ParentToGlass;
  if (m?.gs !== 1) return;
  if (m.type === 'drop-result') {
    if (m.found) openPanel();
    else { setState('idle'); flashTile('kein Eingabefeld hier', 2500); }
  } else if (m.type === 'collapsed' && state !== 'idle') {
    setState('idle');
  } else if (m.type === 'tip-layout') {
    Object.assign(tile.style, { left: `${m.x}px`, top: `${m.y}px`, right: 'auto', bottom: 'auto' });
    if (tipFor) placeTip(tipFor);
  } else if (m.type === 'force-close') {
    closeAllow(); closeMark();
    if (state !== 'idle' && state !== 'targeting') forceClose();
  }
});

chrome.runtime.onMessage.addListener((m: ToGlass) => {
  if (m?.target === 'glass' && m.type === 'engine-progress') { engine = m.status; renderEngine(); }
  if (m?.target === 'glass' && m.type === 'staged-sent' && m.tabId === tabId && state === 'staged') stagedSent();
  return false;
});

// ---------- EDITING ----------
editor.addEventListener('beforeinput', (e) => {
  if (state === 'staged') startEditFromStaged();
  // Enter (with or without Shift) = new line, never "send"
  if (e.inputType === 'insertParagraph') { e.preventDefault(); document.execCommand('insertLineBreak'); }
});
editor.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); if (state === 'staged') startEditFromStaged(); document.execCommand('insertLineBreak'); }
});
editor.addEventListener('paste', (e) => {
  e.preventDefault();
  document.execCommand('insertText', false, e.clipboardData?.getData('text/plain') ?? '');
  scheduleFilter(0); // pasted text is complete: filter now, not only after the next space
});
editor.addEventListener('input', (e) => {
  const ie = e as InputEvent;
  ui.draft = readEditor();
  save();
  updateSendBtn();
  const t = ie.inputType ?? '';
  // a word is finished: space, punctuation, new line, paste; deleting re-filters once typing pauses
  if (t === 'insertText' && ie.data && (ie.data.length > 1 || WORD_END.test(ie.data))) scheduleFilter(); // longer data = paste / drop / autocorrect
  else if (t === 'insertLineBreak' || t === 'insertParagraph' || t.startsWith('insertFrom') || t === 'insertReplacementText') scheduleFilter();
  else if (t.startsWith('delete')) scheduleFilter(700);
  else if (t === 'insertText') clearTimeout(liveTimer); // mid-word: wait for the end of the word
});
editor.addEventListener('pointerdown', (e) => {
  if ((e.target as HTMLElement).closest('.x')) return;
  if (state === 'staged') startEditFromStaged();
});

// ---------- the button bottom right: take the filtered text over into the site's field ----------
sendBtn.addEventListener('click', async () => {
  if (state !== 'editing') return;
  const result = fresh() ? ui.last : await filterNow();
  if (!result || readEditor() !== result.original) return;
  await stageInField(result);
});

async function stageInField(result: ProcessResult) {
  const ok = await bg<boolean>({ target: 'background', type: 'stage', resultId: result.id }).catch(() => false);
  if (state !== 'editing' || ui.last?.id !== result.id) { if (ok) void unstage(); return; }
  if (!ok) {
    // some editors refuse inserted text: hand the filtered text over by clipboard (still only the filtered text)
    const copied = await navigator.clipboard.writeText(result.cleaned).then(() => true, () => false);
    setStatus(copied
      ? `${summary(result)} · Gefilterter Text kopiert: im Feld der Website mit Strg+V einfügen`
      : `${summary(result)} · Einfügen ins Feld nicht möglich: Scheibe erneut auf das Feld ziehen`, !copied);
    return;
  }
  lifted = true;
  setState('staged');
  setStatus(`${summary(result)} · ${HINT_STAGED}`);
  toParent({ gs: 1, type: 'stage', on: true });
}
function unstage() {
  return bg<boolean>({ target: 'background', type: 'unstage' }).catch(() => false);
}
/** First touch of the text while it waits in the site's field: take it out again, back to the big pane. */
function startEditFromStaged() {
  if (state !== 'staged') return;
  void unstage();
  lifted = false;
  toParent({ gs: 1, type: 'stage', on: false });
  setState('editing');
  setStatus(HINT_EDIT);
}
function stagedSent() {
  const result = ui.last;
  if (result) ui.history.push({ original: result.original, cleaned: result.cleaned, spans: result.spans, sentAt: Date.now() });
  ui.draft = ''; ui.last = null;
  editor.replaceChildren();
  renderedSig = '';
  save(true);
  panel.style.removeProperty('--dx'); panel.style.removeProperty('--dy');
  setState('idle');
  toParent({ gs: 1, type: 'collapse' });
  flashTile('gesendet ✓', 2500);
}

// ---------- panel: Esc, close, move ----------
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && (state === 'editing' || state === 'staged')) {
    e.preventDefault();
    collapse();
  }
});
closeBtn.addEventListener('click', collapse);

let moving: { x: number; y: number; dx: number; dy: number } | null = null;
// lifted above the site's field the iframe itself moves: report screen-coordinate steps to the parent
let stagedMove: { sx: number; sy: number } | null = null;
handle.addEventListener('pointerdown', (e) => {
  if ((e.target as HTMLElement).closest('button')) return;
  handle.setPointerCapture(e.pointerId);
  if (state === 'staged') { stagedMove = { sx: e.screenX, sy: e.screenY }; return; }
  const dx = parseFloat(panel.style.getPropertyValue('--dx')) || 0;
  const dy = parseFloat(panel.style.getPropertyValue('--dy')) || 0;
  moving = { x: e.clientX, y: e.clientY, dx, dy };
});
handle.addEventListener('pointermove', (e) => {
  if (stagedMove) {
    toParent({ gs: 1, type: 'staged-move', dx: e.screenX - stagedMove.sx, dy: e.screenY - stagedMove.sy });
    stagedMove = { sx: e.screenX, sy: e.screenY };
    return;
  }
  if (!moving) return;
  panel.style.setProperty('--dx', `${moving.dx + e.clientX - moving.x}px`);
  panel.style.setProperty('--dy', `${moving.dy + e.clientY - moving.y}px`);
  reportPanelRect();
});
handle.addEventListener('pointerup', () => { moving = null; stagedMove = null; });

// resize: grip bottom right. Big pane: its size (top left corner stays), remembered; lifted pane: the iframe.
const PANEL_SIZE_KEY = 'panelSize';
let sizing: { sx: number; sy: number; w: number; h: number; dx: number; dy: number } | null = null;
const grip = $('grip');
function applyPanelSize(w: number, h: number) {
  panel.style.width = `${Math.min(Math.max(360, w), window.innerWidth - 16)}px`;
  panel.style.height = `${Math.min(Math.max(220, h), window.innerHeight - 16)}px`;
}
grip.addEventListener('pointerdown', (e) => {
  e.preventDefault(); e.stopPropagation();
  grip.setPointerCapture(e.pointerId);
  const r = panel.getBoundingClientRect();
  sizing = { sx: e.screenX, sy: e.screenY, w: r.width, h: r.height,
    dx: parseFloat(panel.style.getPropertyValue('--dx')) || 0, dy: parseFloat(panel.style.getPropertyValue('--dy')) || 0 };
});
grip.addEventListener('pointermove', (e) => {
  if (!sizing) return;
  const ddx = e.screenX - sizing.sx, ddy = e.screenY - sizing.sy;
  if (state === 'staged') {
    toParent({ gs: 1, type: 'staged-resize', dw: ddx, dh: ddy });
    sizing.sx = e.screenX; sizing.sy = e.screenY;
    return;
  }
  applyPanelSize(sizing.w + ddx, sizing.h + ddy);
  const r = panel.getBoundingClientRect();
  // the panel is centred: shift it by half the growth so the top left corner stays put
  panel.style.setProperty('--dx', `${sizing.dx + (r.width - sizing.w) / 2}px`);
  panel.style.setProperty('--dy', `${sizing.dy + (r.height - sizing.h) / 2}px`);
  reportPanelRect();
});
grip.addEventListener('pointerup', () => {
  if (sizing && state === 'editing') {
    const r = panel.getBoundingClientRect();
    void chrome.storage.local.set({ [PANEL_SIZE_KEY]: { w: Math.round(r.width), h: Math.round(r.height) } });
  }
  sizing = null;
});
void chrome.storage.local.get(PANEL_SIZE_KEY).then((o) => {
  const v = o[PANEL_SIZE_KEY] as { w: number; h: number } | undefined;
  if (v && typeof v.w === 'number' && typeof v.h === 'number') applyPanelSize(v.w, v.h);
});
window.addEventListener('resize', () => { if (state === 'editing') reportPanelRect(); });
panel.addEventListener('animationend', () => { if (state === 'editing') reportPanelRect(); });

// ---------- the user's lists ----------
const getLists = () => bg<ListsResponse>({ target: 'background', type: 'lists-get' });
const listsOp = (scope: 'shared' | 'session', ops: SharedOp[]) => bg<{ ok: boolean; error?: string }>({ target: 'background', type: 'lists-op', scope, ops });
/** After a list change: filter again; a text waiting in the site's field is replaced by the new result. */
async function refilter() {
  const wasStaged = state === 'staged';
  if (wasStaged) startEditFromStaged();
  ui.last = null;
  const r = await filterNow();
  if (r && wasStaged) await stageInField(r);
}

// ---------- "i" and "?" bubbles ----------
const tip = $('tip'), tipBody = $('tipBody');
let tipFor: HTMLElement | null = null;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, cls?: string) {
  const n = document.createElement(tag);
  if (text != null) n.textContent = text;
  if (cls) n.className = cls;
  return n;
}
function fillTip(kind: 'info' | 'help' | 'lists') {
  tip.classList.toggle('wide', kind === 'lists');
  if (kind === 'lists') {
    tipBody.replaceChildren(el('h3', 'Eigene Listen'));
    void renderLists();
    return;
  }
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
  row('Kontakt', ABOUT.contact);
  const dienst = el('dd', 'wird geprüft …');
  dl.append(el('dt', 'Windows-Dienst'), dienst);
  bg<HelperInfo>({ target: 'background', type: 'helper-info' }).then((h) => {
    dienst.textContent = h?.connected
      ? (h.model ? `verbunden, Version ${h.version}, Modell aus dem Programmordner` : `verbunden, Version ${h.version}, aber ${h.problem ?? 'Modell fehlt'}`)
      : `nicht verbunden (${h?.problem ?? 'nicht installiert'}). Das Modell läuft dann im Browser.`;
  }).catch(() => { dienst.textContent = 'unbekannt'; });
  const ul = el('ul');
  ul.append(...ABOUT.standards.map((t) => el('li', t)));
  tipBody.replaceChildren(el('h3', `${APP_FULL_NAME} · ${ABOUT.vendor}`), dl, el('div', 'Ausgelegt nach', 'note'), ul);
}
/** "i" bubble: the user's lists; every entry can be allowed or deleted. */
async function renderLists() {
  const lists = await getLists().catch(() => null);
  tipBody.querySelector('.exc')?.remove();
  if (!lists) return;
  if (tipFor?.dataset.tip !== 'lists') return;
  const box = el('div', undefined, 'exc top');
  box.append(el('div', lists.helper ? 'Gemeinsam für alle Browser (Programmordner).' : 'Nur in diesem Browser (ohne Windows-Programm).', 'note'));
  const after = async (scope: 'shared' | 'session', ops: SharedOp[]) => {
    await listsOp(scope, ops).catch(() => null);
    void renderLists();
    if (state === 'editing' || state === 'staged') void refilter();
  };
  const row = (text: string, tag: string | null, btns: [string, string, () => void][]) => {
    const r = el('div', undefined, 'exc-row');
    const t = el('span', text);
    if (tag) t.append(' → ', el('span', `[${tag}]`, 'exc-tag'));
    const b = el('span', undefined, 'exc-btns');
    for (const [label, cls, fn] of btns) {
      const btn = el('button', label, cls);
      btn.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
      b.append(btn);
    }
    r.append(t, b);
    return r;
  };
  const section = (title: string, rows: HTMLElement[], empty: string) => {
    box.append(el('h4', `${title} (${rows.length})`));
    if (rows.length) box.append(...rows); else box.append(el('div', empty, 'muted'));
  };
  const lists2 = (d: SharedData, scope: 'shared' | 'session') => ({
    allowed: d.allowed.map((v) => row(v, null, [['×', 'exc-del', () => void after(scope, [{ op: 'remove-allowed', value: v }])]])),
    terms: d.terms.map((t) => row(t.value, t.label, [
      ['erlauben', 'exc-allow', () => void after(scope, [{ op: 'add-allowed', value: t.value }])],
      ['×', 'exc-del', () => void after(scope, [{ op: 'remove-term', value: t.value }])],
    ])),
    placeholders: d.placeholders.map((n) => row(`[${n}]`, null, [['×', 'exc-del', () => void after(scope, [{ op: 'remove-placeholder', name: n }])]])),
  });
  const a = lists2(lists.shared, 'shared'), s = lists2(lists.session, 'session');
  section('Immer erlaubt', a.allowed, 'Keine. Roter Kreis neben einem ersetzten Wort = freigeben.');
  section('Eigene Begriffe', a.terms, 'Keine. Wörter in der Scheibe markieren = eigener Platzhalter.');
  section('Eigene Platzhalter', a.placeholders, 'Keine.');
  const sessionRows = [...s.allowed, ...s.terms, ...s.placeholders];
  if (sessionRows.length) section('Nur bis zum Schließen des Browsers', sessionRows, '');
  tipBody.append(box);
  if (tipFor && !tip.hidden) placeTip(tipFor); // taller now: keep it inside the window
}
function placeTip(btn: HTMLElement) {
  const b = btn.getBoundingClientRect();
  const t = tip.getBoundingClientRect();
  // next to the small pane: left of it if there is room, else right of it; in the panel: left of the button
  const onTile = state === 'idle';
  const tr = tile.getBoundingClientRect();
  const toRight = onTile && tr.left - t.width - 10 < 8;
  tip.classList.toggle('right', toRight);
  const left = toRight ? tr.right + 10 : Math.max(8, (onTile ? tr.left : b.left) - t.width - 10);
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
  tile.removeAttribute('style');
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
    fillTip(btn.dataset.tip as 'info' | 'help' | 'lists');
    tip.hidden = false;
    tip.style.visibility = 'hidden'; // shown once placed
    if (state === 'idle') toParent({ gs: 1, type: 'tip', open: true }); // parent enlarges the iframe; we place after resize
    else placeTip(btn);
  });
});
window.addEventListener('resize', () => { if (tipFor && !tip.hidden) placeTip(tipFor); });
document.addEventListener('pointerdown', (e) => { if (tipFor && !tip.contains(e.target as Node)) closeTip(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && tipFor) { e.stopImmediatePropagation(); closeTip(); } }, true);

// ---------- red ✕ next to a replaced word: allow it for the LLM ----------
const allowPop = $('allowPop'), allowText = $('allowText');
let allowValue = '';
function closeAllow() { allowPop.hidden = true; allowValue = ''; }
function placePop(pop: HTMLElement, anchor: DOMRect) {
  pop.hidden = false;
  pop.style.visibility = 'hidden';
  const p = pop.getBoundingClientRect();
  const left = Math.min(Math.max(8, anchor.left - 60), window.innerWidth - p.width - 8);
  const below = anchor.bottom + 10;
  const top = below + p.height < window.innerHeight - 8 ? below : Math.max(8, anchor.top - p.height - 10);
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;
  pop.classList.toggle('above', top < anchor.top);
  pop.style.setProperty('--arrow-x', `${Math.round(anchor.left + anchor.width / 2 - left - 7)}px`);
  pop.style.visibility = 'visible';
}
editor.addEventListener('click', (e) => {
  const x = (e.target as HTMLElement).closest<HTMLElement>('.x');
  if (!x) return;
  e.preventDefault();
  e.stopPropagation();
  allowValue = x.closest<HTMLElement>('.chip')?.dataset.orig ?? '';
  if (!allowValue) return;
  closeMark();
  allowText.textContent = `„${allowValue}“ wird nicht mehr ersetzt und geht unverändert an die Website. „Nur dieses Mal“ gilt bis zum Schließen des Browsers.`;
  placePop(allowPop, x.getBoundingClientRect());
  ($('allowAlways') as HTMLButtonElement).focus();
});
async function allow(always: boolean) {
  const value = allowValue;
  closeAllow();
  if (!value) return;
  const r = await listsOp(always ? 'shared' : 'session', [{ op: 'add-allowed', value }]).catch(() => null);
  if (!r?.ok) setStatus(`Konnte nicht gespeichert werden: ${r?.error ?? 'keine Antwort'}`, true);
  await refilter();
}
$('allowAlways').addEventListener('click', () => void allow(true));
$('allowOnce').addEventListener('click', () => void allow(false));
$('allowCancel').addEventListener('click', closeAllow);
document.addEventListener('pointerdown', (e) => { if (!allowPop.hidden && !allowPop.contains(e.target as Node) && !(e.target as HTMLElement).closest('.x')) closeAllow(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !allowPop.hidden) { e.stopImmediatePropagation(); closeAllow(); } }, true);

// ---------- words the model missed: select them, give them a placeholder ----------
const markBtn = $<HTMLButtonElement>('markBtn'), markPop = $('markPop'), markText = $('markText');
const markChoices = $('markChoices'), markOwn = $<HTMLInputElement>('markOwn');
const BUILTIN_PLACEHOLDERS = ['PERSON', 'ORG', 'LOCATION', 'ADDRESS', 'EMAIL', 'PHONE', 'DATE', 'ACCOUNT', 'ID', 'NAME'];
let markValue = '';
let markChoice = 'PERSON';

function hideMarkBtn() { markBtn.hidden = true; }
function closeMark() { markPop.hidden = true; markValue = ''; }
/** The selected words, if the selection is plain text inside the editor (no chip, one line, not too long). */
function selectedWords(): { value: string; rect: DOMRect } | null {
  const sel = getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount || state !== 'editing') return null;
  const r = sel.getRangeAt(0);
  if (!editor.contains(r.commonAncestorContainer)) return null;
  const frag = r.cloneContents();
  if (frag.querySelector?.('.chip')) return null;
  const value = (frag.textContent ?? '').trim().replace(/\s+/g, ' ');
  if (!value || value.length > 120 || /\n/.test(frag.textContent ?? '')) return null;
  return { value, rect: r.getBoundingClientRect() };
}
document.addEventListener('selectionchange', () => {
  const w = selectedWords();
  if (!w || !markPop.hidden) { if (!w) hideMarkBtn(); return; }
  markBtn.hidden = false;
  const b = markBtn.getBoundingClientRect();
  markBtn.style.left = `${Math.min(Math.max(8, w.rect.right - b.width), window.innerWidth - b.width - 8)}px`;
  markBtn.style.top = `${w.rect.top - b.height - 6 > 8 ? w.rect.top - b.height - 6 : w.rect.bottom + 6}px`;
});
markBtn.addEventListener('pointerdown', (e) => e.preventDefault()); // keep the selection
markBtn.addEventListener('click', async () => {
  const w = selectedWords();
  if (!w) return;
  markValue = w.value;
  hideMarkBtn();
  closeAllow();
  markText.textContent = `„${markValue}“ wird überall durch den Platzhalter ersetzt, auch in späteren Texten.`;
  markOwn.value = '';
  const lists = await getLists().catch(() => null);
  const own = [...new Set([...(lists?.shared.placeholders ?? []), ...(lists?.session.placeholders ?? [])])].filter((p) => !BUILTIN_PLACEHOLDERS.includes(p));
  markChoices.replaceChildren(...[...BUILTIN_PLACEHOLDERS, ...own].map((name) => {
    const b = el('button', `[${name}]`);
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.dataset.name = name;
    if (own.includes(name)) b.classList.add('own');
    b.addEventListener('click', () => { markChoice = name; markOwn.value = ''; syncChoice(); });
    return b;
  }));
  markChoice = 'PERSON';
  syncChoice();
  placePop(markPop, w.rect);
  markOwn.focus();
});
function syncChoice() {
  const own = cleanPlaceholder(markOwn.value);
  markChoices.querySelectorAll<HTMLElement>('button').forEach((b) => b.setAttribute('aria-checked', String(!own && b.dataset.name === markChoice)));
}
markOwn.addEventListener('input', syncChoice);
markOwn.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void mark(true); } });
async function mark(always: boolean) {
  const value = markValue;
  const own = cleanPlaceholder(markOwn.value);
  const label = own || markChoice;
  closeMark();
  if (!value || !label) return;
  const ops: SharedOp[] = [{ op: 'add-term', value, label }];
  if (own && !BUILTIN_PLACEHOLDERS.includes(own)) ops.push({ op: 'add-placeholder', name: own });
  const r = await listsOp(always ? 'shared' : 'session', ops).catch(() => null);
  if (!r?.ok) setStatus(`Konnte nicht gespeichert werden: ${r?.error ?? 'keine Antwort'}`, true);
  editor.focus();
  await refilter();
}
$('markAlways').addEventListener('click', () => void mark(true));
$('markOnce').addEventListener('click', () => void mark(false));
$('markCancel').addEventListener('click', closeMark);
document.addEventListener('pointerdown', (e) => { if (!markPop.hidden && !markPop.contains(e.target as Node) && e.target !== markBtn) closeMark(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !markPop.hidden) { e.stopImmediatePropagation(); closeMark(); } }, true);

// ---------- names ----------
document.title = APP_FULL_NAME;
document.querySelectorAll('#tileName, .eng-name').forEach((n) => { n.textContent = APP_NAME; });
document.querySelectorAll('#tileSub, .eng-sub').forEach((n) => { n.textContent = APP_SUBTITLE; });
document.querySelectorAll('.tile-ver').forEach((v) => { v.textContent = APP_VERSION; });

// dev builds only: lets the E2E test stage a seeded result without running the model
if (__DEV__) (window as unknown as { __pgStage?: () => Promise<void> }).__pgStage = () => (ui.last && state === 'editing' ? stageInField(ui.last) : Promise.resolve());

// ---------- boot ----------
restore().finally(() => {
  setState('idle');
  toParent({ gs: 1, type: 'ready' });
});
