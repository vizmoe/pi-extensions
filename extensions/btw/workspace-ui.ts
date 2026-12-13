import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	CURSOR_MARKER,
	type Focusable,
	isKeyRelease,
	matchesKey,
	type OverlayHandle,
	type OverlayOptions,
	renderFakeCursor,
	sliceByColumn,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { formatCompactNumber, formatCost, formatModelName, totalUsageTokens } from "../shared/format.ts";
import { cacheHitRatioTone, costTone, ICONS, iconGap, paintTone, renderSep } from "../shared/icons.ts";
import type { ParentCacheWarmthStatus } from "./session-runtime.ts";
import {
	type BtwConfig,
	type BtwDriftStatus,
	type BtwExchangeEntry,
	type BtwLayoutMode,
	type BtwRecoveryMode,
	type BtwRetryState,
	type BtwSearchResult,
	type BtwThreadRecord,
	type BtwToolActivity,
	truncateAscii,
} from "./types.ts";

export interface BtwWorkspaceCallbacks {
	onSubmit: (text: string) => void;
	onAbort: () => void;
	/** Close the centered modal cleanly (`done()` / `overlayHandle.hide()`), preserving thread & draft in memory. */
	onClose: () => void;
	onLayoutCycle: () => void;
	onPromote: () => void;
	onDebatePrompt: () => void;
	onSyncDrift: () => void;
	onInject: () => void;
	onCopy: () => void;
	onNewThread: () => void;
	onSelectThread: (threadId: string) => void;
	onCycleThread?: (delta: -1 | 1) => void;
	onRenameThread: (threadId: string, newTitle: string) => void;
	onDeleteThread: (threadId: string) => void;
	onDraftChange?: (hasDraft: boolean) => void;
	searchThreads: (query: string, allSessions: boolean) => BtwSearchResult[];
}

export interface BtwWorkspaceViewState {
	thread: BtwThreadRecord;
	drift: BtwDriftStatus;
	parentCache: ParentCacheWarmthStatus;
	streaming: boolean;
	streamingText: string;
	streamingTools: readonly BtwToolActivity[];
	queuedCount?: number;
	retryState?: BtwRetryState;
	compacting?: boolean;
	recoveryMode?: BtwRecoveryMode;
	statusMessage?: string;
	layoutMode: BtwLayoutMode;
	modelProvider: string;
	modelId: string;
	availableProviderCount: number;
	sameModelCache: boolean;
	/** 1-based chronological position of `thread` among the current session's BTW threads. */
	sessionThreadIndex?: number;
	/** Total BTW threads in the current session (including ephemeral). */
	sessionThreadCount?: number;
}

export type BtwViewState = BtwWorkspaceViewState;

interface HitRegion {
	row: number;
	x0: number;
	x1: number;
	action: string;
	arg?: string;
}

const MAX_CENTER_WIDTH = 116;
const MIN_CENTER_WIDTH = 56;
const MIN_NARROW_WIDTH = 34;

function padToWidth(line: string, width: number): string {
	const w = visibleWidth(line);
	if (w === width) return line;
	if (w > width) return sliceByColumn(line, 0, width, true);
	return `${line}${" ".repeat(width - w)}`;
}

function wrapPlainLine(text: string, width: number): string[] {
	if (width <= 1) return [text.slice(0, Math.max(0, width))];
	if (!text) return [""];
	if (visibleWidth(text) <= width) return [text];

	const lines: string[] = [];
	let rest = text;
	while (rest.length > 0) {
		if (visibleWidth(rest) <= width) {
			lines.push(rest);
			break;
		}
		let chunk = sliceByColumn(rest, 0, width, true);
		if (!chunk) {
			chunk = rest.slice(0, 1);
		}
		if (chunk.length < rest.length) {
			const nextChar = rest[chunk.length];
			if (nextChar && nextChar !== " ") {
				const lastSpace = chunk.lastIndexOf(" ");
				if (lastSpace > Math.floor(chunk.length * 0.45)) {
					chunk = chunk.slice(0, lastSpace);
				}
			}
		}
		lines.push(chunk);
		rest = rest.slice(chunk.length).replace(/^ /, "");
	}
	return lines;
}

function wrapMultiline(text: string, width: number): string[] {
	const out: string[] = [];
	for (const raw of text.split(/\r?\n/)) {
		out.push(...wrapPlainLine(raw, width));
	}
	return out;
}

function wrapStyledTokens(tokens: readonly string[], sep: string, width: number): string[] {
	if (tokens.length === 0) return [];
	const safeW = Math.max(4, width);
	const sepW = visibleWidth(sep);
	const lines: string[] = [];
	let current = "";
	let currentW = 0;

	for (const rawTok of tokens) {
		const tokW = visibleWidth(rawTok);
		const tok = tokW > safeW ? sliceByColumn(rawTok, 0, safeW, true) : rawTok;
		const effW = Math.min(tokW, safeW);
		if (currentW === 0) {
			current = tok;
			currentW = effW;
		} else if (currentW + sepW + effW <= safeW) {
			current = `${current}${sep}${tok}`;
			currentW += sepW + effW;
		} else {
			lines.push(current);
			current = tok;
			currentW = effW;
		}
	}
	if (currentW > 0) lines.push(current);
	return lines;
}

export interface CenteredModalGeometry {
	width: number;
	height: number;
	marginX: number;
	marginTop: number;
	marginBottom: number;
}

/**
 * Compute responsive centered modal dimensions that float cleanly above the main editor/statusline
 * bottom dock while leaving surrounding parent transcript margins visible for `#10769` Pass-Through
 * Background Scrolling and clamping line width to a comfortable reading measure (<= 118 cols).
 */
export function computeCenteredModalGeometry(termWidth: number, termHeight: number): CenteredModalGeometry {
	const safeCols = Math.max(24, Math.floor(termWidth));
	const safeRows = Math.max(12, Math.floor(termHeight));

	const marginX = safeCols >= 100 ? 3 : safeCols >= 70 ? 2 : 1;
	const availCols = Math.max(20, safeCols - marginX * 2);
	const targetCols =
		safeCols >= 100
			? Math.min(MAX_CENTER_WIDTH + 2, Math.max(MIN_CENTER_WIDTH, Math.floor(safeCols * 0.84)))
			: Math.max(MIN_NARROW_WIDTH, Math.floor(safeCols * 0.94));
	const width = Math.max(20, Math.min(availCols, targetCols));

	// Reserve the bottom dock (editor + 3-row statusline = 6 rows) so ╰───╯ never collides with editor rules/cursor
	const marginTop = safeRows >= 24 ? 2 : 1;
	const marginBottom = safeRows >= 20 ? 6 : safeRows >= 16 ? 5 : 1;
	const availRows = Math.max(10, safeRows - marginTop - marginBottom);
	const targetRows = safeRows >= 24 ? Math.max(14, Math.floor(safeRows * 0.72)) : availRows;
	const height = Math.max(10, Math.min(availRows, targetRows));

	return { width, height, marginX, marginTop, marginBottom };
}

/**
 * Configure capturing modal `OverlayOptions` for Pi 1.8.0 `TuiAltScreen` / `TuiBase`.
 *
 * Deliberately omits `nonCapturing`: while visible, the centered sheet exclusively owns
 * keyboard focus (`Focus Scope Containment`); returning to main always minimizes via
 * `OverlayHandle.setHidden(true)`, which clears `overlayFocusRestore` and restores focus
 * deterministically to the main editor.
 */
