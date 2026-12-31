// Glass pane UI. Runs in an extension-origin iframe: the site cannot read what is typed here.
// States: IDLE -> TARGETING -> EDITING (typing, filtered after every finished word) -> STAGED (text waits in the
// site's field, pane lifted above it; the site sends) -> IDLE. Enter is a new line; the button bottom right takes over.

import type { GlassToParent, ParentToGlass, ToBackground, ToGlass, ProcessResponse, ListsResponse, HelperInfo } from '../shared/messages.ts';
import type { EngineStatus, HistoryEntry, ProcessResult, TaggedSpan } from '../shared/types.ts';
import { ENABLED_KEY, KEEP_WARM_HIDDEN_MS, KEEP_WARM_MS } from '../shared/config.ts';
import { cleanPlaceholder, type SharedData, type SharedOp } from '../shared/shared-data.ts';
import { ABOUT, APP_FULL_NAME, APP_NAME, APP_SUBTITLE, APP_VERSION, HELP } from '../shared/about.ts';

type State = 'idle' | 'targeting' | 'editing';

interface UiState { draft: string; last: ProcessResult | null; history: HistoryEntry[] }

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const tile = $('tile'), tileHint = $('tileHint');
const panel = $('panel'), handle = $('handle'), closeBtn = $('close');
const scroll = $('scroll'), historyEl = $('history');
const editor = $('review');
const statusEl = $('status'), sendBtn = $<HTMLButtonElement>('send');
const loader = $('loader'), loaderText = $('loaderText'), barFill = $('barFill');

const bg = <T>(m: ToBackground) => chrome.runtime.sendMessage(m) as Promise<T>;
/** 2.4.1: „Gefilterten Text kopieren“ waits this long before it is offered (see showStageFailed) */
const COPY_OFFER_DELAY_MS = 5000;
let copyOfferTimer = 0;
let copyRetrying = false;
let lastStageFailed: ProcessResult | null = null;
const toParent = (m: GlassToParent) => window.parent.postMessage(m, '*'); // carries no text

let state: State = 'idle';
let tabId: number | null = null;
let ui: UiState = { draft: '', last: null, history: [] };
let engine: EngineStatus = { state: 'idle', progress: 0 };
/** Große Änderung 1: the pane sits above the site's field (parent in 'staged' layout) until it closes */
let lifted = false;

