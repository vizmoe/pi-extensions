/**
 * Shared EventBus coordination protocol between `pi-btw` and `pi-statusline`.
 *
 * 1. Safe Area Insets (`btw:viewport:v1` / `btw:viewport:v1:request`) & Baseline Sync (`statusline:layout:v1`):
 *    - When `pi-btw` opens, resizes, switches modes, or closes, it publishes how many right-edge columns
 *      are occluded in `split` mode so `pi-statusline` shrinks its layout budget instead of being clipped.
 *    - `pi-statusline` publishes its active footer row count so `pi-btw` aligns its bottom chrome baseline.
 *
 * 2. Level-Triggered Branch-Scoped Ledger (`btw:ledger:v1:*`):
 *    - Replaces fire-and-forget push totals with an authoritative session snapshot keyed by `(sessionId, threadId, anchorLeafId)`.
 *    - Supports pull-on-ready reconciliation after `/reload`, session switches, thread deletions, and `/tree` branch navigation.
 */

export const BTW_VIEWPORT_EVENT = "btw:viewport:v1";
export const BTW_VIEWPORT_REQUEST_EVENT = "btw:viewport:v1:request";
export const STATUSLINE_LAYOUT_EVENT = "statusline:layout:v1";

export const BTW_LEDGER_READY_EVENT = "btw:ledger:v1:ready";
export const BTW_LEDGER_CHANGED_EVENT = "btw:ledger:v1:changed";
export const BTW_LEDGER_REQUEST_EVENT = "btw:ledger:v1:request";
export const BTW_LEDGER_REPLY_PREFIX = "btw:ledger:v1:reply:";

export type BtwViewportLayoutMode = "split" | "full" | "float" | "closed";

export interface BtwViewportPayload {
	version: 1;
	open: boolean;
	mode: BtwViewportLayoutMode;
	/** Columns reserved on the right edge when `open && mode === "split"`; 0 otherwise. */
	occludedRightCols: number;
	/** Total terminal columns observed when `occludedRightCols` was computed. */
	terminalCols: number;
}

export interface StatuslineLayoutPayload {
	version: 1;
	/** Active rendered footer height (rows) on the main workspace. */
	footerRows: number;
}

export interface BtwLedgerUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	turns: number;
}

export interface BtwLedgerThreadEntry {
	threadId: string;
	title?: string;
	anchorLeafId: string | null;
	mode: "readonly" | "promoted" | "debate";
	streaming: boolean;
	streamingLabel?: string;
	/** Set once promoted to `pi-subagents` (from this boundary onward `localUsage` is frozen). */
	promotedRunId?: string;
	/** Cumulative BTW-local usage (pre-promotion and direct debate turns only; never includes pi-subagents runner turns). */
	localUsage: BtwLedgerUsage;
	lastCacheHitRatio?: number;
}

export interface BtwLedgerSnapshot {
	version: 1;
	sessionId: string;
	threads: BtwLedgerThreadEntry[];
}

export interface BtwLedgerRequest {
	version: 1;
	requestId: string;
	sessionId?: string;
}

export interface BtwLedgerReply {
	version: 1;
	requestId: string;
	snapshot: BtwLedgerSnapshot;
}