export function applyOverlayLayoutOptions(
	target: OverlayOptions,
	mode: BtwLayoutMode,
	termWidth: number,
	termHeight = 32,
): void {
	delete target.nonCapturing;

	if (mode === "full") {
		target.anchor = "top-left";
		target.width = "100%";
		target.minWidth = 24;
		target.maxHeight = "100%";
		target.row = 0;
		target.col = 0;
		target.margin = { top: 0, right: 0, bottom: 0, left: 0 };
		return;
	}

	const geo = computeCenteredModalGeometry(termWidth, termHeight);
	target.anchor = "center";
	target.width = geo.width;
	target.minWidth = Math.min(MIN_NARROW_WIDTH, geo.width);
	target.maxHeight = geo.height;
	target.row = undefined;
	target.col = undefined;
	target.margin = { top: geo.marginTop, right: geo.marginX, bottom: geo.marginBottom, left: geo.marginX };
}

function styledIcon(theme: Theme, icon: string, color: Parameters<typeof paintTone>[1]): string {
	return `${paintTone(theme, color, icon)}${iconGap(icon)}`;
}

/**
 * Centered Modal Transient Sheet (`Quick Chat`) for `pi-btw`.
 *
 * Design invariants:
 * - Clear-and-Center rounded framing (`╭─╮╰─╯`) that fully clears underlying cells inside its rect
 * - Shared Design Tokens (`extensions/shared/icons.ts` + `format.ts`) matching `pi-statusline`
 * - Uniform regular weight (zero bold SGR), calibrated Nerd Font wide-icon gaps, pure ASCII `...`
 * - Honest modal focus containment + Layered Escape Dismissal + Minimize-vs-Dismiss draft preservation
 */
export class BtwWorkspacePane implements Component, Focusable {
	focused = false;
	capturesViewportInput = true;

	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly callbacks: BtwWorkspaceCallbacks;
	private readonly overlayOptions: OverlayOptions;
	private overlayHandle: OverlayHandle | undefined;

	private state: BtwWorkspaceViewState;
	private draft = "";
	private cursor = 0;
	private lastNotifiedHasDraft = false;
	private scrollOffset = 0;
	private followEnd = true;
	private lastViewportRows = 10;
	private lastTranscriptTotal = 0;
	private hitRegions: HitRegion[] = [];

	private panelMode: "chat" | "threads" | "rename" = "chat";
	private drawerQuery = "";
	private drawerAllSessions = false;
	private drawerSelectedIdx = 0;
	private drawerResults: BtwSearchResult[] = [];
	private renameTargetId: string | undefined;
	private renameDraft = "";
	private committedLineCache:
		| {
				threadId: string;
				innerWidth: number;
				availableProviderCount: number;
				entries: Array<{ id: string; ref: BtwExchangeEntry; lines: string[]; height: number }>;
				prefixSums: number[];
		  }
		| undefined;

	constructor(options: {
		tui: TUI;
		theme: Theme;
		config: BtwConfig;
		overlayOptions: OverlayOptions;
		initialState: BtwWorkspaceViewState;
		callbacks: BtwWorkspaceCallbacks;
	}) {
		this.tui = options.tui;
		this.theme = options.theme;
		this.overlayOptions = options.overlayOptions;
		this.state = options.initialState;
		this.callbacks = options.callbacks;
		this.syncOverlayGeometry();
	}

	attachHandle(handle: OverlayHandle): void {
		this.overlayHandle = handle;
	}

	getHandle(): OverlayHandle | undefined {
		return this.overlayHandle;
	}

	getState(): BtwWorkspaceViewState {
		return this.state;
	}

	getPanelMode(): "chat" | "threads" | "rename" {
		return this.panelMode;
	}

	getDraft(): string {
		return this.draft;
	}

	hasDraft(): boolean {
		return this.draft.trim().length > 0;
	}

	setState(next: BtwWorkspaceViewState): void {
		const prevLayout = this.state.layoutMode;
		const prevThreadId = this.state.thread.id;
		const prevExCount = this.state.thread.exchanges.length;
		this.state = next;

		if (prevThreadId !== next.thread.id) {
			this.followEnd = true;
			this.scrollOffset = Number.MAX_SAFE_INTEGER;
		} else if (next.thread.exchanges.length > prevExCount && this.followEnd) {
			this.scrollOffset = Number.MAX_SAFE_INTEGER;
		}
		if (prevLayout !== next.layoutMode) {
			this.syncOverlayGeometry();
		}
		if (this.panelMode === "threads") {
			this.refreshDrawerResults();
		}
		this.tui.requestRender();
	}

	updateStreamingPreview(partial: {
		streaming?: boolean;
		streamingText?: string;
		streamingTools?: readonly BtwToolActivity[];
		queuedCount?: number;
		retryState?: BtwRetryState;
		compacting?: boolean;
	}): void {
		const nextStreaming = partial.streaming ?? this.state.streaming;
		const nextText = partial.streamingText ?? this.state.streamingText;
		const nextTools = partial.streamingTools ?? this.state.streamingTools;
		const nextQueuedCount = partial.queuedCount !== undefined ? partial.queuedCount : this.state.queuedCount;
		const nextRetryState = "retryState" in partial ? partial.retryState : this.state.retryState;
		const nextCompacting = partial.compacting !== undefined ? partial.compacting : this.state.compacting;
		const sameRetry =
			nextRetryState === this.state.retryState ||
			(nextRetryState !== undefined &&
				this.state.retryState !== undefined &&
				nextRetryState.attempt === this.state.retryState.attempt &&
				nextRetryState.maxAttempts === this.state.retryState.maxAttempts &&
				nextRetryState.delayMs === this.state.retryState.delayMs &&
				nextRetryState.errorMessage === this.state.retryState.errorMessage);
		if (
			nextStreaming === this.state.streaming &&
			nextText === this.state.streamingText &&
			nextTools === this.state.streamingTools &&
			nextQueuedCount === this.state.queuedCount &&
			sameRetry &&
			nextCompacting === this.state.compacting
		) {
			return;
		}
		this.state = {
			...this.state,
			streaming: nextStreaming,
			streamingText: nextText,
			streamingTools: nextTools,
			queuedCount: nextQueuedCount,
			retryState: nextRetryState,
			compacting: nextCompacting,
		};
		if (this.followEnd) {
			this.scrollOffset = Number.MAX_SAFE_INTEGER;
		}
		this.tui.requestRender();
	}

	setDraft(text: string): void {
		this.draft = text;
		this.cursor = text.length;
		this.notifyDraftState();
		this.tui.requestRender();
	}

	openThreadsDrawer(initialQuery = "", allSessions = false): void {
		this.panelMode = "threads";
		this.drawerQuery = initialQuery;
		this.drawerAllSessions = allSessions;
		this.drawerSelectedIdx = 0;
		this.refreshDrawerResults();
		this.tui.requestRender();
	}

	closeSubMode(): void {
		this.panelMode = "chat";
		this.tui.requestRender();
	}

	scrollTranscriptBy(deltaLines: number): void {
		const maxScroll = Math.max(0, this.lastTranscriptTotal - this.lastViewportRows);
		if (maxScroll === 0) {
			this.scrollOffset = 0;
			this.followEnd = true;
			return;
		}
		const base = this.followEnd ? maxScroll : this.scrollOffset;
		const next = Math.max(0, Math.min(maxScroll, base + deltaLines));
		this.scrollOffset = next;
		this.followEnd = next >= maxScroll;
		this.tui.requestRender();
	}

