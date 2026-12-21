// Putting the cleaned text into the chosen field (spec §6.2).
// The field's previous content is replaced, so nothing but cleaned text can be sent with it.

import { isTextControl, type Editable } from './target.ts';

export const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

export function readText(el: Editable): string {
  return isTextControl(el) ? el.value : (el.innerText ?? el.textContent ?? '');
}

/** The field is empty (whitespace only). */
export function isEmptyField(el: Editable): boolean {
  return norm(readText(el)) === '';
}

export function fieldContains(el: Editable, text: string): boolean {
  return norm(readText(el)).includes(norm(text));
}

/** The field holds exactly the cleaned text (whitespace-normalized), nothing else. */
export function fieldMatches(el: Editable, text: string): boolean {
  return norm(readText(el)) === norm(text);
}

export function focusEnd(el: Editable) {
  el.focus({ preventScroll: false });
  if (isTextControl(el)) {
    try { el.setSelectionRange(el.value.length, el.value.length); } catch { /* email inputs */ }
  } else {
    const sel = el.ownerDocument.getSelection();
    const r = el.ownerDocument.createRange();
    r.selectNodeContents(el); r.collapse(false);
    sel?.removeAllRanges(); sel?.addRange(r);
  }
}

/** Selects the whole field content so the next insert replaces it. */
export function selectAll(el: Editable) {
  el.focus();
  if (isTextControl(el)) { el.select(); return; }
  const sel = el.ownerDocument.getSelection();
  const r = el.ownerDocument.createRange();
  r.selectNodeContents(el);
  sel?.removeAllRanges(); sel?.addRange(r);
}

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** DOM-level insert. Returns true if the field now contains the text. */
export async function insertDom(el: Editable, text: string): Promise<boolean> {
  if (isTextControl(el)) {
    // no focus needed: the native setter works on a field the user is not in (keeps the keyboard in the pane)
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, text); else el.value = text; // native setter so React/Vue see it
    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: text }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    await tick(30);
    return fieldMatches(el, text);
  }

  // contenteditable (ProseMirror, Lexical, Quill, ...): synthetic paste, fallback execCommand
  selectAll(el);
  const dt = new DataTransfer();
  dt.setData('text/plain', text);
  const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true, composed: true });
  el.dispatchEvent(ev);
  // editors such as Kimi's apply a paste asynchronously: give them time before falling back
  // (the fallback is chrome.debugger, which shows Chrome's "debugging" bar). 2.4.1 fix: an editor that took the paste
  // (defaultPrevented) gets up to 3 s; ChatGPT needs more than 1 s for a long text over earlier content.
  if (await waitMatch(el, text, 800)) return true;
  if (ev.defaultPrevented && !isEmptyField(el) && await waitMatch(el, text, 2200)) return true;
  if (!ev.defaultPrevented || isEmptyField(el)) {
    selectAll(el);
    document.execCommand('insertText', false, text);
    if (await waitMatch(el, text, 400)) return true;
  }
  return fieldMatches(el, text);
}

async function waitMatch(el: Editable, text: string, ms: number): Promise<boolean> {
  for (let t = 0; t < ms; t += 50) {
    if (fieldMatches(el, text)) return true;
    await tick(50);
  }
  return fieldMatches(el, text);
}