// ---------- session persistence (chrome.storage.session: memory only, survives reload) ----------
// Firefox does not give an extension iframe inside a web page chrome.storage.session: there the background page does it.
const uiKey = () => `ui:${tabId}`;
async function storeUi(): Promise<void> {
  if (chrome.storage.session) await chrome.storage.session.set({ [uiKey()]: ui });
  else await bg<boolean>({ target: 'background', type: 'ui-set', ui });
}
async function loadUi(): Promise<UiState | undefined> {
  if (chrome.storage.session) return (await chrome.storage.session.get(uiKey()))[uiKey()] as UiState | undefined;
  return (await bg<UiState | null>({ target: 'background', type: 'ui-get' })) ?? undefined;
}
let saveTimer = 0;
function save(now = false) {
  if (tabId == null) return;
  clearTimeout(saveTimer);
  // saving is a convenience: a failure must never stop the pane from closing
  const run = () => { void storeUi().catch(() => {}); };
  if (now) run(); else saveTimer = window.setTimeout(run, 250);
}
async function restore() {
  tabId = await bg<number | null>({ target: 'background', type: 'tab-id' });
  if (tabId == null) return;
  const got = await loadUi();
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

/** The whole conversation of this tab stays in the pane (closing and opening again shows it); the oldest go after 200. */
const HISTORY_MAX = 200;
function pushHistory(r: ProcessResult) {
  ui.history.push({ original: r.original, cleaned: r.cleaned, spans: r.spans, sentAt: Date.now() });
  if (ui.history.length > HISTORY_MAX) ui.history.splice(0, ui.history.length - HISTORY_MAX);
}

function setStatus(text: string, error = false, kind: '' | 'busy' | 'ok' = '') {
  statusEl.textContent = text;
  statusEl.classList.toggle('error', error);
  statusEl.dataset.kind = error ? '' : kind;
}

const HINT_EDIT = 'Enter = neue Zeile · Wörter markieren = eigener Platzhalter · Esc = schließen';

let enginePoll = 0;
function renderEngine() {
  // messages can get lost (Firefox restarts its background page): ask again while the loader is up
  if ((engine.state === 'loading' || engine.state === 'idle') && state === 'editing') {
    if (!enginePoll) enginePoll = window.setInterval(() => {
      bg<EngineStatus>({ target: 'background', type: 'engine-status' }).then((s) => { if (s) { engine = s; renderEngine(); } }).catch(() => {});
    }, 1500);
  } else if (enginePoll) { clearInterval(enginePoll); enginePoll = 0; }
  const show = state === 'editing' && (engine.state === 'loading' || engine.state === 'error');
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
  if (s !== 'editing') hideCopyOffer();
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
  // `result` may cover only the start of `text` (typed on while it was filtered): the rest follows as plain text
  const tail = result && text.startsWith(result.original) ? text.slice(result.original.length) : '';
  if (result && !text.startsWith(result.original)) result = null;
  const nextSig = result ? sig(result) + JSON.stringify(tail) : JSON.stringify([text]);
  if (nextSig === renderedSig && readEditor() === text) return;
  // the keyboard focus may be in the site's field for a moment (while it is filled): keep the caret anyway
  const caret = caretOffset() ?? (state === 'editing' ? lastCaret : null);
  const top = editor.scrollTop;
  editor.replaceChildren(result ? renderDiff(result.original, result.spans, true) : document.createTextNode(text));
  if (result && tail) editor.append(tail);
  editor.normalize();
  // a trailing line break needs a <br> to be visible in contenteditable
  if (text.endsWith('\n')) editor.append(document.createElement('br'));
  renderedSig = nextSig;
  editor.scrollTop = top;
  if (caret != null) setCaret(caret);
  if (state === 'editing') renderPending();
}

// ---------- filtering while typing, straight into the site's field ----------
// Every finished word is checked COMMIT_DELAY after it was typed; the last HOLD_WORDS words wait, because they can
// still turn out to be one name with the next word ("Thomas" + "Becker"). A pause of COMMIT_DELAY commits all.
// Only the cleaned text of the finished part ever goes into the site's field (the service worker cuts it).
const WORD_END = /[\s.,;:!?)\]}"'»“”‘’…/\\-]$/u;
const COMMIT_DELAY = 2000;
const HOLD_WORDS = 3;
let partialTimer = 0;
let idleTimer = 0;
let liveSeq = 0;
let inFlight = 0;
/** original text that is in the site's field (as its cleaned form) */
let committedText = '';
let stageFailed = false;

function fresh(): boolean { return !!ui.last && ui.last.original === readEditor(); }
function summary(r: ProcessResult) {
  const n = r.spans.filter((s) => !s.allowed).length;
  return `${n === 0 ? 'Nichts zu ersetzen' : `${n} ${n === 1 ? 'Ersetzung' : 'Ersetzungen'}`} · ${r.ms} ms`;
}

/** Start of the part that has to wait: the last `n` words (an unfinished last word counts as one). */
function holdBack(text: string, n: number): number {
  const starts = [...text.matchAll(/\S+/gu)].map((m) => m.index ?? 0);
  if (starts.length <= n) return 0;
  return starts[starts.length - n];
}
function pendingWords(text = readEditor()): number {
  const rest = text.startsWith(committedText) ? text.slice(committedText.length) : text;
  return (rest.match(/\S+/gu) ?? []).length;
}