	jumpToLatest(): void {
		this.followEnd = true;
		this.scrollOffset = Math.max(0, this.lastTranscriptTotal - this.lastViewportRows);
		this.tui.requestRender();
	}

	private notifyDraftState(): void {
		const nextHas = this.hasDraft();
		if (nextHas !== this.lastNotifiedHasDraft) {
			this.lastNotifiedHasDraft = nextHas;
			this.callbacks.onDraftChange?.(nextHas);
		}
	}

	private syncOverlayGeometry(): void {
		const termCols = Math.max(24, this.tui.terminal.columns || 120);
		const termRows = Math.max(12, this.tui.terminal.rows || 32);
		applyOverlayLayoutOptions(this.overlayOptions, this.state.layoutMode, termCols, termRows);
	}

	private refreshDrawerResults(): void {
		this.drawerResults = this.callbacks.searchThreads(this.drawerQuery, this.drawerAllSessions);
		if (this.drawerSelectedIdx >= this.drawerResults.length) {
			this.drawerSelectedIdx = Math.max(0, this.drawerResults.length - 1);
		}
	}

	invalidate(): void {
		this.committedLineCache = undefined;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		// Wheel inside the centered modal scrolls ONLY BTW transcript/drawer (never leaks to main)
		if (event.type === "wheel") {
			const delta = event.wheelDelta ?? 0;
			if (delta !== 0) {
				if (this.panelMode === "threads") {
					if (this.drawerResults.length > 0) {
						const step = delta > 0 ? 1 : -1;
						this.drawerSelectedIdx = Math.max(
							0,
							Math.min(this.drawerResults.length - 1, this.drawerSelectedIdx + step),
						);
					}
				} else {
					this.scrollTranscriptBy(delta);
				}
			}
			return { handled: true, render: true };
		}

		if (event.type === "click" && event.button === "left") {
			const hit = this.hitRegions.find((r) => r.row === event.y && event.x >= r.x0 && event.x < r.x1);
			if (hit) {
				const shouldKeepFocus = hit.action !== "close" && hit.action !== "inject";
				this.executeHitAction(hit);
				return { handled: true, focus: shouldKeepFocus, render: true };
			}
		}

		if (event.type === "press" && event.button === "left") {
			return { handled: true, focus: true, render: true };
		}

		return { handled: true, render: false };
	}

	private executeHitAction(hit: HitRegion): void {
		switch (hit.action) {
			case "close":
				this.callbacks.onClose();
				break;
			case "layout":
				this.callbacks.onLayoutCycle();
				break;
			case "promote":
				this.callbacks.onPromote();
				break;
			case "debate":
				this.callbacks.onDebatePrompt();
				break;
			case "sync":
				this.callbacks.onSyncDrift();
				break;
			case "inject":
				this.callbacks.onInject();
				break;
			case "copy":
				this.callbacks.onCopy();
				break;
			case "threads":
				if (this.panelMode === "threads") {
					this.panelMode = "chat";
				} else {
					this.openThreadsDrawer("", false);
				}
				break;
			case "threads_all":
				this.drawerAllSessions = !this.drawerAllSessions;
				this.drawerSelectedIdx = 0;
				this.refreshDrawerResults();
				break;
			case "new_thread":
				this.panelMode = "chat";
				this.callbacks.onNewThread();
				break;
			case "select_thread":
				if (hit.arg) {
					this.panelMode = "chat";
					this.callbacks.onSelectThread(hit.arg);
				}
				break;
			case "prev_thread":
				this.callbacks.onCycleThread?.(-1);
				break;
			case "next_thread":
				this.callbacks.onCycleThread?.(1);
				break;
			case "jump_latest":
				this.jumpToLatest();
				break;
		}
	}

	handleInput(data: string): void {
		if (!data || isKeyRelease(data)) return;

		// Sole panel shortcut: Esc backs out of sub-views -> aborts active stream -> closes overlay cleanly
		if (data === "\x1b" || data === "\x1b[27u") {
			if (this.panelMode === "rename") {
				this.panelMode = "threads";
				this.tui.requestRender();
				return;
			}
			if (this.panelMode !== "chat") {
				this.panelMode = "chat";
				this.tui.requestRender();
				return;
			}
			if (this.state.streaming) {
				this.callbacks.onAbort();
				return;
			}
			this.callbacks.onClose();
			return;
		}

		if (data === "\x1b[5~") {
			this.scrollTranscriptBy(-Math.max(3, this.lastViewportRows - 2));
			return;
		}
		if (data === "\x1b[6~") {
			this.scrollTranscriptBy(Math.max(3, this.lastViewportRows - 2));
			return;
		}

		if (this.panelMode === "threads") {
			this.handleThreadsDrawerInput(data);
			return;
		}
		if (this.panelMode === "rename") {
			this.handleRenameInput(data);
			return;
		}

		this.handleComposerInput(data);
	}

	private handleThreadsDrawerInput(data: string): void {
		if (data === "\x1b[A") {
			this.drawerSelectedIdx = Math.max(0, this.drawerSelectedIdx - 1);
			this.tui.requestRender();
			return;
		}
		if (data === "\x1b[B") {
			this.drawerSelectedIdx = Math.min(Math.max(0, this.drawerResults.length - 1), this.drawerSelectedIdx + 1);
			this.tui.requestRender();
			return;
		}
		if (data === "\r" || data === "\n") {
			const picked = this.drawerResults[this.drawerSelectedIdx];
			if (picked) {
				this.panelMode = "chat";
				this.callbacks.onSelectThread(picked.summary.id);
			}
			return;
		}
		if (data === "\t") {
			this.drawerAllSessions = !this.drawerAllSessions;
			this.drawerSelectedIdx = 0;
			this.refreshDrawerResults();
			this.tui.requestRender();
			return;
		}
		if (data === "\x12") {
			const picked = this.drawerResults[this.drawerSelectedIdx];
			if (picked) {
				this.renameTargetId = picked.summary.id;
				this.renameDraft = picked.summary.title ?? "";
				this.panelMode = "rename";
				this.tui.requestRender();
			}
			return;
		}
		if (data === "\x04") {
			const picked = this.drawerResults[this.drawerSelectedIdx];
			if (picked) {
				this.callbacks.onDeleteThread(picked.summary.id);
				this.refreshDrawerResults();
				this.tui.requestRender();
			}
			return;
		}
		if (data === "\x7f" || data === "\b") {
			if (this.drawerQuery.length > 0) {
				this.drawerQuery = this.drawerQuery.slice(0, -1);
				this.drawerSelectedIdx = 0;
				this.refreshDrawerResults();
				this.tui.requestRender();
			}
			return;
		}
		if (!data.startsWith("\x1b") && data.charCodeAt(0) >= 32) {
			this.drawerQuery += data;
			this.drawerSelectedIdx = 0;
			this.refreshDrawerResults();
			this.tui.requestRender();
		}
	}

	private handleRenameInput(data: string): void {
		if (data === "\r" || data === "\n") {
			const targetId = this.renameTargetId;
			const nextTitle = this.renameDraft.trim();
			this.panelMode = "threads";
			if (targetId && nextTitle) {
				this.callbacks.onRenameThread(targetId, nextTitle);
				this.refreshDrawerResults();
			}
			this.tui.requestRender();
			return;
		}
		if (data === "\x7f" || data === "\b") {
			this.renameDraft = this.renameDraft.slice(0, -1);
			this.tui.requestRender();
			return;
		}
		if (!data.startsWith("\x1b") && data.charCodeAt(0) >= 32) {
			this.renameDraft += data;
			this.tui.requestRender();
		}
	}

