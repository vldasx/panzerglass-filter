// Glass pane UI. Runs in an extension-origin iframe: the site cannot read what is typed here.
// States (spec §2): IDLE -> TARGETING -> EDITING -> REVIEW -> SENDING -> IDLE.

import type { GlassToParent, ParentToGlass, ToBackground, ToGlass, ProcessResponse, DeliverResponse } from '../shared/messages.ts';
import type { EngineStatus, HistoryEntry, ProcessResult, TaggedSpan } from '../shared/types.ts';
import { STAGE_IN_FIELD, EXCEPTIONS_KEY, ENABLED_KEY } from '../shared/config.ts';
import { normalizeValue } from '../shared/tagger.ts';
import { ABOUT, APP_FULL_NAME, APP_NAME, APP_SUBTITLE, APP_VERSION, HELP } from '../shared/about.ts';

// 'staged' = Große Änderung 1: cleaned text already waits in the site's field, pane lifted above it
type State = 'idle' | 'targeting' | 'editing' | 'review' | 'staged' | 'sending';

/** allowOnce: values the user allowed for the current message only ("Nur dieses Mal"); cleared after sending */
interface UiState { draft: string; last: ProcessResult | null; history: HistoryEntry[]; allowOnce?: string[] }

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
// Each replacement is one non-editable "chip" that remembers its original value, so the processed view can be edited
// directly (the user sees what was replaced) and the original text can be rebuilt for the next filtering run.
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
  if (s === 'idle' || s === 'targeting') lifted = false;
  document.body.className = s;
  document.body.classList.toggle('lifted', lifted);
  const shown = s === 'review' || s === 'staged';
  // with the text staged in the site's field the site sends it; no own Senden button (Große Änderung 1)
  sendBtn.hidden = STAGE_IN_FIELD || !shown;
  input.hidden = shown;
  review.hidden = !shown;
  review.contentEditable = STAGE_IN_FIELD && shown ? 'true' : 'false';
  if (s === 'editing' || shown) setStatus(hintFor(s));
  renderEngine();
  if ((s === 'editing' || s === 'review') && !lifted) requestAnimationFrame(reportPanelRect);
}

function reportPanelRect() {
  const r = panel.getBoundingClientRect();
  toParent({ gs: 1, type: 'panel-rect', x: r.left, y: r.top, w: r.width, h: r.height });
}

function openPanel() {
  renderHistory();
  input.value = ui.draft;
  if (ui.last && ui.last.original === ui.draft) {
    review.replaceChildren(renderDiff(ui.last.original, ui.last.spans, STAGE_IN_FIELD));
    setState('review');
    review.focus();
    if (STAGE_IN_FIELD) setStatus(`Enter = in das Feld der Website übernehmen · ${hintEditProcessed}`);
  } else {
    setState('editing');
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }
  historyEl.scrollTop = historyEl.scrollHeight;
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
  if (e.button !== 0 || (e.target as HTMLElement).closest('.mark, .tile-off')) return;
  closeTip();
  // Pointer capture at once (no round trip to the parent), so a fast flick that leaves the small pane at once
  // still reaches us. Moves are reported in screen coordinates: they do not shift while the iframe itself moves
  // (iframe coordinates did, which made the pane shake). The parent's shield is a second, equivalent source.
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
// if the pointer leaves the tile the parent's shield takes over; it reports the drop via 'drop-result'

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
  } else if (m.type === 'collapsed' && state !== 'idle' && state !== 'sending') {
    setState('idle');
  } else if (m.type === 'tip-layout') {
    // the iframe now covers the viewport: draw the tile exactly where it sits on the page
    Object.assign(tile.style, { left: `${m.x}px`, top: `${m.y}px`, right: 'auto', bottom: 'auto' });
    if (tipFor) placeTip(tipFor);
  } else if (m.type === 'force-close') {
    closeAllow();
    if (state !== 'idle' && state !== 'targeting') collapse();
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
    void processText(input.value, () => input.value, 'editing');
  }
});