/** Shows which part is not in the site's field yet (variant C: blue, dotted underline). */
const pendingHL = typeof Highlight === 'function' && 'highlights' in CSS ? new Highlight() : null;
if (pendingHL) CSS.highlights.set('pg-pending', pendingHL);
function domPoint(offset: number): { node: Node; offset: number } {
  let left = offset;
  const kids = [...editor.childNodes];
  for (let i = 0; i < kids.length; i++) {
    const n = kids[i];
    const len = n.nodeType === Node.TEXT_NODE ? (n.nodeValue ?? '').length
      : n instanceof HTMLElement && n.classList.contains('chip') ? (n.dataset.orig ?? '').length
      : n instanceof HTMLElement && n.tagName === 'BR' ? 1 : (n.textContent ?? '').length;
    if (left < len || (left === len && n.nodeType === Node.TEXT_NODE)) {
      if (n.nodeType === Node.TEXT_NODE) return { node: n, offset: left };
      return { node: editor, offset: left === 0 ? i : i + 1 };
    }
    left -= len;
  }
  return { node: editor, offset: kids.length };
}
function renderPending() {
  const text = readEditor();
  if (committedText && !text.startsWith(committedText)) {
    // edited inside the part that is already in the field: that part has to be checked again
    let i = 0;
    while (i < text.length && text[i] === committedText[i]) i++;
    const ws = text.slice(0, i).search(/\s\S*$/u);
    committedText = ws > 0 ? text.slice(0, ws + 1) : '';
  }
  if (pendingHL) {
    pendingHL.clear();
    if (text.length > committedText.length) {
      const a = domPoint(committedText.length);
      const r = document.createRange();
      r.setStart(a.node, a.offset);
      r.setEnd(editor, editor.childNodes.length);
      pendingHL.add(r);
    }
  }
  renderStatus();
}
function renderStatus() {
  if (stageFailed) return;
  const text = readEditor();
  const n = text.trim() ? pendingWords(text) : 0;
  const r = ui.last;
  const tail = r && r.original === text ? ` · ${summary(r)}` : '';
  if (!text.trim()) setStatus(HINT_EDIT);
  else if (n > 0) setStatus(`${n} ${n === 1 ? 'Wort' : 'Wörter'} in Arbeit …`, false, 'busy');
  else setStatus(`Gefilterter Text steht bereits im Chatfeld · dort senden${tail}`, false, 'ok');
}

function scheduleCommit(wordDone: boolean, now = false) {
  clearTimeout(idleTimer); idleTimer = 0;
  if (now) { clearTimeout(partialTimer); partialTimer = 0; void commit(true); return; }
  idleTimer = window.setTimeout(() => { idleTimer = 0; void commit(true); }, COMMIT_DELAY);
  if (wordDone && !partialTimer) partialTimer = window.setTimeout(() => { partialTimer = 0; void commit(false); }, COMMIT_DELAY);
}

/** Filters the editor's text. A result is used while the text only grew at the end since. */
async function filterText(text: string): Promise<ProcessResult | null> {
  if (ui.last && ui.last.original === text) return ui.last;
  const seq = ++liveSeq;
  inFlight++;
  if (engine.state !== 'ready') setStatus('Warte auf das Modell…');
  try {
    const run = () => bg<ProcessResponse>({ target: 'background', type: 'process', text });
    // Firefox can end its background page in the middle of a request; the second try starts it again
    const res = (await run().catch(() => null)) ?? (await run());
    if (seq !== liveSeq) return null; // a newer run follows
    if (!res?.ok) { setStatus(`Text konnte nicht gefiltert werden: ${res?.error ?? 'keine Antwort'}`, true); return null; }
    if (engine.state !== 'ready') { engine = { state: 'ready', progress: 1 }; renderEngine(); }
    const now = readEditor();
    if (!now.startsWith(text)) return null; // changed in the middle meanwhile: a newer run follows
    ui.last = res.result;
    save();
    if (state === 'editing') renderEditor(res.result, now);
    return res.result;
  } finally {
    inFlight--;
  }
}

// One commit at a time. Two overlapping runs (the pause timer and the word timer fire together, e.g. after a final
// "." or space; or the model takes longer than the pause) used to cancel each other's filter result and fill the
// site's field twice at once: the last words then stayed blue for good. Requests made while a run is busy are
// merged into one follow-up run; "everything" wins over "finished part".
let commitBusy = false;
let commitWanted: boolean | null = null;
let commitWaiters: ((ok: boolean) => void)[] = [];
/** Puts the finished part (all = everything) into the site's field. Resolves when it is there (or failed). */
function commit(all: boolean): Promise<boolean> {
  return new Promise((resolve) => {
    commitWanted = commitWanted === true || all;
    commitWaiters.push(resolve);
    void pumpCommits();
  });
}
async function pumpCommits() {
  if (commitBusy) return;
  commitBusy = true;
  let lastOk = false, lastAll = false;
  try {
    while (commitWanted !== null) {
      const all = commitWanted;
      lastAll = all;
      const waiters = commitWaiters;
      commitWanted = null; commitWaiters = [];
      lastOk = await commitOnce(all).catch(() => false);
      for (const w of waiters) w(lastOk);
    }
  } finally {
    commitBusy = false;
  }
  // words still waiting and no timer left that would bring them in: try again after a pause
  if (lastOk && !lastAll && state === 'editing' && !idleTimer && !stageFailed && readEditor().trim() && pendingWords() > 0) {
    idleTimer = window.setTimeout(() => { idleTimer = 0; void commit(true); }, COMMIT_DELAY);
  }
}

