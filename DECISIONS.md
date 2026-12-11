# Decisions — Glasscheibe v0.1

Short log of choices made during implementation. Newest at the bottom.

## D1 — Model: v3 instead of v1

**Decision:** use `bardsai/eu-pii-anonimization-multilang-v3`, INT8 (`onnx/model_quantized.onnx`).

Checked on the model card (Dec 2026):

| | v1 (in the spec) | v3 |
|---|---|---|
| License | Apache-2.0 | Apache-2.0, not gated |
| Base | XLM-RoBERTa base | jhu-clsp/mmBERT-base (ModernBERT), 307M params |
| ONNX | `model.onnx`, `model_quantized.onnx` | `onnx/model.onnx` (FP32, 1.2 GB), `onnx/model_quantized.onnx` (dynamic INT8, ~0.3 GB) |
| Labels | 36 classes, BIO | 37 entity types, BIO (list in `config.json` → `id2label`) |
| Context | 512 | up to 8192; card recommends 512-token windows, 128 overlap |
| PIIMB masking F2 (avg of 6 sets) | 0.685 | 0.927 |
| Real-text strict (455 spans) | 0.885 | 0.980 |

License, ONNX availability and size are all fine, and quality is clearly better, so v3 it is.
Switching back is one line: `MODEL_ID` in `src/shared/config.ts` (the decoder reads labels from `id2label`, so v1 also works).
INT8 first; move to `MODEL_DTYPE = 'fp32'` only if the DE/EN test set needs it.

**Not yet verified:** an actual inference run with v3 in the browser. Hugging Face was unreachable from the build sandbox,
so the first real model load happens on your machine. transformers.js 4.3.2 does ship `ModernBertForTokenClassification`.

## D2 — Runtime: transformers.js 4.3.2 (WASM), not raw onnxruntime-web

transformers.js gives tokenizer + model loading + Cache API caching + progress events. We use it only for that;
pipelines are not used because the token-classification pipeline has no character offsets and no sliding window.

- ORT WASM is served from the extension (`dist/ort/`). transformers.js defaults to a jsDelivr CDN and to blob: URLs for
  the WASM factory; both are switched off (`wasmPaths` → extension URL, `useWasmCache = false`). MV3 forbids remote code anyway.
- Manifest sets COOP/COEP for extension pages → offscreen document is `crossOriginIsolated` → multi-threaded WASM (up to 4 threads).
  Verified in Chrome: `crossOriginIsolated === true`.
- Device is `wasm`. WebGPU could be tried later for speed (`device: 'webgpu'`), but WASM is the safe default.

## D3 — Offsets and decoding

transformers.js tokenizers return no offset mapping, so `align.ts` rebuilds token→character offsets by matching token bytes
against the UTF-8 text (handles SentencePiece `▁`, `<0xNN>` byte fallback and GPT-2 byte-level BPE; resyncs on mismatch).

Decoding (`decode.ts`) follows the model card's reference decoder (`pii_detector.py`), in word-level form:
words split on whitespace and `,;|"<>()[]{}*^`, edge punctuation trimmed; per-word average of token probabilities;
label = argmax over {O, entity types}; adjacent same-type words merge across light punctuation unless the next word starts
with a strong `B-` (≥ 0.5); format checks (phone ≥ 5 digits, identifiers ≥ 2 digits, links must look like links);
regex e-mails always win. Then the spec's threshold: span score (mean entity probability) < 0.5 → left unchanged.

Windows: 512 tokens incl. special tokens, 128 overlap, cut at a sentence end when one is in the last 128 tokens;
token probabilities from overlapping windows are averaged.

## D4 — Tags

- Format `[SHORT_n]`, counter **per label**: `[PERSON_1]`, `[PERSON_2]`, `[EMAIL_1]`. (The spec's example `[EMAIL_2]` could also
  mean one global counter; per-label reads better and is easy to change in `tagger.ts`.)
- Short names: one table in `src/shared/labels.ts`. Unknown labels fall back to the model's name.
- Consistency key = value trimmed, whitespace collapsed, lower-cased. The key is label-agnostic: if the model later labels the
  same value differently, it still gets its first tag.
