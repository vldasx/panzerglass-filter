// Content script (all frames). Thin by design: it never sees raw text.
//  - top frame: mounts the glass iframe, moves it while dragging, finds the drop target;
//  - every frame: can own the target, highlight it, and deliver the cleaned text.

import type { GlassToParent, ParentToGlass, ToBackground, ToContent } from '../shared/messages.ts';
import { elementAt, findEditable, Highlight, type Editable } from './target.ts';
import { deliver, insert } from './send.ts';
import { readText, norm, selectAll, isEmptyField } from './insert.ts';
import { STAGE_POLL_MS, ENABLED_KEY, TILE_Y_KEY } from '../shared/config.ts';
import { isTextControl } from './target.ts';

declare global { interface Window { __panzerglass?: boolean } }

if (!window.__panzerglass) {
  window.__panzerglass = true;
  main();
}

function main() {
  const isTop = window === window.top;
  const bg = <T>(m: ToBackground) => chrome.runtime.sendMessage(m) as Promise<T>;
  const highlight = new Highlight();
  let target: Editable | null = null;

  // ---------- probe protocol between frames (coordinates only, never text) ----------
  // A frame resolves a point: if the deepest element is a nested <iframe>, it forwards the point to it.
  type Probe = { __panzerglassProbe: 1; phase: 'move' | 'drop' | 'clear'; x: number; y: number };
  let probedChild: HTMLIFrameElement | null = null;

  function forward(frame: HTMLIFrameElement | null, phase: Probe['phase'], x = 0, y = 0) {
    if (!frame?.contentWindow) return;
    const r = frame.getBoundingClientRect();
    const cs = getComputedStyle(frame);
    const msg: Probe = { __panzerglassProbe: 1, phase, x: x - r.left - parseFloat(cs.borderLeftWidth) - parseFloat(cs.paddingLeft), y: y - r.top - parseFloat(cs.borderTopWidth) - parseFloat(cs.paddingTop) };
    frame.contentWindow.postMessage(msg, '*');
  }

  /** Returns 'self' with the element, 'child' if delegated, or null. */
  function resolvePoint(x: number, y: number, phase: 'move' | 'drop', skip: Element | null): { kind: 'self'; el: Editable } | { kind: 'child' } | null {
    const hit = elementAt(x, y, skip);
    if (hit instanceof HTMLIFrameElement || hit instanceof HTMLFrameElement) {
      highlight.hide();
      if (probedChild && probedChild !== hit) forward(probedChild, 'clear');
      probedChild = hit as HTMLIFrameElement;
      forward(probedChild, phase, x, y);
      return { kind: 'child' };
    }
    if (probedChild) { forward(probedChild, 'clear'); probedChild = null; }
    const ed = findEditable(hit);
    if (ed) { highlight.show(ed); return { kind: 'self', el: ed }; }
    highlight.hide();
    return null;
  }

  function clearProbe() {
    highlight.hide();
    if (probedChild) { forward(probedChild, 'clear'); probedChild = null; }
  }

  if (!isTop) {
    window.addEventListener('message', (e) => {
      const d = e.data as Probe;
      if (!d || d.__panzerglassProbe !== 1 || e.source !== window.parent) return;
      if (d.phase === 'clear') { clearProbe(); return; }
      const res = resolvePoint(d.x, d.y, d.phase, null);
      if (d.phase === 'drop') {
        clearProbe();
        if (res?.kind === 'self') {
          // the SW only accepts this while the top frame is waiting for a nested claim
          bg<boolean>({ target: 'background', type: 'claim-target' }).then((ok) => { if (ok) target = res.el; }).catch(() => {});
        }
      }
    });
  }

  // ---------- messages from the service worker ----------
  chrome.runtime.onMessage.addListener((msg: ToContent, _sender, sendResponse) => {
    if (msg?.target !== 'content') return false;
    if (msg.type === 'release-target') { stopWatch(); target = null; return false; }
    if (msg.type === 'deliver') {
      stopWatch();
      deliver(target, msg.text, msg.chain).then(sendResponse, () => sendResponse({ ok: false, reason: 'error' }));
      return true;
    }
    if (msg.type === 'stage') {
      stopWatch();
      const el = target;
      if (!el || !el.isConnected) { sendResponse(false); return false; }
      insert(el, msg.text).then((ok) => { if (ok) watch(el, msg.text); sendResponse(ok); }, () => sendResponse(false));
      return true;
    }
    if (msg.type === 'unstage') {
      const text = staged?.text;
      stopWatch();
      const el = target;
      if (el?.isConnected && text && norm(readText(el)) === norm(text)) clearField(el);
      sendResponse(true);
      return false;
    }
    return false;
  });

  // ---------- Große Änderung 1: watch the staged text until the site sends it ----------
  // Sent = the field was emptied or removed by the site. If the user only edits it there, it is not reported.
  let staged: { el: Editable; text: string; timer: number } | null = null;
  function watch(el: Editable, text: string) {
    const timer = window.setInterval(() => {
      if (!staged) return;
      if (!el.isConnected || isEmptyField(el)) {
        stopWatch();
        bg({ target: 'background', type: 'staged-sent' }).catch(() => {});
      }
    }, STAGE_POLL_MS);
    staged = { el, text, timer };
  }
  function stopWatch() {
    if (staged) clearInterval(staged.timer);
    staged = null;
  }
  function clearField(el: Editable) {
    if (isTextControl(el)) {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, '');
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'deleteContentBackward' }));
      return;
    }
    selectAll(el);
    document.execCommand('delete');
    el.blur();
  }

  if (isTop) mountGlass();

  // ---------- top frame: the glass iframe ----------
  function mountGlass() {
    const EXT_ORIGIN = new URL(chrome.runtime.getURL('')).origin;
    const TILE = 132, MARGIN = 24, TIP_W = TILE + 320, TIP_H = 380; // design A: square tile, bottom left

    const host = document.createElement('panzerglass-root');
    host.style.cssText = 'all:initial !important;position:fixed !important;inset:0 !important;width:0 !important;height:0 !important;z-index:2147483647 !important;';
    const shadow = host.attachShadow({ mode: __DEV__ ? 'open' : 'closed' }); // open only in dev builds, for tests
    const frame = document.createElement('iframe');
    frame.src = chrome.runtime.getURL('glass/glass.html');
    frame.setAttribute('allowtransparency', 'true');
    frame.setAttribute('title', 'Panzerglass Filter');
    const style = document.createElement('style');
    style.textContent = `
      iframe { position: fixed; border: 0; margin: 0; padding: 0; background: transparent; color-scheme: normal;
               z-index: 2147483647; display: block; box-sizing: border-box; }
      iframe.idle { width: ${TILE}px; height: ${TILE}px; left: ${MARGIN}px; bottom: ${MARGIN}px; right: auto; top: auto; }
      iframe.drag { width: ${TILE}px; height: ${TILE}px; right: auto; bottom: auto; pointer-events: none; }
      /* while dragging/moving, the iframe is click-through: the shield below gets the pointer in page coordinates */
      iframe.gripping { pointer-events: none; }
      /* idle + an open "i"/"?" bubble: the iframe grows to the left, the tile stays where it was */
      iframe.tip  { width: ${TIP_W}px; height: ${TIP_H}px; left: ${MARGIN}px; bottom: ${MARGIN}px; right: auto; top: auto; }
      iframe.open { inset: 0; width: 100vw; height: 100vh; }
      /* Große Änderung 1: only the lifted pane, the site's field below stays usable */
      iframe.staged { right: auto; bottom: auto; }
      .staged-mode .pane { display: block; }
      iframe.idle, iframe.drag { backdrop-filter: blur(6px) saturate(1.25); -webkit-backdrop-filter: blur(6px) saturate(1.25); }
      .tilepane { position: fixed; display: none; width: ${TILE}px; height: ${TILE}px; left: ${MARGIN}px; bottom: ${MARGIN}px;
                  backdrop-filter: blur(6px) saturate(1.25); -webkit-backdrop-filter: blur(6px) saturate(1.25); }
      .tip-mode .tilepane { display: block; }
      /* site dimming + the blur behind the open panel live here, because backdrop-filter
         inside the iframe cannot see the page behind it */
      .dim  { position: fixed; inset: 0; background: rgba(8, 20, 24, .22); display: none; }
      .pane { position: fixed; display: none; backdrop-filter: blur(6px) saturate(1.25); -webkit-backdrop-filter: blur(6px) saturate(1.25); }
      .open-mode .dim, .open-mode .pane { display: block; }
      /* while dragging, a transparent shield catches the pointer once it leaves the tile
         (also over nested iframes, which would otherwise swallow the events) */
      .shield { position: fixed; inset: 0; display: none; cursor: grabbing; background: transparent; }
      .drag-mode .shield { display: block; }
    `;
    const wrap = document.createElement('div');
    const dim = document.createElement('div'); dim.className = 'dim';
    const pane = document.createElement('div'); pane.className = 'pane';
    const shield = document.createElement('div'); shield.className = 'shield';
    const tilepane = document.createElement('div'); tilepane.className = 'tilepane';
    wrap.append(dim, pane, tilepane, shield, frame);
    shadow.append(style, wrap);
    const attach = () => { if (!host.isConnected) document.documentElement.appendChild(host); };
    attach();
    // some SPAs wipe <html> children; re-attach
    new MutationObserver(attach).observe(document.documentElement, { childList: true });

    let mode: 'idle' | 'drag' | 'open' | 'tip' | 'staged' | 'grip' = 'idle';
    let shieldSeen = false; // once the shield reports the pointer, moves relayed by the iframe are ignored
    let tileY: number | null = null; // user-chosen top of the small pane (left edge); null = bottom left
    let targetFrame: HTMLIFrameElement | null = null; // nested frame that owns the target, if any
    let grabX = 0, grabY = 0, left = 0, top = 0;
    const setMode = (m: typeof mode) => { mode = m; frame.className = m === 'grip' ? 'idle gripping' : m; shieldSeen = false; wrap.classList.toggle('open-mode', m === 'open'); wrap.classList.toggle('drag-mode', m === 'drag' || m === 'grip'); wrap.classList.toggle('tip-mode', m === 'tip'); wrap.classList.toggle('staged-mode', m === 'staged'); if (__DEV__) host.dataset.mode = m; if (m === 'idle') placeIdle(); else if (m === 'tip') placeTip(); };
    setMode('idle');

    const post = (m: ParentToGlass) => frame.contentWindow?.postMessage(m, EXT_ORIGIN);
    const pagePoint = (x: number, y: number) => ({ x: left + x, y: top + y });

    function moveTo(p: { x: number; y: number }) {
      left = p.x - grabX; top = p.y - grabY;
      frame.style.left = `${left}px`; frame.style.top = `${top}px`;
      resolvePoint(p.x, p.y, 'move', host);
    }

    async function dropAt(p: { x: number; y: number }) {
      if (mode !== 'drag') return;
      setMode('idle'); // ends drag mode at once (no double drop from iframe + shield)
      const res = resolvePoint(p.x, p.y, 'move', host);
      let found = false;
      if (res?.kind === 'self') {
        target = res.el; targetFrame = null;
        found = await bg<boolean>({ target: 'background', type: 'register-target' }).catch(() => false);
      } else if (res?.kind === 'child') {
        // start waiting first, then let the nested frame resolve the drop and claim it
        const waiting = bg<boolean>({ target: 'background', type: 'await-child-claim' }).catch(() => false);
        const child = probedChild;
        forward(probedChild, 'drop', p.x, p.y);
        found = await waiting;
        if (found) { target = null; targetFrame = child; }
      }
      clearProbe();
      frame.style.left = ''; frame.style.top = '';
      setMode(found ? 'open' : 'idle');
      post({ gs: 1, type: 'drop-result', found });
    }

    // Große Änderung 1: the pane sits above the target field (or below it when there is no room above)
    function placeStaged() {
      const el = target?.isConnected ? target : targetFrame?.isConnected ? targetFrame : null;
      const vw = window.innerWidth, vh = window.innerHeight, GAP = 14, MIN_H = 230;
      const w = Math.min(820, vw - 48);
      let x = (vw - w) / 2, y = 16, h = Math.min(440, vh - 32);
      if (el) {
        const t = el.getBoundingClientRect();
        x = Math.min(Math.max(16, t.left + t.width / 2 - w / 2), vw - w - 16);
        const above = t.top - GAP - 16;
        const below = vh - t.bottom - GAP - 16;
        if (above >= MIN_H || above >= below) { h = Math.max(Math.min(440, above), Math.min(MIN_H, vh - 32)); y = Math.max(16, t.top - GAP - h); }
        else { h = Math.min(440, below); y = t.bottom + GAP; }
      }
      const box = { left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px` };
      Object.assign(frame.style, box);
      Object.assign(pane.style, box);
    }
    window.addEventListener('resize', () => { if (mode === 'staged') placeStaged(); else if (mode === 'idle') placeIdle(); else if (mode === 'tip') placeTip(); });

    // ---------- small pane position: bottom left, or where the user moved it along the left edge ----------
    const clampTileY = (y: number) => Math.min(Math.max(8, y), window.innerHeight - TILE - 8);
    const tileTop = () => (tileY == null ? window.innerHeight - MARGIN - TILE : clampTileY(tileY));
    function placeIdle() {
      frame.removeAttribute('style');
      tilepane.removeAttribute('style');
      if (tileY == null) return;
      const top = `${clampTileY(tileY)}px`;
      Object.assign(frame.style, { top, bottom: 'auto' });
      Object.assign(tilepane.style, { top, bottom: 'auto' });
    }
    function placeTip() {
      const t = tileTop();
      let top = t + TILE - TIP_H, atTop = false;
      if (top < 8) { top = t; atTop = true; }
      Object.assign(frame.style, { top: `${top}px`, bottom: 'auto' });
      Object.assign(tilepane.style, { top: `${t}px`, bottom: 'auto' });
      post({ gs: 1, type: 'tip-layout', tileTop: atTop });
    }
    function moveTile(pointerY: number) {
      tileY = clampTileY(pointerY - grabY);
      Object.assign(frame.style, { top: `${tileY}px`, bottom: 'auto' });
    }
    function endGrip() {
      chrome.storage.local.set({ [TILE_Y_KEY]: tileY }).catch(() => {});
      setMode('idle');
    }
    chrome.storage.local.get([TILE_Y_KEY, ENABLED_KEY]).then((o) => {
      if (typeof o[TILE_Y_KEY] === 'number') { tileY = o[TILE_Y_KEY]; if (mode === 'idle') placeIdle(); }
      setEnabled(o[ENABLED_KEY] !== false);
    }).catch(() => {});

    // ---------- toolbar icon: extension on/off ----------
    function setEnabled(on: boolean) {
      if (!on && mode !== 'idle') post({ gs: 1, type: 'force-close' }); // closes without sending, takes staged text out of the field
      host.style.setProperty('display', on ? 'block' : 'none', 'important');
    }
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (ENABLED_KEY in changes) setEnabled(changes[ENABLED_KEY].newValue !== false);
      if (TILE_Y_KEY in changes && mode === 'idle') { tileY = typeof changes[TILE_Y_KEY].newValue === 'number' ? changes[TILE_Y_KEY].newValue : null; placeIdle(); }
    });

    shield.addEventListener('pointermove', (e) => { shieldSeen = true; if (mode === 'drag') moveTo({ x: e.clientX, y: e.clientY }); else if (mode === 'grip') moveTile(e.clientY); });
    shield.addEventListener('pointerup', (e) => { if (mode === 'drag') void dropAt({ x: e.clientX, y: e.clientY }); else if (mode === 'grip') endGrip(); });
    // a release outside the window is never reported; the next click finishes the drop
    shield.addEventListener('pointerdown', (e) => { if (mode === 'drag') void dropAt({ x: e.clientX, y: e.clientY }); });

    window.addEventListener("message", (e) => {
      // only our own iframe (cannot be spoofed by the page: source + origin)
      if (e.source !== frame.contentWindow || e.origin !== EXT_ORIGIN) return;
      const m = e.data as GlassToParent;
      if (m?.gs !== 1) return;
      switch (m.type) {
        case 'drag-start': {
          const r = frame.getBoundingClientRect();
          left = r.left; top = r.top; grabX = m.x; grabY = m.y;
          setMode('drag');
          frame.style.left = `${left}px`; frame.style.top = `${top}px`;
          bg({ target: 'background', type: 'engine-warmup' }).catch(() => {});
          break;
        }
        case 'drag-move':
          if (mode === 'drag' && !shieldSeen) moveTo(pagePoint(m.x, m.y));
          break;
        case 'drag-end':
          if (mode === 'drag') void dropAt(pagePoint(m.x, m.y));
          break;
        case 'stage':
          if (m.on && (mode === 'open' || mode === 'staged')) { setMode('staged'); placeStaged(); }
          else if (!m.on && mode === 'staged') { frame.removeAttribute('style'); setMode('open'); }
          break;
        case 'panel-rect':
          if (mode === 'staged') break;
          Object.assign(pane.style, { left: `${m.x}px`, top: `${m.y}px`, width: `${m.w}px`, height: `${m.h}px` });
          break;
        case 'tip':
          if (mode === 'idle' || mode === 'tip') setMode(m.open ? 'tip' : 'idle');
          break;
        case 'grip-start':
          if (mode !== 'idle') break;
          grabY = m.y;
          setMode('grip');
          break;
        case 'grip-move':
          if (mode === 'grip' && !shieldSeen) moveTile(frame.getBoundingClientRect().top + m.y);
          break;
        case 'grip-end':
          if (mode === 'grip') endGrip();
          break;
        case 'collapse':
          clearProbe();
          frame.removeAttribute('style');
          setMode('idle');
          post({ gs: 1, type: 'collapsed' });
          break;
      }
    });
  }
}