async function commitOnce(all: boolean): Promise<boolean> {
  if (state !== 'editing') return false;
  const text = readEditor();
  if (!text.trim()) {
    ui.last = null;
    if (committedText) { committedText = ''; await bg<boolean>({ target: 'background', type: 'unstage' }).catch(() => false); }
    renderPending();
    return true;
  }
  const r = await filterText(text);
  if (!r || state !== 'editing') return false;
  let upTo = all ? r.original.length : holdBack(r.original, HOLD_WORDS);
  // never cut a replacement in half (the service worker checks this again)
  for (const s of r.spans) if (s.start < upTo && s.end > upTo) upTo = s.start;
  if (!all && upTo <= committedText.length && r.original.startsWith(committedText) && !changedBefore(r, upTo)) { renderPending(); return true; }
  const ok = await bg<boolean>({ target: 'background', type: 'stage', resultId: r.id, upTo }).catch(() => false);
  if (state !== 'editing') return ok;
  refocus();
  if (!ok) { showStageFailed(r); return false; }
  stageFailed = false;
  hideCopyOffer();
  committedText = readEditor().startsWith(r.original.slice(0, upTo)) ? r.original.slice(0, upTo) : '';
  committedSig = sig(r);
  renderPending();
  return true;
}
/** the replacements in the committed part differ from what is in the field (e.g. a name was allowed) */
let committedSig = '';
function changedBefore(r: ProcessResult, _upTo: number): boolean { return committedSig !== '' && committedSig !== sig(r) && r.spans.some((s) => s.start < committedText.length); }

/** Keeps typing in the pane after the site's field was filled. The parent focuses the iframe only when it does not
 *  have the keyboard already: focusing it again from outside took the focus off the text box and dropped keys. */
function refocus() {
  toParent({ gs: 1, type: 'refocus' });
  focusEditor();
}
function focusEditor() {
  if (document.activeElement === editor) return;
  const at = caretOffset() ?? lastCaret;
  editor.focus();
  if (at != null) setCaret(at);
}
// the iframe got the focus back (parent, or a click on the pane's frame): the text box takes it, with its caret
window.addEventListener('focus', () => { if (state === 'editing' && !tipFor) focusEditor(); });
let lastCaret: number | null = null;
document.addEventListener('selectionchange', () => { const c = caretOffset(); if (c != null) lastCaret = c; });

/** Some editors refuse inserted text: offer the filtered text by clipboard (still only the filtered text).
 *  2.4.1: the offer appears only after COPY_OFFER_DELAY_MS, so a field that is just slow (it takes the next try)
 *  does not flash the button and the warning while typing. */
function hideCopyOffer() { clearTimeout(copyOfferTimer); copyOfferTimer = 0; sendBtn.hidden = true; }
function showStageFailed(r: ProcessResult) {
  stageFailed = true;
  sendBtn.disabled = false;
  sendBtn.textContent = 'Gefilterten Text kopieren';
  sendBtn.onclick = async () => {
    const copied = await navigator.clipboard.writeText(r.cleaned).then(() => true, () => false);
    setStatus(copied ? `${summary(r)} · Gefilterter Text kopiert: im Feld der Website mit Strg+V einfügen`
      : `${summary(r)} · Einfügen ins Feld nicht möglich: Scheibe erneut auf das Feld ziehen`, !copied);
  };
  lastStageFailed = r;
  if (copyRetrying || !sendBtn.hidden || copyOfferTimer) return; // already offered, on its way, or being retried
  copyOfferTimer = window.setTimeout(async () => {
    copyOfferTimer = 0;
    if (!stageFailed || state !== 'editing') return;
    // 2.4.1 fix: slow editors (ChatGPT with a long paste over earlier text) take the text after we stopped waiting.
    // Try once more with everything (like Enter in the pane): if the field holds the text now, nothing is offered.
    copyRetrying = true;
    const ok = await commit(true).catch(() => false);
    copyRetrying = false;
    if (ok || !stageFailed || state !== 'editing' || !lastStageFailed) return;
    sendBtn.hidden = false;
    setStatus(`${summary(lastStageFailed)} · Das Feld der Website nimmt den Text nicht an: kopieren und mit Strg+V einfügen`, true);
  }, COPY_OFFER_DELAY_MS);
}

