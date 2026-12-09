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

/** How long to wait after each send step before deciding it did nothing. */
export const SEND_STEP_TIMEOUT_MS = 800;

/** How long the top frame waits for a nested frame to claim a drop. */
export const CHILD_CLAIM_TIMEOUT_MS = 1500;
