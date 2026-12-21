// Insert + send chain (spec §6.3, §6.4).

import type { SendStep } from '../shared/config.ts';
import { SEND_STEP_TIMEOUT_MS } from '../shared/config.ts';
import type { DeliverResponse, ToBackground } from '../shared/messages.ts';
import { isTextControl, type Editable } from './target.ts';
import { insertDom, fieldMatches, focusEnd, selectAll, readText, norm } from './insert.ts';

const bg = <T>(m: ToBackground) => chrome.runtime.sendMessage(m) as Promise<T>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Success = field removed, emptied, or no longer holds the cleaned text. */
async function waitForSent(el: Editable, text: string, timeout = SEND_STEP_TIMEOUT_MS): Promise<boolean> {
  const probe = norm(text).slice(0, 64);
  const t0 = performance.now();
  while (performance.now() - t0 < timeout) {
    await sleep(100);
    if (!el.isConnected) return true;
    const now = norm(readText(el));
    if (!now || !now.includes(probe)) return true;
  }
  return false;
}

function syntheticEnter(el: Editable) {
  const init: KeyboardEventInit = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true } as KeyboardEventInit;
  el.dispatchEvent(new KeyboardEvent('keydown', init));
  el.dispatchEvent(new KeyboardEvent('keypress', { ...init, charCode: 13 } as KeyboardEventInit));
  el.dispatchEvent(new KeyboardEvent('keyup', init));
}

const SEND_WORDS = /\b(send|senden|absenden|submit|abschicken)\b/i;

function visible(b: Element) {
  const r = b.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}
function enabled(b: Element) {
  return !(b as HTMLButtonElement).disabled && b.getAttribute('aria-disabled') !== 'true';
}

export function findSendButton(el: Editable): HTMLElement | null {
  const form = (isTextControl(el) && el.form) || el.closest('form');
  if (form) {
    const sub = form.querySelector<HTMLElement>('button[type=submit], input[type=submit]');
    if (sub && visible(sub)) return sub;
  }
  // walk up a few levels and look for a button labelled Send/Senden/Submit
  let scope: Element | null = el;
  for (let i = 0; i < 8 && scope; i++, scope = scope.parentElement) {
    const cands = [...scope.querySelectorAll<HTMLElement>('button, [role=button], input[type=submit], input[type=button]')];
    const hit = cands.find((b) => {
      if (!visible(b) || !enabled(b) || b.contains(el)) return false;
      const label = [b.getAttribute('aria-label'), b.getAttribute('title'), b.getAttribute('data-testid'), (b as HTMLInputElement).value, b.textContent]
        .filter(Boolean).join(' ');
      return SEND_WORDS.test(label) || /send/i.test(b.getAttribute('data-testid') ?? '');
    });
    if (hit) return hit;
  }
  return null;
}

export async function insert(el: Editable, text: string): Promise<boolean> {
  // the field already holds exactly this text (a slow editor applied our earlier paste late): nothing to do
  if (fieldMatches(el, text)) return true;
  if (await insertDom(el, text)) return true;
  // fallback: trusted Input.insertText via chrome.debugger (the SW types its own copy of the cleaned text)
  selectAll(el);
  const ok = await bg<boolean>({ target: 'background', type: 'cdp-insert' }).catch(() => false);
  await sleep(60);
  return ok && fieldMatches(el, text);
}

export async function deliver(el: Editable | null, text: string, chain: SendStep[]): Promise<DeliverResponse> {
  if (!el || !el.isConnected) return { ok: false, reason: 'target-lost' };
  if (!(await insert(el, text))) return { ok: false, reason: 'insert-failed' };

  for (let i = 0; i < chain.length; i++) {
    const step = chain[i];
    if (!el.isConnected) break;
    focusEnd(el);
    try {
      switch (step) {
        case 'synthetic-enter':
          syntheticEnter(el);
          break;
        case 'cdp-enter':
          await bg({ target: 'background', type: 'cdp-enter' });
          break;
        case 'click-button': {
          await sleep(80); // let the site enable its button after the input event
          const b = findSendButton(el);
          if (!b) continue;
          b.click();
          break;
        }
        case 'request-submit': {
          const form = (isTextControl(el) && el.form) || el.closest('form');
          if (!form) continue;
          form.requestSubmit();
          break;
        }
      }
    } catch {
      continue;
    }
    if (await waitForSent(el, text)) {
      if (__DEV__) console.debug(`[PanzerGlas] sent via step ${i + 1} (${step}) on ${location.hostname}`);
      return { ok: true, step: i + 1, stepName: step };
    }
    // a trusted Enter in a plain textarea adds a newline instead of sending; undo it before the next step
    if (step === 'cdp-enter' && (isTextControl(el) ? el.value !== text : !fieldMatches(el, text))) await insertDom(el, text);
  }
  if (__DEV__) console.debug(`[PanzerGlas] no send step worked on ${location.hostname}`);
  return { ok: false, reason: 'not-sent' };
}