/** Filters `text`; `current` re-reads the source afterwards, so a result for text changed meanwhile is dropped. */
async function processText(text: string, current: () => string, from: State) {
  if (!text.trim() || busy) return;
  busy = true;
  setStatus(engine.state === 'ready' ? 'Wird gefiltert…' : 'Warte auf das Modell…');
  try {
    const res = await bg<ProcessResponse>({ target: 'background', type: 'process', text, allowOnce: ui.allowOnce ?? [] });
    if (current() !== text || state !== from) return; // changed meanwhile -> ignore stale result
    if (!res?.ok) { setStatus(`Text konnte nicht gefiltert werden: ${res?.error ?? 'keine Antwort'}`, true); return; }
    ui.last = res.result;
    ui.draft = text;
    input.value = text;
    save(true);
    review.replaceChildren(renderDiff(res.result.original, res.result.spans, STAGE_IN_FIELD));
    setState('review');
    const n = res.result.spans.filter((s) => !s.allowed).length;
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
  lifted = true;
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
  ui.draft = ''; ui.last = null; ui.allowOnce = [];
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
// ---------- Große Änderung 1: edit directly in the processed text ----------
/** Rebuilds the original text from the processed view: chips give back their original value. */
function readReview(): string {
  let out = '';
  const walk = (n: Node) => {
    if (n.nodeType === Node.TEXT_NODE) { out += n.nodeValue ?? ''; return; }
    if (!(n instanceof HTMLElement)) return;
    if (n.classList.contains('chip')) { out += n.dataset.orig ?? ''; return; }
    if (n.tagName === 'BR') { out += '\n'; return; }
    const block = n !== review && (n.tagName === 'DIV' || n.tagName === 'P');
    if (block && out && !out.endsWith('\n')) out += '\n';
    n.childNodes.forEach(walk);
  };
  walk(review);
  return out.replace(/\n$/, '');
}
const hintEditProcessed = 'Bearbeiten im gefilterten Text · Enter = neu filtern · Umschalt+Enter = neue Zeile · Esc = schließen';
/** First touch of the processed text: the staged copy leaves the site's field (the pane stays where it is). */
function startEditProcessed() {
  if (state !== 'staged') return;
  void unstage();
  // back to the big pane (top to bottom), like while typing
  lifted = false;
  toParent({ gs: 1, type: 'stage', on: false });
  setState('review');
  setStatus(hintEditProcessed);
}
if (STAGE_IN_FIELD) {
  review.addEventListener('pointerdown', (e) => {
    if ((e.target as HTMLElement).closest('.x')) return;
    startEditProcessed();
  });
  review.addEventListener('beforeinput', () => startEditProcessed());
  review.addEventListener('input', () => {
    ui.draft = readReview();
    if (ui.last && ui.last.original !== ui.draft) ui.last = null;
    save();
  });
  review.addEventListener('paste', (e) => {
    e.preventDefault();
    document.execCommand('insertText', false, e.clipboardData?.getData('text/plain') ?? '');
  });
  review.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    if (e.shiftKey) { startEditProcessed(); document.execCommand('insertLineBreak'); return; }
    if (state === 'staged') return; // nothing changed, the text already waits in the field
    const text = readReview();
    // unchanged since the last filtering: just put it into the field again
    if (ui.last && ui.last.original === text) { void stageInField(ui.last.id, `${ui.last.spans.filter((s) => !s.allowed).length} Ersetzungen`); return; }
    void processText(text, readReview, 'review');
  });
} else review.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' || e.key === 'Tab' || e.metaKey || e.ctrlKey && e.key !== 'v' || e.altKey) return;
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); return; } // Enter in review: nothing to do
  const editing = e.key.length === 1 || e.key === 'Backspace' || e.key === 'Delete' || e.key === 'Enter' || (e.ctrlKey && e.key === 'v');
  if (editing) backToEditing(); // focus moves now, so the key lands in the textarea
});
if (!STAGE_IN_FIELD) review.addEventListener('click', backToEditing);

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
  void renderExceptions();
}
/** "i" bubble: the user's exceptions, each deletable (they are the only user data kept on disk). */
async function renderExceptions() {
  const list = await readExceptions();
  const box = el('div', undefined, 'exc');
  box.append(el('div', `Ausnahmen (${list.length})`, 'note'));
  if (!list.length) box.append(el('div', 'Keine. Roter Kreis neben einem ersetzten Wort = freigeben.', 'muted'));
  for (const v of list) {
    const row = el('div', undefined, 'exc-row');
    const del = el('button', '×', 'exc-del');
    del.setAttribute('aria-label', `Ausnahme „${v}“ löschen`);
    del.addEventListener('click', async (e) => {
      e.stopPropagation();
      await chrome.storage.local.set({ [EXCEPTIONS_KEY]: (await readExceptions()).filter((x) => x !== v) });
      tipBody.querySelector('.exc')?.remove();
      void renderExceptions();
    });
    row.append(el('span', v), del);
    box.append(row);
  }
  tipBody.append(box);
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

// ---------- exceptions: red ✕ next to a replaced word ----------
const allowPop = $('allowPop'), allowText = $('allowText');
let allowValue = '';
function closeAllow() { allowPop.hidden = true; allowValue = ''; }
async function readExceptions(): Promise<string[]> {
  return ((await chrome.storage.local.get(EXCEPTIONS_KEY))[EXCEPTIONS_KEY] as string[] | undefined) ?? [];
}
review.addEventListener('click', (e) => {
  const x = (e.target as HTMLElement).closest<HTMLElement>('.x');
  if (!x) return;
  e.preventDefault();
  e.stopPropagation();
  allowValue = x.closest<HTMLElement>('.chip')?.dataset.orig ?? '';
  if (!allowValue) return;
  allowText.textContent = `„${allowValue}“ wird nicht mehr ersetzt und geht unverändert an die Website.`;
  allowPop.hidden = false;
  allowPop.style.visibility = 'hidden';
  const b = x.getBoundingClientRect(), p = allowPop.getBoundingClientRect();
  const left = Math.min(Math.max(8, b.left - 60), window.innerWidth - p.width - 8);
  const below = b.bottom + 10;
  const top = below + p.height < window.innerHeight - 8 ? below : Math.max(8, b.top - p.height - 10);
  allowPop.style.left = `${left}px`;
  allowPop.style.top = `${top}px`;
  allowPop.classList.toggle('above', top < b.top);
  allowPop.style.setProperty('--arrow-x', `${Math.round(b.left + b.width / 2 - left - 7)}px`);
  allowPop.style.visibility = 'visible';
  ($('allowAlways') as HTMLButtonElement).focus();
});
async function allow(always: boolean) {
  const value = allowValue;
  closeAllow();
  if (!value) return;
  if (always) {
    const list = await readExceptions();
    const key = normalizeValue(value);
    if (!list.includes(key)) await chrome.storage.local.set({ [EXCEPTIONS_KEY]: [...list, key] });
  } else {
    ui.allowOnce = [...(ui.allowOnce ?? []), value];
  }
  // filter again with the exception; the new result replaces the text in the site's field
  if (state === 'staged') { void unstage(); setState('review'); }
  const text = readReview();
  await processText(text, readReview, 'review');
}
$('allowAlways').addEventListener('click', () => void allow(true));
$('allowOnce').addEventListener('click', () => void allow(false));
$('allowCancel').addEventListener('click', closeAllow);
document.addEventListener('pointerdown', (e) => { if (!allowPop.hidden && !allowPop.contains(e.target as Node) && !(e.target as HTMLElement).closest('.x')) closeAllow(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !allowPop.hidden) { e.stopImmediatePropagation(); closeAllow(); } }, true);

// ---------- names ----------
document.title = APP_FULL_NAME;
document.querySelectorAll('#tileName, .eng-name').forEach((n) => { n.textContent = APP_NAME; });
document.querySelectorAll('#tileSub, .eng-sub').forEach((n) => { n.textContent = APP_SUBTITLE; });
$('tileVer').textContent = APP_VERSION;

// dev builds only: lets the E2E test stage a seeded result without running the model
if (__DEV__) (window as unknown as { __pgStage?: () => Promise<void> }).__pgStage = () => (ui.last && state === 'review' ? stageInField(ui.last.id, 'Test') : Promise.resolve());

// ---------- boot ----------
restore().finally(() => {
  setState('idle');
  toParent({ gs: 1, type: 'ready' });
});