function openPanel() {
  renderHistory();
  renderedSig = '';
  committedText = ''; committedSig = ''; stageFailed = false;
  hideCopyOffer();
  renderEditor(ui.last && ui.last.original === ui.draft ? ui.last : null, ui.draft);
  // the pane sits above the site's field from the start, so the filtered text can be seen arriving there
  lifted = true;
  setState('editing');
  toParent({ gs: 1, type: 'stage', on: true });
  editor.focus();
  setCaret(ui.draft.length);
  renderPending();
  if (ui.draft.trim()) scheduleCommit(true, true);
  historyEl.scrollTop = historyEl.scrollHeight;
  bg<EngineStatus>({ target: 'background', type: 'engine-status' }).then((s) => { if (s) { engine = s; renderEngine(); } }).catch(() => {});
}

/** ✕ / Esc: everything typed goes into the field first; the text stays there (the user sends it on the site). */
async function collapse() {
  if (state !== 'editing') return;
  clearTimeout(idleTimer); idleTimer = 0; clearTimeout(partialTimer); partialTimer = 0;
  const text = readEditor();
  if (text.trim() && !(await commit(true))) return; // could not be placed: stay open, the status says why
  if (text.trim()) {
    const result = ui.last;
    if (result) pushHistory(result);
    ui.draft = ''; ui.last = null;
    editor.replaceChildren();
    renderedSig = '';
    committedText = '';
    closePanel();
    flashTile('Text steht im Feld ✓', 2500);
    return;
  }
  closePanel();
}
/** Extension switched off: close without sending and take the text out of the field again. */
function forceClose() {
  if (committedText) void bg<boolean>({ target: 'background', type: 'unstage' }).catch(() => false);
  committedText = '';
  closePanel();
}
function closePanel() {
  clearTimeout(idleTimer); idleTimer = 0; clearTimeout(partialTimer); partialTimer = 0;
  save(true);
  closeAllow(); closeMark();
  panel.style.removeProperty('--dx'); panel.style.removeProperty('--dy');
  pendingHL?.clear();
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
  } else if (m.type === 'keys' && state === 'editing' && typeof m.text === 'string' && m.text.length <= 2) {
    // typed while the site's field had the focus for a moment: belongs here
    const at = caretOffset() ?? lastCaret;
    editor.focus();
    if (at != null) setCaret(at);
    document.execCommand(m.text === '\n' ? 'insertLineBreak' : 'insertText', false, m.text);
  }
});

chrome.runtime.onMessage.addListener((m: ToGlass) => {
  if (m?.target === 'glass' && m.type === 'engine-progress') { engine = m.status; renderEngine(); }
  if (m?.target === 'glass' && m.type === 'staged-sent' && m.tabId === tabId && state === 'editing' && committedText) stagedSent();
  return false;
});

