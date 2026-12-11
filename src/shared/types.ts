/** A detected span, as the engine returns it (no tag yet). Offsets are UTF-16 indices into the text. */
export interface RawSpan {
  start: number;
  end: number;
  /** Model label without B-/I-, e.g. PERSON_NAME. */
  label: string;
  score: number;
}

/** A span after tag assignment. */
export interface TaggedSpan extends RawSpan {
  /** e.g. "[PERSON_1]"; empty when allowed */
  tag: string;
  /** user allowed this value for the LLM (exception or "only this time"): shown, not replaced */
  allowed?: boolean;
}

/** Engine output (spec §4): original, cleaned, spans. */
export interface ProcessResult {
  id: string;
  original: string;
  cleaned: string;
  /** Sorted by start, non-overlapping, offsets into `original`. */
  spans: TaggedSpan[];
  ms: number;
}

export interface HistoryEntry {
  original: string;
  cleaned: string;
  spans: TaggedSpan[];
  sentAt: number;
}

export type EngineState = 'idle' | 'loading' | 'ready' | 'error';
export interface EngineStatus {
  state: EngineState;
  /** 0..1 while downloading */
  progress: number;
  error?: string;
}

/** Session-wide value -> tag map. Lives only in chrome.storage.session. */
export interface TagMap {
  byKey: Record<string, string>;
  counters: Record<string, number>;
}