	private handleComposerInput(data: string): void {
		if (data === "\r" || data === "\n" || data === "\x1b[13u") {
			const trimmed = this.draft.trim();
			if (!trimmed) return;
			this.draft = "";
			this.cursor = 0;
			this.followEnd = true;
			this.notifyDraftState();
			this.callbacks.onSubmit(trimmed);
			this.tui.requestRender();
			return;
		}

		if (data === "\x1b\r" || data === "\x1b[13;2u" || data === "\x1b[13;3u") {
			this.draft = `${this.draft.slice(0, this.cursor)}\n${this.draft.slice(this.cursor)}`;
			this.cursor += 1;
			this.notifyDraftState();
			this.tui.requestRender();
			return;
		}

		if (data === "\x7f" || data === "\b") {
			if (this.cursor > 0) {
				this.draft = `${this.draft.slice(0, this.cursor - 1)}${this.draft.slice(this.cursor)}`;
				this.cursor -= 1;
				this.notifyDraftState();
				this.tui.requestRender();
			}
			return;
		}

		if (data === "\x1b[3~") {
			if (this.cursor < this.draft.length) {
				this.draft = `${this.draft.slice(0, this.cursor)}${this.draft.slice(this.cursor + 1)}`;
				this.notifyDraftState();
				this.tui.requestRender();
			}
			return;
		}

		if (matchesKey(data, "left")) {
			if (this.draft.length === 0) {
				this.callbacks.onCycleThread?.(-1);
				return;
			}
			if (this.cursor > 0) this.cursor -= 1;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "right")) {
			if (this.draft.length === 0) {
				this.callbacks.onCycleThread?.(1);
				return;
			}
			if (this.cursor < this.draft.length) this.cursor += 1;
			this.tui.requestRender();
			return;
		}
		if (data === "\x01" || data === "\x1b[H") {
			this.cursor = 0;
			this.tui.requestRender();
			return;
		}
		if (data === "\x05" || data === "\x1b[F") {
			this.cursor = this.draft.length;
			this.tui.requestRender();
			return;
		}
		if (data === "\x15") {
			this.draft = this.draft.slice(this.cursor);
			this.cursor = 0;
			this.notifyDraftState();
			this.tui.requestRender();
			return;
		}
		if (data === "\x0b") {
			this.draft = this.draft.slice(0, this.cursor);
			this.notifyDraftState();
			this.tui.requestRender();
			return;
		}
		if (data === "\x17") {
			const before = this.draft.slice(0, this.cursor);
			const nextBefore = before.replace(/\S+\s*$/, "");
			this.draft = `${nextBefore}${this.draft.slice(this.cursor)}`;
			this.cursor = nextBefore.length;
			this.notifyDraftState();
			this.tui.requestRender();
			return;
		}

		let printable = data;
		if (printable.startsWith("\x1b[200~") && printable.endsWith("\x1b[201~")) {
			printable = printable.slice(6, -6);
		}
		if (printable.startsWith("\x1b")) return;
		const sanitized = printable.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
		if (!sanitized) return;