// ---------- EDITING ----------
editor.addEventListener('beforeinput', (e) => {
  // Enter (with or without Shift) = new line, never "send"
  if (e.inputType === 'insertParagraph') { e.preventDefault(); document.execCommand('insertLineBreak'); }
});
editor.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); document.execCommand('insertLineBreak'); }
});
editor.addEventListener('paste', (e) => {
  e.preventDefault();
  pasting = true;
  document.execCommand('insertText', false, e.clipboardData?.getData('text/plain') ?? '');
  pasting = false;
  scheduleCommit(true, true); // pasted text is complete: filter and place it now
});
let pasting = false;
editor.addEventListener('input', (e) => {
  const ie = e as InputEvent;
  ui.draft = readEditor();
  save();
  renderPending();
  if (pasting) return;
  const t = ie.inputType ?? '';
  // a word is finished: space, punctuation, new line, drop; every change commits everything after a pause
  const wordDone = (t === 'insertText' && !!ie.data && (ie.data.length > 1 || WORD_END.test(ie.data)))
    || t === 'insertLineBreak' || t === 'insertParagraph' || t.startsWith('insertFrom') || t === 'insertReplacementText';
  scheduleCommit(wordDone);
});

/** The site sent what is in its field. Whatever was not in the field yet stays in the pane. */
function stagedSent() {
  const result = ui.last;
  const text = readEditor();
  const rest = text.startsWith(committedText) ? text.slice(committedText.length).replace(/^\s+/u, '') : '';
  if (result) pushHistory(result);
  committedText = ''; committedSig = '';
  ui.draft = rest; ui.last = null;
  renderedSig = '';
  renderEditor(null, rest);
  save(true);
  if (rest.trim()) { renderHistory(); renderPending(); scheduleCommit(true); flashTile('gesendet ✓', 2500); return; }
  clearTimeout(idleTimer); idleTimer = 0; clearTimeout(partialTimer); partialTimer = 0;
  pendingHL?.clear();
  panel.style.removeProperty('--dx'); panel.style.removeProperty('--dy');
  setState('idle');
  toParent({ gs: 1, type: 'collapse' });
  flashTile('gesendet ✓', 2500);
}

// ---------- panel: Esc, close, move ----------
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state === 'editing') {
    e.preventDefault();
    void collapse();
  }
});
closeBtn.addEventListener('click', () => void collapse());

