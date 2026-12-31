// Content script (all frames). Thin by design: it never sees raw text.
//  - top frame: mounts the glass iframe, moves it while dragging, finds the drop target;
//  - every frame: can own the target, highlight it, and deliver the cleaned text.

import type { GlassToParent, ParentToGlass, ToBackground, ToContent } from '../shared/messages.ts';
import { elementAt, findEditable, Highlight, type Editable } from './target.ts';
import { deliver, insert } from './send.ts';
import { readText, norm, selectAll, isEmptyField } from './insert.ts';
import { STAGE_POLL_MS, ENABLED_KEY, TILE_POS_KEY } from '../shared/config.ts';
import { isTextControl } from './target.ts';

declare global { interface Window { __panzerglas?: boolean } }

if (!window.__panzerglas) {
  window.__panzerglas = true;
  main();
}

function main() {
  const isTop = window === window.top;
  const bg = <T>(m: ToBackground) => chrome.runtime.sendMessage(m) as Promise<T>;
  const highlight = new Highlight();
  let target: Editable | null = null;

  // ---------- probe protocol between frames (coordinates only, never text) ----------
  // A frame resolves a point: if the deepest element is a nested <iframe>, it forwards the point to it.
  type Probe = { __panzerglasProbe: 1; phase: 'move' | 'drop' | 'clear'; x: number; y: number };
  let probedChild: HTMLIFrameElement | null = null;

  function forward(frame: HTMLIFrameElement | null, phase: Probe['phase'], x = 0, y = 0) {
    if (!frame?.contentWindow) return;
    const r = frame.getBoundingClientRect();
    const cs = getComputedStyle(frame);
    const msg: Probe = { __panzerglasProbe: 1, phase, x: x - r.left - parseFloat(cs.borderLeftWidth) - parseFloat(cs.paddingLeft), y: y - r.top - parseFloat(cs.borderTopWidth) - parseFloat(cs.paddingTop) };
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
      if (!d || d.__panzerglasProbe !== 1 || e.source !== window.parent) return;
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
    if (msg.type === 'ping') { if (isTop) sendResponse(true); return false; }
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
      // filling the field can take the keyboard focus for a moment: keys typed meanwhile must not land in the site's
      // field (they are raw text); they go back to the pane instead
      const release = guardKeys(el);
      const done = (ok: boolean) => { if (ok && msg.text) watch(el, msg.text); release(); sendResponse(ok); };
      if (!msg.text) { if (!isEmptyField(el)) clearField(el); done(true); return false; }
      insert(el, msg.text).then(done, () => done(false));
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

  /** Blocks keys typed into the site's field while we fill it; hands them to the pane (top frame) and refocuses it. */
  function guardKeys(el: Editable): () => void {
    const win = el.ownerDocument.defaultView ?? window;
    const inField = () => { const a = el.ownerDocument.activeElement; return !!a && (a === el || el.contains(a)); };
    const block = (e: KeyboardEvent) => {
      if (!e.isTrusted || !inField()) return;
      e.preventDefault(); e.stopImmediatePropagation();
      if (e.type === 'keydown' && !e.ctrlKey && !e.metaKey && !e.altKey && (e.key.length === 1 || e.key === 'Enter')) keysToPane?.(e.key === 'Enter' ? '\n' : e.key);
    };
    win.addEventListener('keydown', block, true);
    win.addEventListener('keypress', block, true);
    return () => {
      if (inField()) { (el as HTMLElement).blur?.(); refocusPane?.(); }
      window.setTimeout(() => { win.removeEventListener('keydown', block, true); win.removeEventListener('keypress', block, true); }, 200);
    };
  }
  let refocusPane: (() => void) | null = null;
  let keysToPane: ((k: string) => void) | null = null;

  // ---------- Große Änderung 1: watch the staged text until the site sends it ----------
  // Sent = the field was emptied or removed by the site. If the user only edits it there, it is not reported.
  let staged: { el: Editable; text: string; timer: number } | null = null;
  function watch(el: Editable, text: string) {
    stopWatch(); // never two watchers: a forgotten one could report "sent" for a field we are just filling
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
  }

  if (isTop) mountGlass();

  // ---------- top frame: the glass iframe ----------
  function mountGlass() {
    const EXT_ORIGIN = new URL(chrome.runtime.getURL('')).origin;
    const TILE_W = 172, TILE_H = 112, MARGIN = 24; // small pane: bottom right by default, freely movable

    const host = document.createElement('panzerglas-root');
    host.style.cssText = 'all:initial !important;position:fixed !important;inset:0 !important;width:0 !important;height:0 !important;z-index:2147483647 !important;';
    const shadow = host.attachShadow({ mode: __DEV__ ? 'open' : 'closed' }); // open only in dev builds, for tests
    const frame = document.createElement('iframe');
    frame.src = chrome.runtime.getURL('glass/glass.html');
    frame.setAttribute('allowtransparency', 'true');
    frame.setAttribute('allow', 'clipboard-write'); // fallback when a site's editor refuses the inserted text
    frame.setAttribute('title', 'PanzerGlas Filter');
    frame.setAttribute('scrolling', 'no');
    const style = document.createElement('style');
    style.textContent = `
      iframe { position: fixed; border: 0; margin: 0; padding: 0; background: transparent; color-scheme: normal;
               z-index: 2147483647; display: block; box-sizing: border-box; }
      iframe.idle { width: ${TILE_W}px; height: ${TILE_H}px; right: ${MARGIN}px; bottom: ${MARGIN}px; left: auto; top: auto; }
      /* while dragging, the iframe is click-through: the shield below gets the pointer in page coordinates */
      iframe.drag { width: ${TILE_W}px; height: ${TILE_H}px; right: auto; bottom: auto; pointer-events: none; }
      /* idle + an open "i"/"?" bubble: the iframe covers the viewport (transparent), the tile is drawn where it was */
      iframe.tip  { inset: 0; width: 100vw; height: 100vh; }
      iframe.open { inset: 0; width: 100vw; height: 100vh; }
      /* Große Änderung 1: only the lifted pane, the site's field below stays usable */
      iframe.staged { right: auto; bottom: auto; }
      .staged-mode .pane { display: block; }
      iframe.idle, iframe.drag { backdrop-filter: blur(6px) saturate(1.25); -webkit-backdrop-filter: blur(6px) saturate(1.25); }
      .tilepane { position: fixed; display: none; width: ${TILE_W}px; height: ${TILE_H}px;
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

    let mode: 'idle' | 'drag' | 'open' | 'tip' | 'staged' = 'idle';
    let tilePos: { x: number; y: number } | null = null; // where the user left the small pane; null = bottom right
    let targetFrame: HTMLIFrameElement | null = null; // nested frame that owns the target, if any
    let grabX = 0, grabY = 0, left = 0, top = 0;
    const setMode = (m: typeof mode) => { mode = m; frame.className = m; wrap.classList.toggle('open-mode', m === 'open'); wrap.classList.toggle('drag-mode', m === 'drag'); wrap.classList.toggle('tip-mode', m === 'tip'); wrap.classList.toggle('staged-mode', m === 'staged'); if (__DEV__) host.dataset.mode = m; if (m === 'idle') placeIdle(); else if (m === 'tip') placeTip(); };
    setMode('idle');

    const post = (m: ParentToGlass) => frame.contentWindow?.postMessage(m, EXT_ORIGIN);
    refocusPane = () => { if ((mode === 'staged' || mode === 'open') && shadow.activeElement !== frame) frame.focus(); }; // focusing it again would blur the pane's text box
    keysToPane = (k) => post({ gs: 1, type: 'keys', text: k });
    // screen → page offset, fixed at drag start (screen coordinates do not move with the iframe)
    let offX = 0, offY = 0;
    const pagePoint = (sx: number, sy: number) => ({ x: sx - offX, y: sy - offY });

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
      // not on a field: the small pane stays where it was dropped (and is remembered)
      if (!found) {
        tilePos = clampTile({ x: left, y: top });
        chrome.storage.local.set({ [TILE_POS_KEY]: tilePos }).catch(() => {});
      }
      frame.style.left = ''; frame.style.top = '';
      setMode(found ? 'open' : 'idle');
      post({ gs: 1, type: 'drop-result', found });
    }

    // The part of an element that is actually on screen: a long text scrolls inside the site's composer
    // (Kimi, Claude), so the editable's own rect can start far above the visible box.
    function visibleRect(el: Element) {
      const r = el.getBoundingClientRect();
      let top = r.top, bottom = r.bottom, left = r.left, right = r.right;
      let n: Element | null = el;
      while (n) {
        const p: Element | null = n.parentElement ?? ((n.getRootNode() as ShadowRoot).host ?? null);
        if (!p || p === document.documentElement) break;
        const cs = getComputedStyle(p);
        if (cs.overflowY !== 'visible' || cs.overflowX !== 'visible') {
          const c = p.getBoundingClientRect();
          top = Math.max(top, c.top); bottom = Math.min(bottom, c.bottom);
          left = Math.max(left, c.left); right = Math.min(right, c.right);
        }
        n = p;
      }
      top = Math.max(top, 0); bottom = Math.min(bottom, window.innerHeight);
      if (bottom <= top) return r; // fully clipped: fall back to the raw rect
      return { top, bottom, left, right, width: right - left, height: bottom - top };
    }

    // Große Änderung 1: the pane sits above the target field and leaves the field's bottom (Send button) visible.
    // A field that grew tall with the text is partly covered, so the pane never gets too small to read.
    function placeStaged() {
      const el = target?.isConnected ? target : targetFrame?.isConnected ? targetFrame : null;
      const vw = Math.min(window.innerWidth, document.documentElement.clientWidth || window.innerWidth), vh = window.innerHeight, GAP = 10, EDGE = 8;
      const w = Math.min(860, vw - 2 * EDGE);
      let x = (vw - w) / 2, y = EDGE, h = Math.round(vh * 0.55);
      if (el) {
        const t = visibleRect(el);
        x = Math.min(Math.max(EDGE, t.left + t.width / 2 - w / 2), vw - w - EDGE);
        const above = t.top - GAP - EDGE;
        const below = vh - t.bottom - GAP - EDGE;
        // above the field whenever there is some room (centred fields on new chats, fields at the bottom);
        // below it only when the field sits near the top and there is clearly more room underneath.
        // never over the field itself, so the filtered text in it stays readable
        if (above >= 160 || above >= below) {
          h = above;
        } else {
          y = t.bottom + GAP;
          h = below;
        }
      }
      const box = { left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${Math.max(160, h)}px` };
      Object.assign(frame.style, box);
      Object.assign(pane.style, box);
    }
    let stagedManual = false; // moved or resized by the user: keep it where it is
    window.addEventListener('resize', () => { if (mode === 'staged') { if (!stagedManual) placeStaged(); } else if (mode === 'idle') placeIdle(); else if (mode === 'tip') placeTip(); });

    // ---------- small pane position: bottom right, or wherever the user dropped it (not on a field) ----------
    const clampTile = (p: { x: number; y: number }) => ({
      x: Math.min(Math.max(4, p.x), window.innerWidth - TILE_W - 4),
      y: Math.min(Math.max(4, p.y), window.innerHeight - TILE_H - 4),
    });
    const tileRect = () => (tilePos ? clampTile(tilePos) : { x: window.innerWidth - MARGIN - TILE_W, y: window.innerHeight - MARGIN - TILE_H });
    function placeIdle() {
      frame.removeAttribute('style');
      tilepane.removeAttribute('style');
      if (!tilePos) return;
      const p = clampTile(tilePos);
      Object.assign(frame.style, { left: `${p.x}px`, top: `${p.y}px`, right: 'auto', bottom: 'auto' });
    }
    function placeTip() {
      frame.removeAttribute('style');
      const p = tileRect();
      Object.assign(tilepane.style, { left: `${p.x}px`, top: `${p.y}px` });
      post({ gs: 1, type: 'tip-layout', x: p.x, y: p.y });
    }
    chrome.storage.local.get([TILE_POS_KEY, ENABLED_KEY]).then((o) => {
      const v = o[TILE_POS_KEY] as { x: number; y: number } | undefined;
      if (v && typeof v.x === 'number' && typeof v.y === 'number') { tilePos = v; if (mode === 'idle') placeIdle(); }
      setEnabled(o[ENABLED_KEY] !== false);
    }).catch(() => {});

    // ---------- toolbar icon: extension on/off ----------
    function setEnabled(on: boolean) {
      if (!on && mode !== 'idle') {
        post({ gs: 1, type: 'force-close' }); // closes without sending, takes staged text out of the field
        // do not depend on the pane's answer: switched on again, the small pane must be there
        if (mode === 'open' || mode === 'staged') { frame.removeAttribute('style'); setMode('idle'); }
      }
      host.style.setProperty('display', on ? 'block' : 'none', 'important');
    }
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (ENABLED_KEY in changes) setEnabled(changes[ENABLED_KEY].newValue !== false);
      if (TILE_POS_KEY in changes) { tilePos = (changes[TILE_POS_KEY].newValue as { x: number; y: number } | undefined) ?? null; if (mode === 'idle') placeIdle(); }
    });

    shield.addEventListener('pointermove', (e) => { if (mode === 'drag') moveTo({ x: e.clientX, y: e.clientY }); });
    shield.addEventListener('pointerup', (e) => { if (mode === 'drag') void dropAt({ x: e.clientX, y: e.clientY }); });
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
          offX = m.sx - (r.left + m.x); offY = m.sy - (r.top + m.y);
          setMode('drag');
          frame.style.left = `${left}px`; frame.style.top = `${top}px`;
          bg({ target: 'background', type: 'engine-warmup' }).catch(() => {});
          break;
        }
        case 'drag-move':
          if (mode === 'drag') moveTo(pagePoint(m.sx, m.sy));
          break;
        case 'drag-end':
          if (mode === 'drag') void dropAt(pagePoint(m.sx, m.sy));
          break;
        case 'stage':
          if (m.on && (mode === 'open' || mode === 'staged')) { setMode('staged'); stagedManual = false; placeStaged(); }
          else if (!m.on && mode === 'staged') { frame.removeAttribute('style'); setMode('open'); }
          break;
        case 'staged-move':
        case 'staged-resize': {
          if (mode !== 'staged') break;
          const r = frame.getBoundingClientRect();
          const vw = window.innerWidth, vh = window.innerHeight;
          let x = r.left, y = r.top, w = r.width, h = r.height;
          if (m.type === 'staged-move') { x += m.dx; y += m.dy; } else { w += m.dw; h += m.dh; }
          w = Math.min(Math.max(320, w), vw); h = Math.min(Math.max(140, h), vh);
          x = Math.min(Math.max(-w + 80, x), vw - 80); y = Math.min(Math.max(0, y), vh - 40);
          const box = { left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px` };
          Object.assign(frame.style, box); Object.assign(pane.style, box);
          stagedManual = true;
          break;
        }
        case 'refocus':
          refocusPane?.();
          break;
        case 'panel-rect':
          if (mode === 'staged') break;
          Object.assign(pane.style, { left: `${m.x}px`, top: `${m.y}px`, width: `${m.w}px`, height: `${m.h}px` });
          break;
        case 'tip':
          if (mode === 'idle' || mode === 'tip') setMode(m.open ? 'tip' : 'idle');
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
