// All tunables in one place (spec: "podesiv u kodu").

/** Hugging Face model id. See DECISIONS.md (D1) for why v3. */
export const MODEL_ID = 'bardsai/eu-pii-anonimization-multilang-v3';
/** 'q8' loads onnx/model_quantized.onnx (INT8, ~0.3 GB). 'fp32' loads onnx/model.onnx (~1.2 GB). */
export const MODEL_DTYPE: 'q8' | 'fp32' = 'q8';

/** Spans with a confidence below this are left unchanged. */
export const CONFIDENCE_THRESHOLD = 0.5;

/** Token window incl. special tokens, and overlap between windows (model card decoder uses 512/128). */
export const WINDOW_TOKENS = 512;
export const WINDOW_OVERLAP = 128;

/** Model labels (without B-/I-) that are never replaced. Empty = replace everything the model finds. */
export const IGNORED_LABELS: ReadonlySet<string> = new Set<string>([]);

/** Send chain order (spec §6.4). Reorder for testing. */
export type SendStep = 'synthetic-enter' | 'cdp-enter' | 'click-button' | 'request-submit';
export const SEND_CHAIN: SendStep[] = ['synthetic-enter', 'cdp-enter', 'click-button', 'request-submit'];

/**
 * Große Änderung 1 (DECISIONS E12): after the first Enter the cleaned text is already put into the site's field and the
 * big pane moves up so the field stays visible; the user sends with the site's own button/Enter, or clicks the text in
 * the pane to keep editing (the staged text in the site's field is removed again).
 * false = previous behaviour (v1.0.2: review in the pane, then Senden).
 */
export const STAGE_IN_FIELD = true;
/** chrome.storage.local key of the user's exceptions ("immer erlauben"): normalized values never replaced. Deletable in the "i" bubble. */
export const EXCEPTIONS_KEY = 'exceptions';

/** chrome.storage.local key: extension switched on/off with the toolbar icon (default on). */
export const ENABLED_KEY = 'enabled';
/** chrome.storage.local key: where the user left the small pane ({x, y}, px from the top left). */
export const TILE_POS_KEY = 'tilePos';

/** Polling interval while the staged text waits in the site's field. */
export const STAGE_POLL_MS = 250;

/** How long to wait after each send step before deciding it did nothing. */
export const SEND_STEP_TIMEOUT_MS = 800;

/** How long the top frame waits for a nested frame to claim a drop. */
export const CHILD_CLAIM_TIMEOUT_MS = 1500;

/** Files the Windows installer downloads into <install>\model\<MODEL_ID>\ (paths as on Hugging Face). */
export const MODEL_FILES: { name: string; optional?: boolean }[] = [
  { name: 'config.json' },
  { name: 'tokenizer.json' },
  { name: 'tokenizer_config.json' },
  { name: 'special_tokens_map.json', optional: true },
  { name: MODEL_DTYPE === 'q8' ? 'onnx/model_quantized.onnx' : 'onnx/model.onnx' },
];

/** Native Messaging host name of the Windows helper "PanzerGlas Filter Dienst" (DECISIONS E18). */
export const NATIVE_HOST = 'com.intelignz.panzerglas_filter';

/** Firefox only: how often a chat tab keeps the background page (and the loaded model) alive; must stay below its 30 s limit. */
export const KEEP_WARM_MS = 20_000;
/** ... and for how long after the tab was last visible (copying text from another tab must not unload the model). */
export const KEEP_WARM_HIDDEN_MS = 10 * 60_000;