let moving: { x: number; y: number; dx: number; dy: number } | null = null;
// lifted above the site's field the iframe itself moves: report screen-coordinate steps to the parent
let stagedMove: { sx: number; sy: number } | null = null;
handle.addEventListener('pointerdown', (e) => {
  if ((e.target as HTMLElement).closest('button')) return;
  handle.setPointerCapture(e.pointerId);
  if (lifted) { stagedMove = { sx: e.screenX, sy: e.screenY }; return; }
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
  if (lifted) {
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
  if (sizing && state === 'editing' && !lifted) {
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
  const all = readEditor().trim() !== '' && pendingWords() === 0;
  ui.last = null;
  committedSig = '';
  committedText = ''; // the field gets the new result as a whole
  await commit(all);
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
  tip.classList.toggle('info', kind === 'info');
  if (kind === 'lists') {
    tipBody.replaceChildren(swatches(), el('h3', 'Eigene Listen'));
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
  tipBody.replaceChildren(el('h3', `${APP_FULL_NAME} · ${ABOUT.vendor}`), dl, thirdParty(), el('div', 'Ausgelegt nach', 'note'), ul);
}
function link(text: string, href: string) {
  const a = el('a', text);
  a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer';
  return a;
}
/** Model and engine come from other companies: said plainly, with their web addresses. */
function thirdParty() {
  const m = ABOUT.model;
  const box = el('div', undefined, 'third');
  box.append(el('div', 'Modell und Engine', 'third-title'));
  const who = el('p');
  who.append('Das Modell ist von ', el('b', m.company), ' · ', link(m.url.replace('https://', ''), m.url));
  const dl = el('dl');
  const model = el('dd');
  model.append(link(m.name, m.page), el('span', m.detail, 'third-sub'));
  const engine = el('dd');
  ABOUT.engine.forEach((e, i) => {
    if (i) engine.append(el('br'));
    engine.append(`${e.name} von ${e.company} · `, link(e.url.replace('https://', ''), e.url));
  });
  engine.append(el('span', ABOUT.engineNote, 'third-sub'));
  dl.append(el('dt', 'Modell'), model, el('dt', 'Engine'), engine);
  box.append(who, dl);
  return box;
}
// ---------- glass colour: 5 light, see-through tints; chosen at the top of the lists bubble, kept for all tabs ----------
const TINT_KEY = 'glassTint';
const DARK_KEY = 'glassDark';
const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
let darkChoice: boolean | null = null;
const TINTS = [
  { id: 'aqua', name: 'Aqua' },
  { id: 'lavendel', name: 'Lavendel' },
  { id: 'rose', name: 'Rosé' },
  { id: 'sand', name: 'Sand' },
  { id: 'rauch', name: 'Rauchgrau' },
] as const;
let tint: string = 'aqua';
function applyTint(t: unknown) {
  tint = TINTS.some((x) => x.id === t) ? (t as string) : 'aqua';
  document.documentElement.dataset.tint = tint;
  tipBody.querySelectorAll<HTMLElement>('.swatch').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.tint === tint)));
}
function swatches() {
  const row = el('div', undefined, 'swatches');
  row.setAttribute('role', 'radiogroup');
  row.setAttribute('aria-label', 'Farbe der Scheibe');
  for (const t of TINTS) {
    const b = el('button', undefined, 'swatch');
    b.type = 'button';
    b.dataset.tint = t.id;
    b.title = t.name;
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-label', t.name);
    b.setAttribute('aria-checked', String(t.id === tint));
    b.addEventListener('click', (e) => { e.stopPropagation(); applyTint(t.id); void chrome.storage.local.set({ [TINT_KEY]: t.id }); });
    row.append(b);
  }
  row.append(darkSwitch());
  return row;
}
void chrome.storage.local.get([TINT_KEY, DARK_KEY]).then((o) => { applyTint(o[TINT_KEY]); applyDark(o[DARK_KEY]); });
chrome.storage.onChanged.addListener((ch, area) => {
  if (area !== 'local') return;
  if (ch[TINT_KEY]) applyTint(ch[TINT_KEY].newValue);
  if (ch[DARK_KEY]) applyDark(ch[DARK_KEY].newValue);
});

// ---------- 2.4.1: dark glass, switched next to the colour circles; kept for all tabs ----------
// Not chosen yet: follows the system setting. The light glass stays exactly as in 2.4.0.
function isDark() { return darkChoice ?? systemDark.matches; }
function applyDark(v: unknown) {
  darkChoice = typeof v === 'boolean' ? v : null;
  const on = isDark();
  if (on) document.documentElement.dataset.dark = '1'; else delete document.documentElement.dataset.dark;
  tipBody.querySelectorAll<HTMLElement>('.dark-switch').forEach((b) => b.setAttribute('aria-checked', String(on)));
}
systemDark.addEventListener('change', () => { if (darkChoice === null) applyDark(null); });
function darkSwitch() {
  const b = el('button', undefined, 'dark-switch');
  b.type = 'button';
  b.setAttribute('role', 'switch');
  b.setAttribute('aria-checked', String(isDark()));
  b.setAttribute('aria-label', 'Dunkle Scheibe');
  b.title = 'Dunkle Scheibe ein/aus';
  b.innerHTML = '<svg class="moon" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg><span class="knob-track" aria-hidden="true"><span class="knob"></span></span>';
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    const on = !isDark();
    applyDark(on);
    void chrome.storage.local.set({ [DARK_KEY]: on });
  });
  return b;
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
    if (state === 'editing') void refilter();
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
if (__DEV__) (window as unknown as { __pgCommit?: () => Promise<boolean> }).__pgCommit = () => commit(true);

// ---------- Firefox: keep the engine loaded while a chat tab is in use (DECISIONS E30) ----------
// Firefox ends an idle background page after 30 s and the model with it, so every use had to load it again.
// A message resets that timer. Stops 10 minutes after the tab was last visible. Chrome has the offscreen document.
if (location.protocol === 'moz-extension:') {
  let lastVisible = Date.now();
  const keepWarm = () => {
    if (document.visibilityState === 'visible') lastVisible = Date.now();
    if (Date.now() - lastVisible < KEEP_WARM_HIDDEN_MS) bg<boolean>({ target: 'background', type: 'keep-warm' }).catch(() => {});
  };
  document.addEventListener('visibilitychange', keepWarm);
  window.setInterval(keepWarm, KEEP_WARM_MS);
  keepWarm();
}

// ---------- boot ----------
restore().finally(() => {
  setState('idle');
  toParent({ gs: 1, type: 'ready' });
});
