/**
 * Shared EventBus coordination protocol between `pi-btw` and `pi-statusline`.
 *
 * 1. Level-Triggered Branch-Scoped Ledger (`btw:ledger:v1:*`):
 *    - Authoritative session snapshot keyed by `(sessionId, threadId, anchorLeafId)`.
 *    - Supports pull-on-ready reconciliation after `/reload`, session switches, thread deletions, and `/tree` branch navigation.
 *    - Surfaces background streaming, completed unread replies, and minimized draft presence for ambient statusline badges.
 *
 * 2. Ambient Re-Entry (`btw:open:v1`):
 *    - Emitted when the user clicks the `btw` badge in `pi-statusline` to summon or restore the centered BTW modal.
 */

export const BTW_LEDGER_READY_EVENT = "btw:ledger:v1:ready";
export const BTW_LEDGER_CHANGED_EVENT = "btw:ledger:v1:changed";
export const BTW_LEDGER_REQUEST_EVENT = "btw:ledger:v1:request";
export const BTW_LEDGER_REPLY_PREFIX = "btw:ledger:v1:reply:";
export const BTW_OPEN_EVENT = "btw:open:v1";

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
	/** True when a reply completed in the background while the centered BTW modal was minimized. */
	unread?: boolean;
	/** True when the thread currently holds an unsent composer draft while minimized. */
	hasDraft?: boolean;
	/** Set once promoted to `pi-subagents` (from this boundary onward `localUsage` is frozen). */
	promotedRunId?: string;
	/** Cumulative BTW-local usage (pre-promotion and direct debate turns only; never includes pi-subagents runner turns). */
	localUsage: BtwLedgerUsage;
	lastCacheHitRatio?: number;
}

export interface BtwLedgerSnapshot {
	version: 1;
	sessionId: string;
	/** True when the BTW modal is currently minimized to the background (not visible on screen). */
	minimized?: boolean;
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

export interface BtwOpenRequest {
	version: 1;
	threadId?: string;
}
