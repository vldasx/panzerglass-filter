// Content script (all frames). Thin by design: it never sees raw text.
//  - top frame: mounts the glass iframe, moves it while dragging, finds the drop target;
//  - every frame: can own the target, highlight it, and deliver the cleaned text.

import type { GlassToParent, ParentToGlass, ToBackground, ToContent } from '../shared/messages.ts';
import { elementAt, findEditable, Highlight, type Editable } from './target.ts';
import { deliver } from './send.ts';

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
    if (msg.type === 'release-target') { target = null; return false; }
    if (msg.type === 'deliver') {
      deliver(target, msg.text, msg.chain).then(sendResponse, () => sendResponse({ ok: false, reason: 'error' }));
      return true;
    }
    return false;
  });

  if (isTop) mountGlass();

  // ---------- top frame: the glass iframe ----------
  function mountGlass() {
    const EXT_ORIGIN = new URL(chrome.runtime.getURL('')).origin;
    const TILE = 132, MARGIN = 24, TIP_W = TILE + 320, TIP_H = 380; // design A: square tile at the right edge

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
      iframe.idle { width: ${TILE}px; height: ${TILE}px; right: ${MARGIN}px; top: calc(50% - ${TILE / 2}px); left: auto; bottom: auto;
                    }
      iframe.drag { width: ${TILE}px; height: ${TILE}px; right: auto; bottom: auto; }
      /* idle + an open "i"/"?" bubble: the iframe grows to the left, the tile stays where it was */
      iframe.tip  { width: ${TIP_W}px; height: ${TIP_H}px; right: ${MARGIN}px; top: calc(50% - ${TIP_H / 2}px); left: auto; bottom: auto; }
      iframe.open { inset: 0; width: 100vw; height: 100vh; }
      iframe.idle, iframe.drag { backdrop-filter: blur(6px) saturate(1.25); -webkit-backdrop-filter: blur(6px) saturate(1.25); }
      .tilepane { position: fixed; display: none; width: ${TILE}px; height: ${TILE}px; right: ${MARGIN}px; top: calc(50% - ${TILE / 2}px);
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

    let mode: 'idle' | 'drag' | 'open' | 'tip' = 'idle';
    let grabX = 0, grabY = 0, left = 0, top = 0;
    const setMode = (m: typeof mode) => { mode = m; frame.className = m; wrap.classList.toggle('open-mode', m === 'open'); wrap.classList.toggle('drag-mode', m === 'drag'); wrap.classList.toggle('tip-mode', m === 'tip'); if (__DEV__) host.dataset.mode = m; };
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
        target = res.el;
        found = await bg<boolean>({ target: 'background', type: 'register-target' }).catch(() => false);
      } else if (res?.kind === 'child') {
        // start waiting first, then let the nested frame resolve the drop and claim it
        const waiting = bg<boolean>({ target: 'background', type: 'await-child-claim' }).catch(() => false);
        forward(probedChild, 'drop', p.x, p.y);
        found = await waiting;
        if (found) target = null;
      }
      clearProbe();
      frame.style.left = ''; frame.style.top = '';
      setMode(found ? 'open' : 'idle');
      post({ gs: 1, type: 'drop-result', found });
    }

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
          setMode('drag');
          frame.style.left = `${left}px`; frame.style.top = `${top}px`;
          bg({ target: 'background', type: 'engine-warmup' }).catch(() => {});
          break;
        }
        case 'drag-move':
          if (mode === 'drag') moveTo(pagePoint(m.x, m.y));
          break;
        case 'drag-end':
          if (mode === 'drag') void dropAt(pagePoint(m.x, m.y));
          break;
        case 'panel-rect':
          Object.assign(pane.style, { left: `${m.x}px`, top: `${m.y}px`, width: `${m.w}px`, height: `${m.h}px` });
          break;
        case 'tip':
          if (mode === 'idle' || mode === 'tip') setMode(m.open ? 'tip' : 'idle');
          break;
        case 'collapse':
          clearProbe();
          frame.style.left = ''; frame.style.top = '';
          setMode('idle');
          post({ gs: 1, type: 'collapsed' });
          break;
      }
    });
  }
}
