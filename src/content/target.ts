// Finding the editable element under a point, and highlighting it while dragging.

const TEXT_INPUT_TYPES = new Set(['', 'text', 'search', 'email', 'url']);

export type Editable = HTMLTextAreaElement | HTMLInputElement | HTMLElement;

export function isTextControl(el: Element): el is HTMLTextAreaElement | HTMLInputElement {
  return el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && TEXT_INPUT_TYPES.has((el.getAttribute('type') ?? '').toLowerCase()));
}

function parentAcrossShadow(el: Element): Element | null {
  if (el.parentElement) return el.parentElement;
  const root = el.getRootNode();
  return root instanceof ShadowRoot ? root.host : null;
}

/** Walks up from `el` to the first editable element (spec §6.1). For contenteditable returns the editing host. */
export function findEditable(start: Element | null): Editable | null {
  for (let el = start; el; el = parentAcrossShadow(el)) {
    if (isTextControl(el)) return (el as HTMLInputElement).disabled || (el as HTMLInputElement).readOnly ? null : el;
    if (el instanceof HTMLElement && el.isContentEditable) {
      let host: HTMLElement = el;
      while (host.parentElement && host.parentElement.isContentEditable) host = host.parentElement;
      return host;
    }
    if (el.getAttribute('role') === 'textbox') return el as HTMLElement;
  }
  return null;
}

/** Deepest element at a point, piercing open shadow roots and skipping our own UI host. */
export function elementAt(x: number, y: number, skip: Element | null): Element | null {
  let root: Document | ShadowRoot = document;
  let found: Element | null = null;
  for (let depth = 0; depth < 10; depth++) {
    const list: Element[] = root.elementsFromPoint(x, y);
    const el: Element | undefined = list.find((e) => e !== skip && !(skip && skip.contains(e)));
    if (!el || el === found) break;
    found = el;
    if (el.shadowRoot) root = el.shadowRoot; else break;
  }
  return found;
}

/** A thin outline drawn over the field under the cursor ("hvata"). Lives in its own closed shadow root. */
export class Highlight {
  private host: HTMLElement | null = null;
  private box: HTMLDivElement | null = null;

  show(el: Element) {
    if (!this.host) {
      this.host = document.createElement('glasscheibe-highlight');
      this.host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483646;';
      const sr = this.host.attachShadow({ mode: 'closed' });
      this.box = document.createElement('div');
      this.box.style.cssText = 'position:fixed;border:2px solid rgba(120,170,255,.95);border-radius:6px;box-shadow:0 0 0 4px rgba(120,170,255,.25);transition:all .08s ease-out;pointer-events:none;';
      sr.appendChild(this.box);
    }
    if (!this.host.isConnected) document.documentElement.appendChild(this.host);
    const r = el.getBoundingClientRect();
    Object.assign(this.box!.style, { left: `${r.left - 3}px`, top: `${r.top - 3}px`, width: `${r.width}px`, height: `${r.height}px` });
  }

  hide() { this.host?.remove(); }
}
