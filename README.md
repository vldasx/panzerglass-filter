# Glasscheibe

Chrome (MV3) extension that anonymizes text locally before it reaches any web input field.
Spec: [SPEC.md](SPEC.md) · Implementation decisions: [DECISIONS.md](DECISIONS.md)

## Install (unpacked)

```bash
npm install
npm run build          # production build -> dist/
```

Chrome → `chrome://extensions` → Developer mode → **Load unpacked** → choose `dist/`.

On first use (when you start dragging the pane) the model (~0.3 GB) downloads once from Hugging Face; the pane shows progress.
After that it works offline.

`npm run build:dev` builds with dev logging (console shows which send step worked per hostname, never text),
source maps, and an open shadow root for tests.

## Use

1. Drag the small glass pane (bottom right) onto a text field. The field gets an outline while you hover.
2. Type or paste. **Shift+Enter** = new line, **Enter** = clean.
3. Check the changes: original in red strikethrough, replacement tag in green (hover = type and confidence).
   Any edit hides **Send** until you clean again.
4. **Send** puts only the cleaned text into the field and sends it. **Esc** closes without sending.

## Tests

```bash
npm test                         # unit tests: alignment, windows, span decoding, tagging
npm run build:dev && node test/e2e/smoke.mjs [/path/to/chrome-for-testing]
```

The E2E smoke test loads the extension into Chrome for Testing (branded Chrome ignores `--load-extension`), opens
`test/pages/index.html`, and checks drag & drop, review rendering, Send, insertion and every step of the send chain on
textarea, contenteditable, form input, separate Send button, nested iframe, re-rendered field. It seeds a processed result
instead of running the model, so it needs no network.

Manual test texts for the model (DE/EN): [test/pages/texts.md](test/pages/texts.md).
Manual site checklist (spec §8): chatgpt.com, claude.ai, gemini.google.com, Gmail new mail, `test/pages/`.

## Layout

```
manifest.json
src/
  content/      drag, target, insert, send chain (content script, all frames)
  glass/        glass.html + UI (iframe, extension origin)
  offscreen/    engine: model load, inference, offsets, span decoding
  background/   service worker: messaging, tag map, chrome.debugger
  shared/       message types, config, label map, tagger
test/pages/     local test pages + test texts
test/unit/      node:test unit tests
test/e2e/       Playwright smoke test
```