- `IGNORED_LABELS` in config is empty: every class the model emits is replaced, including `DATE_TIME` and `FINANCIAL_AMOUNT`.
  **Open question for you:** should generic dates/amounts stay untouched? It affects "text without PII must not change".

## D5 — Where state lives

- Offscreen engine is stateless with respect to user data.
- Service worker owns the session tag map and the "last processed result" per tab in `chrome.storage.session`
  (memory only, cleared when the browser closes, survives page reload). Access level stays `TRUSTED_CONTEXTS`, so content
  scripts and pages cannot read it.
- Glass UI keeps draft + history per tab in `chrome.storage.session` (`ui:<tabId>`), deleted when the tab closes.
- No `localStorage`, no IndexedDB for user data. Cache API holds only model files (transformers.js cache).

## D6 — Guarantee that only cleaned text reaches the site

- Raw text path: glass iframe → `chrome.runtime` → SW → dedicated Port → offscreen. Never `postMessage`, never broadcast
  (the SW talks to the engine over a Port, not `runtime.sendMessage`, so other extension contexts never see it).
- On Send the glass sends only a **result id**. The SW looks up its own copy of the cleaned text for that id and passes it to the
  frame that owns the target. A stale id is refused. The `chrome.debugger` `Input.insertText` path also uses the SW's copy,
  never text from the page side.
- Insertion **replaces** the field's content and is verified to equal the cleaned text before any send step runs.
- glass ↔ content script `postMessage` carries only coordinates and state, and the content script checks
  `event.source === iframe.contentWindow && event.origin === extension origin`.

## D7 — Drag & drop mechanics

- The tile is the iframe itself; while dragging, the parent moves the iframe under the cursor.
- Pointer capture does not survive the cursor leaving an out-of-process iframe, so during a drag the parent shows a transparent
  full-viewport shield (in our closed shadow root) that receives the pointer. This also stops nested iframes from swallowing events.
- Nested frames: the top frame forwards the drop point (coordinates only) to the iframe under the cursor; that frame's content
  script resolves it and claims the target with the SW. The SW accepts a claim only while the top frame is waiting for one (1.5 s).
- `backdrop-filter` inside the iframe cannot see the page, so the blur and dimming are drawn by the parent (a "pane" element
  under the panel, sized from the panel's rect); the iframe draws tint, edge, shadow and the engraving.

## D8 — Send chain

Order in `SEND_CHAIN` (config): synthetic Enter → trusted Enter via `chrome.debugger` → click Send/Senden/Submit button →
`form.requestSubmit()`. Success = field removed, emptied or no longer holding the text (polled for 800 ms).
If the trusted Enter only added a newline, the field is reset to the exact cleaned text before the next step.
Debugger is attached per action and detached immediately.

## D9 — Build

Vite 8 without CRXJS: one build for extension pages + module service worker, a second build for the content script as a
classic IIFE (MV3 content scripts cannot be ES modules). `scripts/postbuild.mjs` copies the manifest and ORT files.
No UI framework; the panel is ~300 lines of plain TypeScript.

## Known limitations / to check on real sites

- First real model run (D1).
- Programmatic `focus()` into a cross-origin iframe can be refused by Chrome without a user gesture; Gmail's compose body is
  not in an iframe today, but this needs the §8 test.
- Pages with very strict CSP `frame-src` might block the extension iframe in theory; Chrome normally exempts extension resources.
- Playwright note: after `chrome.debugger` has been used, Playwright's CDP mouse no longer reaches the extension iframe, so the
  E2E smoke test starts a fresh browser per case. Real mouse input is not affected by this.

## D10 — Glass design A ("float glass"), v1.0.2

Chosen from four proposals (float, satin, thick armoured, reeded). Square edges everywhere, light blue-green tint,
green glass edge, fine noise grain (inline SVG `feTurbulence`), page blur reduced to 6 px and dimming to 22 % so the
glass is more transparent. Idle tile is a 132 px square at the right edge, vertically centred.
Frosted white "i" (about) and "?" (help) on the right side of both panes; bubble texts live in `src/shared/about.ts`.
For a bubble on the idle tile the iframe grows to the left (`tip` mode); a separate `tilepane` keeps the blur under the tile only.