		this.draft = `${this.draft.slice(0, this.cursor)}${sanitized}${this.draft.slice(this.cursor)}`;
		this.cursor += sanitized.length;
		this.notifyDraftState();
		this.tui.requestRender();
	}

	private renderCommittedExchangeLines(ex: BtwExchangeEntry, contentWidth: number): string[] {
		const t = this.theme;
		const lines: string[] = [];
		if (ex.role === "user") {
			const wrapped = wrapMultiline(ex.text, Math.max(6, contentWidth - 2));
			for (let i = 0; i < wrapped.length; i++) {
				const prefix = i === 0 ? t.fg("accent", "> ") : "  ";
				lines.push(`${prefix}${t.fg("text", wrapped[i]!)}`);
			}
			lines.push("");
			return lines;
		}

		if (ex.role === "system_note") {
			for (const wl of wrapMultiline(ex.text, contentWidth)) {
				lines.push(t.fg("dim", wl));
			}
			lines.push("");
			return lines;
		}

		const sep = renderSep(t);
		const metaParts: string[] = [];
		if (ex.role === "debate_round") {
			metaParts.push(t.fg("warning", `R${ex.debateRound ?? 1} ${ex.debateSpeaker ?? ex.model ?? "model"}`));
		} else {
			const displayModel = ex.model
				? formatModelName(ex.provider ?? "", ex.model, this.state.availableProviderCount, "full")
				: "assistant";
			metaParts.push(t.fg("muted", truncateAscii(displayModel, 32)));
		}
		if (ex.cacheHitRatio !== undefined) {
			const pctText = `${Math.round(ex.cacheHitRatio * 100)}%`;
			const ratioTone = cacheHitRatioTone(ex.cacheHitRatio);
			metaParts.push(`${styledIcon(t, ICONS.cacheRead, ratioTone)}${paintTone(t, ratioTone, pctText)}`);
		}
		if (ex.viaSubagentRunId) {
			metaParts.push(`${styledIcon(t, ICONS.subagent, "success")}${t.fg("dim", ex.viaSubagentRunId.slice(0, 8))}`);
		}
		lines.push(metaParts.join(sep));

		if (ex.toolCalls && ex.toolCalls.length > 0) {
			const pillTokens = ex.toolCalls.map((tc) => this.renderToolPill(tc, false));
			lines.push(...wrapStyledTokens(pillTokens, sep, contentWidth));
		}

		for (const wl of wrapMultiline(ex.text, contentWidth)) {
			lines.push(t.fg("text", wl));
		}
		lines.push("");
		return lines;
	}

	private syncCommittedLineIndex(innerWidth: number, contentWidth: number) {
		const threadId = this.state.thread.id;
		const availableProviderCount = this.state.availableProviderCount;
		const exchanges = this.state.thread.exchanges;

		let cache = this.committedLineCache;
		if (
			!cache ||
			cache.threadId !== threadId ||
			cache.innerWidth !== innerWidth ||
			cache.availableProviderCount !== availableProviderCount
		) {
			cache = {
				threadId,
				innerWidth,
				availableProviderCount,
				entries: [],
				prefixSums: [0],
			};
			this.committedLineCache = cache;
		}

		let matchLen = 0;
		const maxCheck = Math.min(cache.entries.length, exchanges.length);
		while (matchLen < maxCheck) {
			const cached = cache.entries[matchLen]!;
			const current = exchanges[matchLen]!;
			if (cached.id !== current.id || cached.ref !== current) break;
			matchLen += 1;
		}

		if (matchLen === exchanges.length && matchLen === cache.entries.length) {
			return cache;
		}

		if (matchLen < cache.entries.length) {
			cache.entries.length = matchLen;
			cache.prefixSums.length = matchLen + 1;
		}

		for (let i = matchLen; i < exchanges.length; i++) {
			const ex = exchanges[i]!;
			const exLines = this.renderCommittedExchangeLines(ex, contentWidth);
			const height = exLines.length;
			cache.entries.push({ id: ex.id, ref: ex, lines: exLines, height });
			cache.prefixSums.push(cache.prefixSums[i]! + height);
		}

		return cache;
	}

	private findFirstVisibleBlock(prefixSums: readonly number[], row: number): number {
		let lo = 0;
		let hi = prefixSums.length - 2;
		while (lo < hi) {
			const mid = (lo + hi + 1) >>> 1;
			if (prefixSums[mid]! <= row) {
				lo = mid;
			} else {
				hi = mid - 1;
			}
		}
		return lo;
	}

	private buildStreamingTailLines(contentWidth: number): string[] {
		if (!this.state.streaming) return [];
		const t = this.theme;
		const streamingLines: string[] = [
			`${styledIcon(t, ICONS.spinner, "accent")}${t.fg("accent", "streaming... (Esc abort)")}`,
		];
		if (this.state.streamingTools.length > 0) {
			const sep = renderSep(t);
			const pillTokens = this.state.streamingTools.map((tc) => this.renderToolPill(tc, true));
			streamingLines.push(...wrapStyledTokens(pillTokens, sep, contentWidth));
		}
		if (this.state.streamingText) {
			for (const wl of wrapMultiline(this.state.streamingText, contentWidth)) {
				streamingLines.push(t.fg("text", wl));
			}
		}
		return streamingLines;
	}

	private buildEmptyTranscriptLines(): string[] {
		const t = this.theme;
		return [
			t.fg("dim", "Read-only BTW sidechain anchored to parent session."),
			t.fg("dim", "Same-model follow-ups reuse the parent prompt cache prefix."),
			t.fg("dim", "Press Esc to close (draft & thread kept); <-/-> on empty prompt cycles BTW history."),
			"",
			t.fg("muted", "Slash Commands:"),
			t.fg("dim", "  /btw:inject [last|summary|all]  stage reply into main editor & close"),
			t.fg("dim", "  /btw:copy [last|summary|all]    copy reply to clipboard"),
			t.fg("dim", "  /btw:promote [agent] [goal]     hand off with full tools via pi-subagents"),
			t.fg("dim", "  /btw:debate [m1,m2] <topic>     multi-model critique"),
			t.fg("dim", "  /btw:list · /btw:search · /btw:name · /btw:sync · /btw:layout · /btw:new"),
		];
	}

	private sliceTranscriptViewport(
		innerWidth: number,
		bodyRows: number,
	): { viewportLines: string[]; totalLines: number; maxScroll: number; top: number } {
		const contentWidth = Math.max(8, innerWidth - 2);

		if (this.state.thread.exchanges.length === 0 && !this.state.streaming) {
			const emptyLines = this.buildEmptyTranscriptLines();
			const totalLines = emptyLines.length;
			const maxScroll = Math.max(0, totalLines - bodyRows);
			const top = this.followEnd ? maxScroll : Math.max(0, Math.min(maxScroll, this.scrollOffset));
			return {
				viewportLines: emptyLines.slice(top, top + bodyRows),
				totalLines,
				maxScroll,
				top,
			};
		}

		const cache = this.syncCommittedLineIndex(innerWidth, contentWidth);
		const committedTotal = cache.prefixSums[cache.entries.length] ?? 0;
		const streamingTailLines = this.buildStreamingTailLines(contentWidth);
		const totalLines = committedTotal + streamingTailLines.length;
		const maxScroll = Math.max(0, totalLines - bodyRows);
		const top = this.followEnd ? maxScroll : Math.max(0, Math.min(maxScroll, this.scrollOffset));
		const startRow = top;
		const endRow = Math.min(totalLines, startRow + bodyRows);

		const viewportLines: string[] = [];
		const committedEnd = Math.min(endRow, committedTotal);
		if (cache.entries.length > 0 && startRow < committedEnd) {
			let blockIdx = this.findFirstVisibleBlock(cache.prefixSums, startRow);
			let cursorRow = startRow;
			while (blockIdx < cache.entries.length && cursorRow < committedEnd) {
				const entry = cache.entries[blockIdx]!;
				const blockStart = cache.prefixSums[blockIdx]!;
				const localStart = Math.max(0, cursorRow - blockStart);
				const localEnd = Math.min(entry.height, committedEnd - blockStart);
				for (let j = localStart; j < localEnd; j++) {
					viewportLines.push(entry.lines[j]!);
				}
				cursorRow = blockStart + localEnd;
				blockIdx += 1;
			}
		}

		if (endRow > committedTotal && streamingTailLines.length > 0) {
			const tailStart = Math.max(0, startRow - committedTotal);
			const tailEnd = Math.min(streamingTailLines.length, endRow - committedTotal);
			for (let j = tailStart; j < tailEnd; j++) {
				viewportLines.push(streamingTailLines[j]!);
			}
		}

		return { viewportLines, totalLines, maxScroll, top };
	}

	private renderToolPill(tc: { name: string; summary?: string; status: string }, streaming: boolean): string {
		const t = this.theme;
		const tag = tc.summary ? `${tc.name}(${tc.summary})` : tc.name;
		if (tc.status === "blocked") {
			const blockedLabel = `${tag} RO`;
			return `${styledIcon(t, ICONS.lock, "amber")}${paintTone(t, "amber", blockedLabel)}`;
		}
		if (streaming && tc.status === "running") {
			const runningLabel = `${tag}...`;
			return `${styledIcon(t, ICONS.tool, "accent")}${t.fg("accent", runningLabel)}`;
		}
		if (tc.status === "error") {
			const errLabel = streaming ? `${tag} err` : tag;
			return `${styledIcon(t, ICONS.failed, "error")}${t.fg("error", errLabel)}`;
		}
		return `${styledIcon(t, ICONS.tool, "dim")}${t.fg("dim", tag)}`;
	}

	private renderCursorSuffix(): string {
		return this.focused ? `${CURSOR_MARKER}${renderFakeCursor(" ")}` : "";
	}

	private formatThreadDrawerItem(
		item: BtwSearchResult,
		selected: boolean,
		active: boolean,
		innerWidth: number,
	): string {
		const t = this.theme;
		let marker = " ";
		if (selected) marker = ">";
		else if (active) marker = "*";

		let badge = "[RO]";
		if (item.summary.mode === "promoted") badge = "[SUB]";
		else if (item.summary.mode === "debate") badge = "[DEB]";

		const title = item.summary.title ?? item.summary.id;
		const life = item.summary.lifecycle === "ephemeral" ? "tmp" : item.summary.lifecycle;
		const leaf = item.summary.anchorLeafId ? `@${item.summary.anchorLeafId.slice(0, 6)}` : "@root";
		const clipped = truncateAscii(
			`${marker} ${title} ${badge} ${life} ${leaf} ${ICONS.sep} ${item.snippet}`,
			Math.max(8, innerWidth),
		);
		if (selected) return t.fg("accent", clipped);
		return active ? t.fg("text", clipped) : t.fg("dim", clipped);
	}

	private buildThreadsDrawerLines(
		innerWidth: number,
		bodyRows: number,
		rowOffset: number,
		contentLeftCol: number,
	): string[] {
		const t = this.theme;
		const scopeBadge = `[${this.drawerAllSessions ? "All" : "Session"}]`;
		const hintRaw = "Tab:scope · ^R:name · ^D:del · Esc:back";
		const headerLeft = `${styledIcon(t, ICONS.rounds, "accent")}${t.fg("text", "Threads")} ${t.fg("dim", scopeBadge)}`;
		const remainingHint = Math.max(0, innerWidth - visibleWidth(headerLeft) - 1);
		const lines: string[] = [
			remainingHint >= 8 ? `${headerLeft} ${t.fg("muted", truncateAscii(hintRaw, remainingHint))}` : headerLeft,
			`${t.fg("muted", "Search: ")}${t.fg("text", this.drawerQuery)}${this.renderCursorSuffix()}`,
			t.fg("borderMuted", "─".repeat(Math.max(4, innerWidth))),
		];

		if (this.drawerResults.length === 0) {
			lines.push(t.fg("dim", "No matching BTW threads."));
			return lines;
		}

		const maxItems = Math.max(1, bodyRows - 3);
		const start = Math.max(
			0,
			Math.min(this.drawerSelectedIdx - Math.floor(maxItems / 2), Math.max(0, this.drawerResults.length - maxItems)),
		);
		const end = Math.min(this.drawerResults.length, start + maxItems);
		for (let i = start; i < end; i++) {
			const item = this.drawerResults[i]!;
			this.hitRegions.push({
				row: rowOffset + lines.length,
				x0: contentLeftCol,
				x1: contentLeftCol + innerWidth,
				action: "select_thread",
				arg: item.summary.id,
			});
			lines.push(
				this.formatThreadDrawerItem(
					item,
					i === this.drawerSelectedIdx,
					item.summary.id === this.state.thread.id,
					innerWidth,
				),
			);
		}

		return lines;
	}

	/**
	 * Build the single compact footer line matching `pi-statusline` Design Tokens,
	 * Progressive Disclosure (zero idle `$0.0000` / `0t`), and Exception-Only model display.
	 */
	private buildFooterLine(innerWidth: number): string {
		const t = this.theme;
		const sep = renderSep(t);
		const u = this.state.thread.localUsage;
		const tokTotal = totalUsageTokens(u);
		const hasActivity = u.turns > 0 || tokTotal > 0 || u.cost > 0;

		const leftParts: string[] = [];
		if (this.state.statusMessage) {
			leftParts.push(`${styledIcon(t, ICONS.progress, "amber")}${paintTone(t, "amber", this.state.statusMessage)}`);
		} else {
			if (this.state.thread.modelOverride && !this.state.sameModelCache) {
				const modelText = formatModelName(
					this.state.modelProvider,
					this.state.modelId,
					this.state.availableProviderCount,
					"compact",
				);
				leftParts.push(`${styledIcon(t, ICONS.model, "accent")}${t.fg("text", modelText)}`);
			}
			const modeText =
				this.state.thread.mode === "promoted"
					? `${styledIcon(t, ICONS.subagent, "success")}${t.fg("success", `sub:${(this.state.thread.promotedRunId ?? "run").slice(0, 6)}`)}`
					: this.state.thread.mode === "debate"
						? `${styledIcon(t, ICONS.rounds, "amber")}${paintTone(t, "amber", "debate")}`
						: `${styledIcon(t, ICONS.lock, "accent")}${t.fg("muted", "read-only")}`;
			leftParts.push(modeText);

			if (this.state.thread.lastCacheHitRatio !== undefined) {
				const pct = Math.round(this.state.thread.lastCacheHitRatio * 100);
				const tone = cacheHitRatioTone(this.state.thread.lastCacheHitRatio);
				leftParts.push(`${styledIcon(t, ICONS.cacheRead, tone)}${paintTone(t, tone, `${pct}%`)}`);
			} else if (this.state.sameModelCache) {
				leftParts.push(`${styledIcon(t, ICONS.cacheRead, "dim")}${t.fg("dim", "prefix ready")}`);
			} else {
				leftParts.push(`${styledIcon(t, ICONS.cacheRead, "amber")}${paintTone(t, "amber", "cold xmodel")}`);
			}
		}

		const telemetryParts: string[] = [];
		if (this.state.compacting) {
			telemetryParts.push(`${styledIcon(t, ICONS.autoCompact, "amber")}${paintTone(t, "amber", "compacting...")}`);
		}
		if (this.state.retryState) {
			const delaySec = Math.max(1, Math.ceil(this.state.retryState.delayMs / 1000));
			const retryLabel = `retry ${this.state.retryState.attempt}/${this.state.retryState.maxAttempts} (${delaySec}s)`;
			telemetryParts.push(`${styledIcon(t, ICONS.reset, "amber")}${paintTone(t, "amber", retryLabel)}`);
		}
		if ((this.state.queuedCount ?? 0) > 0) {
			telemetryParts.push(
				`${styledIcon(t, ICONS.queued, "accent")}${t.fg("accent", `queued ${this.state.queuedCount}`)}`,
			);
		}

		let left: string;
		if (telemetryParts.length === 0) {
			left = leftParts.join(sep);
		} else {
			const keptBase = [...leftParts];
			while (keptBase.length > 0 && visibleWidth([...keptBase, ...telemetryParts].join(sep)) > innerWidth) {
				keptBase.pop();
			}
			left = [...keptBase, ...telemetryParts].join(sep);
		}

		let right = "";
		if (hasActivity) {
			const rightParts: string[] = [];
			if (tokTotal > 0) {
				rightParts.push(`${styledIcon(t, ICONS.sessionTotal, "dim")}${t.fg("text", formatCompactNumber(tokTotal))}`);
			}
			if (u.turns > 0) {
				rightParts.push(`${styledIcon(t, ICONS.rounds, "dim")}${t.fg("muted", `${u.turns}t`)}`);
			}
			if (u.cost > 0) {
				rightParts.push(paintTone(t, costTone(u.cost, "round"), formatCost(u.cost)));
			}
			right = rightParts.join(sep);
		} else {
			right = t.fg("dim", this.state.streaming ? "Esc abort" : "Esc close · /btw:* commands");
		}

		if (right && visibleWidth(left) + 2 + visibleWidth(right) <= innerWidth) {
			const gap = innerWidth - visibleWidth(left) - visibleWidth(right);
			return `${left}${" ".repeat(gap)}${right}`;
		}
		if (!hasActivity && visibleWidth(left) + 2 + 9 <= innerWidth) {
			const shortHint = t.fg("dim", "Esc close");
			if (visibleWidth(left) + 2 + visibleWidth(shortHint) <= innerWidth) {
				const gap = innerWidth - visibleWidth(left) - visibleWidth(shortHint);
				return `${left}${" ".repeat(gap)}${shortHint}`;
			}
		}
		return left;
	}

	render(width: number): string[] {
		const t = this.theme;
		const sep = renderSep(t);
		const safeWidth = Math.max(24, width);
		const termCols = Math.max(24, this.tui.terminal.columns || safeWidth);
		const termHeight = Math.max(12, this.tui.terminal.rows || 32);
		const isFull = this.state.layoutMode === "full";

		// Keep overlay geometry synchronized on terminal resize
		this.syncOverlayGeometry();
		const targetHeight = isFull ? termHeight : computeCenteredModalGeometry(termCols, termHeight).height;
		this.hitRegions = [];

		const frameColor: "accent" | "borderMuted" = this.focused ? "accent" : "borderMuted";
		// 1-col Clear Gutter halo outside the rounded box so underlying background text never touches the frame
		const useHalo = !isFull && safeWidth >= 40;
		const halo = useHalo ? " " : "";
		const boxWidth = useHalo ? safeWidth - 2 : safeWidth;
		const leftBorder = isFull ? " " : `${halo}${t.fg(frameColor, "│ ")}`;
		const rightBorder = isFull ? " " : `${t.fg(frameColor, " │")}${halo}`;
		const leftCols = isFull ? 1 : useHalo ? 3 : 2;
		const rightCols = isFull ? 1 : useHalo ? 3 : 2;
		const innerWidth = Math.max(12, safeWidth - leftCols - rightCols);

		const frameLine = (content: string): string => {
			const padded = padToWidth(content, innerWidth);
			return `${leftBorder}${padded}${rightBorder}`;
		};

		const rule = (tone: "borderMuted" | "accent" = "borderMuted"): string => {
			if (isFull) {
				return t.fg(tone, "─".repeat(safeWidth));
			}
			const edge = t.fg(frameColor, "├");
			const rightEdge = t.fg(frameColor, "┤");
			return `${halo}${edge}${t.fg(tone, "─".repeat(Math.max(1, boxWidth - 2)))}${rightEdge}${halo}`;
		};

		const out: string[] = [];

		if (!isFull) {
			out.push(`${halo}${t.fg(frameColor, `╭${"─".repeat(Math.max(1, boxWidth - 2))}╮`)}${halo}`);
		}

		// Header Row 1: Shared Nerd Font icon + BTW + Mode + Thread Title ... [Threads] [Max|Center] [Hide]
		const row1Idx = out.length;
		const titleRaw =
			this.state.thread.title ?? (this.state.thread.lifecycle === "ephemeral" ? "ephemeral" : this.state.thread.id);
		const modePill =
			this.state.thread.mode === "promoted"
				? t.fg("success", `[SUB:${(this.state.thread.promotedRunId ?? "run").slice(0, 6)}]`)
				: this.state.thread.mode === "debate"
					? paintTone(t, "amber", "[DEBATE]")
					: t.fg("accent", "[RO]");

		const leadIcon = styledIcon(t, ICONS.rounds, this.focused ? "accent" : "dim");
		const leftPrefix1 = `${leadIcon}${t.fg(this.focused ? "text" : "muted", "BTW")} ${modePill} `;

		const baseRightPills1: Array<{ label: string; action: string; color: "muted" | "dim"; pagerMid?: string }> = [
			{ label: "[Threads]", action: "threads", color: "muted" },
			{ label: isFull ? "[Center]" : "[Max]", action: "layout", color: "dim" },
			{ label: "[x]", action: "close", color: "dim" },
		];
		const baseRightPlainLen = baseRightPills1.map((p) => p.label).join(" ").length;
		const threadTotal = this.state.sessionThreadCount ?? 0;
		const threadIdx = Math.min(Math.max(1, this.state.sessionThreadIndex ?? 1), Math.max(1, threadTotal));
		const rightPills1 = [...baseRightPills1];
		if (threadTotal > 1) {
			const pagerMid = `${threadIdx}/${threadTotal}`;
			const pagerLabel = `[< ${pagerMid} >]`;
			if (innerWidth >= visibleWidth(leftPrefix1) + 8 + baseRightPlainLen + pagerLabel.length + 1) {
				rightPills1.unshift({ label: pagerLabel, action: "pager", color: "muted", pagerMid });
			}
		}

		const rightText1Plain = rightPills1.map((p) => p.label).join(" ");
		const leftBudget1 = Math.max(8, innerWidth - rightText1Plain.length - 1);
		const titleBudget = Math.max(4, leftBudget1 - visibleWidth(leftPrefix1));
		const leftHeader1 = `${leftPrefix1}${t.fg("text", truncateAscii(titleRaw, titleBudget))}`;

		const rightStartCol1 = leftCols + Math.max(visibleWidth(leftHeader1) + 1, innerWidth - rightText1Plain.length);
		let pillCol = rightStartCol1;
		const rightHeader1Parts: string[] = [];
		for (const pill of rightPills1) {
			if (pill.action === "pager" && pill.pagerMid) {
				const prevEnd = pillCol + 3;
				const midEnd = prevEnd + pill.pagerMid.length;
				this.hitRegions.push(
					{ row: row1Idx, x0: pillCol, x1: prevEnd, action: "prev_thread" },
					{ row: row1Idx, x0: prevEnd, x1: midEnd, action: "threads" },
					{ row: row1Idx, x0: midEnd, x1: pillCol + pill.label.length, action: "next_thread" },
				);
			} else {
				this.hitRegions.push({ row: row1Idx, x0: pillCol, x1: pillCol + pill.label.length, action: pill.action });
			}
			rightHeader1Parts.push(t.fg(pill.color, pill.label));
			pillCol += pill.label.length + 1;
		}
		const gap1 = Math.max(1, innerWidth - visibleWidth(leftHeader1) - rightText1Plain.length);
		out.push(frameLine(`${leftHeader1}${" ".repeat(gap1)}${rightHeader1Parts.join(" ")}`));

		// Header Row 2: Anchor + Cache Warmth + Drift ... [Inject] [Copy] [Promote] [Debate]
		const row2Idx = out.length;
		const leafLabel = this.state.thread.anchor.anchorLeafId
			? `@${this.state.thread.anchor.anchorLeafId.slice(0, 6)}`
			: "@root";
		const leftPieces2: string[] = [`${styledIcon(t, ICONS.branch, "dim")}${t.fg("dim", leafLabel)}`];

		const warmTone = this.state.parentCache.state === "warm" ? "dim" : "amber";
		leftPieces2.push(`${styledIcon(t, ICONS.clock, warmTone)}${paintTone(t, warmTone, this.state.parentCache.label)}`);

		const isCrossSessionRecovery =
			this.state.recoveryMode === "cross_session" || this.state.recoveryMode === "orphan_parent";
		if (this.state.drift.state === "drifted") {
			const driftPlain = `[+${this.state.drift.driftTurns} sync]`;
			const driftX = leftCols + visibleWidth(leftPieces2.join(sep)) + visibleWidth(sep);
			this.hitRegions.push({ row: row2Idx, x0: driftX, x1: driftX + driftPlain.length, action: "sync" });
			leftPieces2.push(paintTone(t, "amber", driftPlain));
		} else if (this.state.drift.state === "compacted") {
			const driftPlain = "[compacted]";
			const driftX = leftCols + visibleWidth(leftPieces2.join(sep)) + visibleWidth(sep);
			this.hitRegions.push({ row: row2Idx, x0: driftX, x1: driftX + driftPlain.length, action: "sync" });
			leftPieces2.push(paintTone(t, "amber", driftPlain));
		} else if (this.state.drift.state === "orphaned" && !isCrossSessionRecovery) {
			const driftPlain = "[orphaned]";
			const driftX = leftCols + visibleWidth(leftPieces2.join(sep)) + visibleWidth(sep);
			this.hitRegions.push({ row: row2Idx, x0: driftX, x1: driftX + driftPlain.length, action: "sync" });
			leftPieces2.push(t.fg("error", driftPlain));
		}

		if (isCrossSessionRecovery) {
			const fullLabel =
				this.state.recoveryMode === "orphan_parent" ? "[parent missing · /btw:refork]" : "[x-session · /btw:refork]";
			const shortLabel = this.state.recoveryMode === "orphan_parent" ? "[parent missing]" : "[x-session]";
			const baseW = visibleWidth(leftPieces2.join(sep)) + visibleWidth(sep);
			const badgePlain = baseW + fullLabel.length <= innerWidth ? fullLabel : shortLabel;
			const badgeX = leftCols + baseW;
			this.hitRegions.push({ row: row2Idx, x0: badgeX, x1: badgeX + badgePlain.length, action: "sync" });
			leftPieces2.push(paintTone(t, "amber", badgePlain));
		}

		if (this.state.drift.parentTouchedFiles.length > 0) {
			leftPieces2.push(
				`${styledIcon(t, ICONS.unstaged, "amber")}${paintTone(t, "amber", `${this.state.drift.parentTouchedFiles.length}f`)}`,
			);
		}

		const actionPills2: Array<{ label: string; action: string }> = [
			{ label: "[Inject]", action: "inject" },
			{ label: "[Copy]", action: "copy" },
			{ label: "[Promote]", action: "promote" },
			{ label: "[Debate]", action: "debate" },
		];
		const leftHeader2 = leftPieces2.join(sep);
		// Fit as many action pills as comfortably fit on Row 2
		const fittedPills = [...actionPills2];
		while (fittedPills.length > 0) {
			const plain = fittedPills.map((p) => p.label).join(" ");
			if (visibleWidth(leftHeader2) + 1 + plain.length <= innerWidth) break;
			fittedPills.pop();
		}
		if (fittedPills.length > 0) {
			const rightText2Plain = fittedPills.map((p) => p.label).join(" ");
			const rightStartCol2 = leftCols + Math.max(visibleWidth(leftHeader2) + 1, innerWidth - rightText2Plain.length);
			let c2 = rightStartCol2;
			const parts2: string[] = [];
			for (const pill of fittedPills) {
				this.hitRegions.push({ row: row2Idx, x0: c2, x1: c2 + pill.label.length, action: pill.action });
				parts2.push(t.fg("muted", pill.label));
				c2 += pill.label.length + 1;
			}
			const gap2 = Math.max(1, innerWidth - visibleWidth(leftHeader2) - rightText2Plain.length);
			out.push(frameLine(`${leftHeader2}${" ".repeat(gap2)}${parts2.join(" ")}`));
		} else {
			out.push(frameLine(leftHeader2));
		}

		out.push(rule("borderMuted"));

		// Reserve bottom chrome: composer top rule + input + composer bottom rule (3) + footer (1) + bottom border (0|1)
		const bottomReserved = (isFull ? 0 : 1) + 3 + 1;
		const bodyRows = Math.max(3, targetHeight - out.length - bottomReserved);
		this.lastViewportRows = bodyRows;

		if (this.panelMode === "threads") {
			const drawerLines = this.buildThreadsDrawerLines(innerWidth, bodyRows, out.length, leftCols);
			for (let r = 0; r < bodyRows; r++) {
				out.push(frameLine(drawerLines[r] ?? ""));
			}
		} else if (this.panelMode === "rename") {
			out.push(
				frameLine(t.fg("accent", "Rename thread (Enter to save, Esc to cancel):")),
				frameLine(`${t.fg("text", this.renameDraft)}${this.renderCursorSuffix()}`),
			);
			for (let r = 2; r < bodyRows; r++) out.push(frameLine(""));
		} else {
			const { viewportLines, totalLines, maxScroll, top } = this.sliceTranscriptViewport(innerWidth, bodyRows);
			this.lastTranscriptTotal = totalLines;
			this.scrollOffset = top;

			const needsScrollbar = totalLines > bodyRows;
			const thumbHeight = needsScrollbar ? Math.max(1, Math.round((bodyRows / totalLines) * bodyRows)) : 0;
			const thumbTop =
				needsScrollbar && maxScroll > 0 ? Math.round((top / maxScroll) * Math.max(0, bodyRows - thumbHeight)) : 0;

			for (let r = 0; r < bodyRows; r++) {
				const lineText = viewportLines[r] ?? "";
				if (needsScrollbar) {
					const bar = r >= thumbTop && r < thumbTop + thumbHeight ? t.fg("accent", "┃") : t.fg("borderMuted", "│");
					const bodyPart = padToWidth(lineText, Math.max(1, innerWidth - 1));
					out.push(frameLine(`${bodyPart}${bar}`));
				} else {
					out.push(frameLine(lineText));
				}
			}

			if (!this.followEnd && maxScroll > 0 && bodyRows > 0) {
				const jumpRow = out.length - 1;
				const jumpLabel = "[v Jump to latest]";
				const lastIdx = bodyRows - 1;
				const bar =
					lastIdx >= thumbTop && lastIdx < thumbTop + thumbHeight ? t.fg("accent", "┃") : t.fg("borderMuted", "│");
				const baseWidth = Math.max(0, innerWidth - jumpLabel.length - 2);
				const jumpX = leftCols + (baseWidth > 0 ? baseWidth + 1 : 0);
				this.hitRegions.push({ row: jumpRow, x0: jumpX, x1: jumpX + jumpLabel.length, action: "jump_latest" });
				if (baseWidth > 0) {
					const base = padToWidth(viewportLines[lastIdx] ?? "", baseWidth);
					out[jumpRow] = frameLine(`${base} ${t.fg("accent", jumpLabel)}${bar}`);
				} else {
					const clippedJump = padToWidth(t.fg("accent", jumpLabel), Math.max(1, innerWidth - 1));
					out[jumpRow] = frameLine(`${clippedJump}${bar}`);
				}
			}
		}

		// Composer top rule
		out.push(rule(frameColor));

		// Composer input row (with hardware CURSOR_MARKER + fake cursor + 1-col breathing gap before placeholder)
		const promptPrefix = this.state.thread.mode === "promoted" ? t.fg("success", "sub> ") : t.fg("accent", "btw> ");
		const prefixCols = visibleWidth(promptPrefix);
		const inputBudget = Math.max(4, innerWidth - prefixCols);

		const beforeCursor = this.draft.slice(0, this.cursor).replace(/\n/g, " ↵ ");
		const afterCursor = this.draft.slice(this.cursor).replace(/\n/g, " ↵ ");

		const composerFocused = this.focused && this.panelMode === "chat";
		let renderedInput: string;
		if (this.draft.length === 0) {
			const hasSiblingThreads = (this.state.sessionThreadCount ?? 0) > 1;
			const placeholder =
				this.state.thread.mode === "promoted"
					? hasSiblingThreads
						? "Steer promoted subagent (<-/-> switch threads)..."
						: "Steer promoted subagent..."
					: hasSiblingThreads
						? "Ask a read-only follow-up (<-/-> switch threads, Esc close, /btw:*)..."
						: "Ask a read-only follow-up (Esc close, /btw:* commands)...";
			renderedInput = composerFocused
				? `${CURSOR_MARKER}${renderFakeCursor(" ")} ${t.fg("dim", truncateAscii(placeholder, Math.max(1, inputBudget - 2)))}`
				: t.fg("dim", truncateAscii(placeholder, inputBudget));
		} else {
			const beforeWidth = visibleWidth(beforeCursor);
			let visibleBefore = beforeCursor;
			if (beforeWidth >= inputBudget - 2) {
				visibleBefore = sliceByColumn(beforeCursor, beforeWidth - (inputBudget - 3), inputBudget - 3, true);
			}
			const remCols = Math.max(0, inputBudget - visibleWidth(visibleBefore) - (composerFocused ? 1 : 0));
			const cursorChar = afterCursor.length > 0 ? sliceByColumn(afterCursor, 0, 1, true) : " ";
			const restAfter = afterCursor.length > 0 ? afterCursor.slice(cursorChar.length) : "";
			const visibleAfter = remCols > 0 ? sliceByColumn(restAfter, 0, remCols, true) : "";
			renderedInput = composerFocused
				? `${t.fg("text", visibleBefore)}${CURSOR_MARKER}${renderFakeCursor(cursorChar)}${t.fg("text", visibleAfter)}`
				: `${t.fg("text", visibleBefore)}${t.fg("text", sliceByColumn(afterCursor, 0, Math.max(0, inputBudget - visibleWidth(visibleBefore)), true))}`;
		}
		out.push(frameLine(`${promptPrefix}${renderedInput}`));

		// Composer bottom rule
		out.push(rule(frameColor));

		// Single compact footer line using shared Design Tokens
		out.push(frameLine(this.buildFooterLine(innerWidth)));

		if (!isFull) {
			out.push(`${halo}${t.fg(frameColor, `╰${"─".repeat(Math.max(1, boxWidth - 2))}╯`)}${halo}`);
		}

		return out;
	}
}
