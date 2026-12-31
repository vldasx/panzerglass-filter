import type { RawSpan, ProcessResult, EngineStatus } from './types.ts';
import type { SendStep } from './config.ts';
import type { SharedData, SharedOp } from './shared-data.ts';

export interface ListsResponse { shared: SharedData; session: SharedData; helper: boolean }
export interface HelperInfo { connected: boolean; version: string | null; model: boolean; problem: string | null }

// chrome.runtime.sendMessage reaches every extension context, so every message
// names its target and every listener ignores messages for other targets.

/** glass iframe / content script -> service worker */
export type ToBackground =
  | { target: 'background'; type: 'engine-warmup' }
  | { target: 'background'; type: 'engine-status' }
  | { target: 'background'; type: 'process'; text: string }
  /** the user's lists: shared ("immer", all browsers) and this browser session ("nur dieses Mal") */
  | { target: 'background'; type: 'lists-get' }
  | { target: 'background'; type: 'helper-info' }
  | { target: 'background'; type: 'lists-op'; scope: 'shared' | 'session'; ops: SharedOp[] }
  | { target: 'background'; type: 'send'; resultId: string }
  // Große Änderung 1: put the cleaned text of a result into the target field without sending / take it out again
  | { target: 'background'; type: 'stage'; resultId: string; upTo?: number }
  | { target: 'background'; type: 'unstage' }
  // content script: the staged text left the field (the site sent it)
  | { target: 'background'; type: 'staged-sent' }
  | { target: 'background'; type: 'tab-id' }
  // Firefox only: the pane has no chrome.storage.session / keeps the background page and the model alive
  | { target: 'background'; type: 'ui-get' }
  | { target: 'background'; type: 'ui-set'; ui: unknown }
  | { target: 'background'; type: 'keep-warm' }
  // content script (top frame) registers its own target / waits for a nested frame
  | { target: 'background'; type: 'register-target' }
  | { target: 'background'; type: 'await-child-claim' }
  | { target: 'background'; type: 'claim-target' }
  // content script asks for trusted input via chrome.debugger; text comes from the SW, never from the page side
  | { target: 'background'; type: 'cdp-insert' }
  | { target: 'background'; type: 'cdp-enter' };

/** service worker -> offscreen engine */
export type ToOffscreen =
  | { target: 'offscreen'; type: 'analyze'; text: string }
  | { target: 'offscreen'; type: 'status' }
  | { target: 'offscreen'; type: 'warmup' }
  | { target: 'offscreen'; type: 'connect' };

/** offscreen -> glass pages (broadcast) */
export type ToGlass =
  | { target: 'glass'; type: 'engine-progress'; status: EngineStatus }
  /** the staged text was sent by the site (carries no text) */
  | { target: 'glass'; type: 'staged-sent'; tabId: number };

/** service worker -> content script (frame that owns the target) */
export type ToContent =
  | { target: 'content'; type: 'deliver'; text: string; chain: SendStep[] }
  | { target: 'content'; type: 'release-target' }
  | { target: 'content'; type: 'stage'; text: string }
  | { target: 'content'; type: 'unstage' }
  /** 2.4.1: is the content script already in this tab? (icon click: inject only if not) */
  | { target: 'content'; type: 'ping' };

export interface AnalyzeResponse { ok: true; spans: RawSpan[]; ms: number }
export interface ErrorResponse { ok: false; error: string }
export type ProcessResponse = { ok: true; result: ProcessResult } | ErrorResponse;

export type DeliverFailure = 'target-lost' | 'insert-failed' | 'not-sent' | 'no-target' | 'stale' | 'error';
export type DeliverResponse =
  | { ok: true; step: number; stepName: SendStep }
  | { ok: false; reason: DeliverFailure; detail?: string };

/** glass iframe <-> parent content script, over window.postMessage. Never carries user text (except keys typed
 *  during a field update, which are taken away from the site and handed back to the pane). */
export type GlassToParent =
  | { gs: 1; type: 'drag-start'; x: number; y: number; sx: number; sy: number }
  | { gs: 1; type: 'drag-move'; x: number; y: number; sx: number; sy: number }
  | { gs: 1; type: 'drag-end'; x: number; y: number; sx: number; sy: number }
  | { gs: 1; type: 'collapse' }
  /** panel rectangle (iframe = viewport coords) so the parent can blur the page behind it */
  | { gs: 1; type: 'panel-rect'; x: number; y: number; w: number; h: number }
  /** "i"/"?" bubble opened or closed on the idle tile: the parent makes room for it */
  | { gs: 1; type: 'tip'; open: boolean }
  /** Große Änderung 1: lift the pane above the target field (on) or back to the full overlay (off) */
  | { gs: 1; type: 'stage'; on: boolean }
  /** the lifted pane: moved / resized by the user (pixel steps) */
  | { gs: 1; type: 'staged-move'; dx: number; dy: number }
  | { gs: 1; type: 'staged-resize'; dw: number; dh: number }
  /** after the field was filled: give the keyboard back to the pane */
  | { gs: 1; type: 'refocus' }

  | { gs: 1; type: 'ready' };

export type ParentToGlass =
  | { gs: 1; type: 'drop-result'; found: boolean }
  | { gs: 1; type: 'collapsed' }
  /** bubble next to the small pane: the iframe covers the viewport, the tile is drawn at x/y */
  | { gs: 1; type: 'tip-layout'; x: number; y: number }
  /** extension switched off with the toolbar icon: close without sending */
  | { gs: 1; type: 'force-close' }
  /** keys the user typed while the site's field had the focus for a moment (never reach the site) */
  | { gs: 1; type: 'keys'; text: string };
