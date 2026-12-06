import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	CURSOR_MARKER,
	type Focusable,
	type OverlayHandle,
	type OverlayOptions,
	renderFakeCursor,
	sliceByColumn,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { BtwViewportPayload } from "../shared/btw-protocol.ts";
import { formatCompactNumber, formatCost, formatModelName, totalUsageTokens } from "../shared/format.ts";
import { cacheHitRatioTone, costTone, ICONS, iconGap, paintTone, renderSep } from "../shared/icons.ts";
import type { ParentCacheWarmthStatus } from "./session-runtime.ts";
import {
	type BtwConfig,
	type BtwDriftStatus,
	type BtwLayoutMode,
	type BtwSearchResult,
	type BtwThreadRecord,
	type BtwToolActivity,
	truncateAscii,
} from "./types.ts";

export interface BtwWorkspaceCallbacks {
	onSubmit: (text: string) => void;
	onAbort: () => void;
	onClose: () => void;
	onFocusToggle: () => void;
	onLayoutCycle: () => void;
	onPromote: () => void;
	onDebatePrompt: () => void;
	onSyncDrift: () => void;
	onInject: () => void;
	onNewThread: () => void;
	onSelectThread: (threadId: string) => void;
	onRenameThread: (threadId: string, newTitle: string) => void;
	onDeleteThread: (threadId: string) => void;
	onViewportChange?: (viewport: BtwViewportPayload) => void;
	searchThreads: (query: string, allSessions: boolean) => BtwSearchResult[];
}

export interface BtwWorkspaceViewState {
	thread: BtwThreadRecord;
	drift: BtwDriftStatus;
	parentCache: ParentCacheWarmthStatus;
	streaming: boolean;
	streamingText: string;
	streamingTools: readonly BtwToolActivity[];
	statusMessage?: string;
	layoutMode: BtwLayoutMode;
	splitWidthPercent: number;
	modelProvider: string;
	modelId: string;
	availableProviderCount: number;
	sameModelCache: boolean;
	/** Synchronized row count of main `pi-statusline` footer for horizontal baseline alignment. */
	syncedFooterRows?: number;
}

interface HitRegion {
	row: number;
	x0: number;
	x1: number;
	action: string;
	arg?: string;
}

const MIN_SPLIT_PCT = 28;
const MAX_SPLIT_PCT = 75;
const MIN_SPLIT_COLS = 36;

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

export function resolveEffectiveLayout(
	requested: BtwLayoutMode,
	termWidth: number,
	minSplitTerminalWidth: number,
): BtwLayoutMode {
	if (requested === "split" && termWidth < minSplitTerminalWidth) {
		return "float";
	}
	return requested;
}

/** Exact occluded right-edge columns matching `pi-tui`'s `parseSizeValue("${pct}%", termWidth)` + `minWidth`. */
export function computeSplitOccludedCols(
	mode: BtwLayoutMode,
	splitWidthPercent: number,
	termWidth: number,
	minSplitTerminalWidth: number,
): number {
	const effective = resolveEffectiveLayout(mode, termWidth, minSplitTerminalWidth);
	if (effective !== "split" || termWidth <= 0) return 0;
	const pct = Math.max(MIN_SPLIT_PCT, Math.min(MAX_SPLIT_PCT, Math.round(splitWidthPercent)));
	const raw = Math.floor((termWidth * pct) / 100);
	return Math.max(1, Math.min(termWidth, Math.max(MIN_SPLIT_COLS, raw)));
}

/**
 * Compute mutable `OverlayOptions` for Pi 1.8.0 `TuiAltScreen` / `TuiBase`.
 */
export function applyOverlayLayoutOptions(
	target: OverlayOptions,
	mode: BtwLayoutMode,
	splitWidthPercent: number,
	termWidth: number,
	minSplitTerminalWidth: number,
): void {
	const effective = resolveEffectiveLayout(mode, termWidth, minSplitTerminalWidth);
	target.nonCapturing = true;

	if (effective === "split") {
		const pct = Math.max(MIN_SPLIT_PCT, Math.min(MAX_SPLIT_PCT, Math.round(splitWidthPercent)));
		target.anchor = "top-right";
		target.width = `${pct}%`;
		target.minWidth = MIN_SPLIT_COLS;
		target.maxHeight = "100%";
		target.row = 0;
		target.col = undefined;
		target.margin = { top: 0, right: 0, bottom: 0, left: 0 };
		return;
	}

	if (effective === "full") {
		target.anchor = "top-left";
		target.width = "100%";
		target.minWidth = 24;
		target.maxHeight = "100%";
		target.row = 0;
		target.col = 0;
		target.margin = { top: 0, right: 0, bottom: 0, left: 0 };
		return;
	}

	target.anchor = "top-center";
	target.width = "82%";
	target.minWidth = 34;
	target.maxHeight = "68%";
	target.row = undefined;
	target.col = undefined;
	target.margin = { top: 1, right: 2, bottom: 1, left: 2 };
}

function styledIcon(theme: Theme, icon: string, color: Parameters<typeof paintTone>[1]): string {
	return `${paintTone(theme, color, icon)}${iconGap(icon)}`;
}

/**
 * Dual-Workspace Fullscreen & Adaptive TUI Pane for `pi-btw`.
 *
 * Shares the exact Design Tokens (`extensions/shared/icons.ts` + `format.ts`) with `pi-statusline`:
 * - Uniform regular weight (zero bold SGR) & calibrated Nerd Font icon spacing
 * - Pure ASCII `...` truncation & middle-dot (`·`) separators
 * - Progressive disclosure & exception-only model display (no duplicate global chrome)
 * - Baseline-aligned composer dock matching main `pi-statusline` footer height
 * - Broadcasts Safe Area `occludedRightCols` in `split` mode so `pi-statusline` shrinks cleanly
 */
export class BtwWorkspacePane implements Component, Focusable {
	focused = false;
	capturesViewportInput = true;

	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly config: BtwConfig;
	private readonly callbacks: BtwWorkspaceCallbacks;
	private readonly overlayOptions: OverlayOptions;
	private overlayHandle: OverlayHandle | undefined;

	private state: BtwWorkspaceViewState;
	private draft = "";
	private cursor = 0;
	private scrollOffset = 0;
	private followEnd = true;
	private lastViewportRows = 12;
	private lastTranscriptTotal = 0;
	private hitRegions: HitRegion[] = [];
	private draggingDivider = false;
	private lastEmittedViewportKey = "";

	private panelMode: "chat" | "threads" | "search" | "rename" = "chat";
	private drawerQuery = "";
	private drawerAllSessions = false;
	private drawerSelectedIdx = 0;
	private drawerResults: BtwSearchResult[] = [];
	private transcriptSearchQuery = "";
	private renameTargetId: string | undefined;
	private renameDraft = "";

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
		this.config = options.config;
		this.overlayOptions = options.overlayOptions;
		this.state = options.initialState;
		this.callbacks = options.callbacks;
	}

	attachHandle(handle: OverlayHandle): void {
		this.overlayHandle = handle;
		this.emitViewportState();
	}

	getHandle(): OverlayHandle | undefined {
		return this.overlayHandle;
	}

	setState(next: BtwWorkspaceViewState): void {
		const threadChanged = next.thread.id !== this.state.thread.id;
		this.state = next;
		if (threadChanged) {
			this.followEnd = true;
			this.scrollOffset = 0;
			if (this.panelMode === "threads" || this.panelMode === "rename") {
				this.panelMode = "chat";
			}
		}
		this.syncOverlayGeometry();
		this.tui.requestRender();
	}

	getState(): BtwWorkspaceViewState {
		return this.state;
	}

	setDraft(text: string): void {
		this.draft = text;
		this.cursor = text.length;
		this.tui.requestRender();
	}

	getDraft(): string {
		return this.draft;
	}

	openThreadsDrawer(query = "", allSessions = false): void {
		this.panelMode = "threads";
		this.drawerQuery = query;
		this.drawerAllSessions = allSessions;
		this.drawerSelectedIdx = 0;
		this.refreshDrawerResults();
		this.tui.requestRender();
	}

	openSearchBar(): void {
		this.panelMode = "search";
		this.tui.requestRender();
	}

	getCurrentViewportPayload(): BtwViewportPayload {
		const termWidth = this.tui.terminal.columns || 120;
		const hidden = this.overlayHandle?.isHidden() === true;
		if (hidden) {
			return { version: 1, open: false, mode: "closed", occludedRightCols: 0, terminalCols: termWidth };
		}
		const effective = resolveEffectiveLayout(this.state.layoutMode, termWidth, this.config.minSplitTerminalWidth);
		const occludedRightCols = computeSplitOccludedCols(
			this.state.layoutMode,
			this.state.splitWidthPercent,
			termWidth,
			this.config.minSplitTerminalWidth,
		);
		return {
			version: 1,
			open: true,
			mode: effective,
			occludedRightCols,
			terminalCols: termWidth,
		};
	}

	emitViewportState(force = false): void {
		const payload = this.getCurrentViewportPayload();
		const key = `${payload.open}|${payload.mode}|${payload.occludedRightCols}|${payload.terminalCols}`;
		if (!force && key === this.lastEmittedViewportKey) return;
		this.lastEmittedViewportKey = key;
		this.callbacks.onViewportChange?.(payload);
	}

	syncOverlayGeometry(): void {
		const termWidth = this.tui.terminal.columns || 120;
		applyOverlayLayoutOptions(
			this.overlayOptions,
			this.state.layoutMode,
			this.state.splitWidthPercent,
			termWidth,
			this.config.minSplitTerminalWidth,
		);
		this.emitViewportState();
	}

	private effectiveLayout(): BtwLayoutMode {
		const termWidth = this.tui.terminal.columns || 120;
		return resolveEffectiveLayout(this.state.layoutMode, termWidth, this.config.minSplitTerminalWidth);
	}

	private refreshDrawerResults(): void {
		this.drawerResults = this.callbacks.searchThreads(this.drawerQuery, this.drawerAllSessions);
		if (this.drawerSelectedIdx >= this.drawerResults.length) {
			this.drawerSelectedIdx = Math.max(0, this.drawerResults.length - 1);
		}
	}

	private scrollTranscriptBy(delta: number): void {
		const maxScroll = Math.max(0, this.lastTranscriptTotal - this.lastViewportRows);
		if (maxScroll === 0) {
			this.scrollOffset = 0;
			this.followEnd = true;
			return;
		}
		const base = this.followEnd ? maxScroll : this.scrollOffset;
		const next = Math.max(0, Math.min(maxScroll, base + delta));
		this.scrollOffset = next;
		this.followEnd = next >= maxScroll;
	}

	private jumpToLatest(): void {
		this.followEnd = true;
		this.scrollOffset = Math.max(0, this.lastTranscriptTotal - this.lastViewportRows);
	}

	invalidate(): void {
		// Recomputed cleanly on render
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const effective = this.effectiveLayout();

		if (this.draggingDivider) {
			if (event.type === "drag" || event.type === "move") {
				const termWidth = Math.max(40, this.tui.terminal.columns || 120);
				const desiredWidth = Math.max(24, termWidth - event.screenX);
				const pct = Math.max(MIN_SPLIT_PCT, Math.min(MAX_SPLIT_PCT, Math.round((desiredWidth / termWidth) * 100)));
				if (pct !== this.state.splitWidthPercent) {
					this.state = { ...this.state, splitWidthPercent: pct };
					this.syncOverlayGeometry();
					return { handled: true, capture: true, render: true };
				}
				return { handled: true, capture: true, render: false };
			}
			if (event.type === "release") {
				this.draggingDivider = false;
				return { handled: true, capture: false, render: true };
			}
		}

		// Wheel scrolls ONLY BTW transcript — never steals keyboard focus, never leaks to main
		if (event.type === "wheel") {
			const delta = event.wheelDelta ?? 0;
			if (delta !== 0) {
				if (this.panelMode === "threads") {
					if (this.drawerResults.length > 0) {
						const step = delta > 0 ? 1 : -1;
						this.drawerSelectedIdx = Math.max(0, Math.min(this.drawerResults.length - 1, this.drawerSelectedIdx + step));
					}
				} else {
					this.scrollTranscriptBy(delta);
				}
			}
			return { handled: true, render: true };
		}

		if (event.type === "press" && event.button === "left" && effective === "split" && event.x <= 1) {
			this.draggingDivider = true;
			return { handled: true, capture: true, render: true };
		}

		if (event.type === "click" && event.button === "left") {
			const hit = this.hitRegions.find((r) => r.row === event.y && event.x >= r.x0 && event.x < r.x1);
			if (hit) {
				this.executeHitAction(hit);
				return { handled: true, focus: hit.action !== "close", render: true };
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
			case "jump_latest":
				this.jumpToLatest();
				break;
		}
	}

	handleInput(data: string): void {
		if (!data) return;

		if (this.matchesFocusShortcut(data)) {
			this.callbacks.onFocusToggle();
			return;
		}

		if (this.matchesLayoutShortcut(data)) {
			this.callbacks.onLayoutCycle();
			return;
		}

		if (data === "\x1b[" || data === "\x1b[91;3u") {
			this.nudgeSplitWidth(-4);
			return;
		}
		if (data === "\x1b]" || data === "\x1b[93;3u") {
			this.nudgeSplitWidth(4);
			return;
		}

		if (data === "\x1b" || data === "\x1b[27u") {
			if (this.state.streaming) {
				this.callbacks.onAbort();
				return;
			}
			if (this.panelMode !== "chat") {
				this.panelMode = "chat";
				this.tui.requestRender();
				return;
			}
			this.callbacks.onClose();
			return;
		}

		if (data === "\x03") {
			if (this.state.streaming) {
				this.callbacks.onAbort();
			} else if (this.draft.length > 0) {
				this.draft = "";
				this.cursor = 0;
				this.tui.requestRender();
			} else {
				this.callbacks.onClose();
			}
			return;
		}

		if (data === "\x06") {
			this.panelMode = this.panelMode === "search" ? "chat" : "search";
			this.tui.requestRender();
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
		if (this.panelMode === "search") {
			this.handleTranscriptSearchInput(data);
			return;
		}

		if (data === "\x1b[5~") {
			this.scrollTranscriptBy(-Math.max(3, this.lastViewportRows - 2));
			this.tui.requestRender();
			return;
		}
		if (data === "\x1b[6~") {
			this.scrollTranscriptBy(Math.max(3, this.lastViewportRows - 2));
			this.tui.requestRender();
			return;
		}
		if (data === "\x1b[1;2A" || (data === "\x1b[A" && this.draft.length === 0)) {
			this.scrollTranscriptBy(-2);
			this.tui.requestRender();
			return;
		}
		if (data === "\x1b[1;2B" || (data === "\x1b[B" && this.draft.length === 0)) {
			this.scrollTranscriptBy(2);
			this.tui.requestRender();
			return;
		}

		this.handleComposerInput(data);
	}

	private matchesFocusShortcut(data: string): boolean {
		if (data === "\x1b/" || data === "\x1b[47;3u") return this.config.focusShortcuts.includes("alt+/");
		if (data === "\x1b\x02" || data === "\x1b[98;7u") return this.config.focusShortcuts.includes("ctrl+alt+b");
		if (data === "\x1b\x17" || data === "\x1b[119;7u") return this.config.focusShortcuts.includes("ctrl+alt+w");
		return false;
	}

	private matchesLayoutShortcut(data: string): boolean {
		if (data === "\x1bw" || data === "\x1b[119;3u") return this.config.layoutShortcuts.includes("alt+w");
		if (data === "\x1bM" || data === "\x1b[77;4u" || data === "\x1b[109;4u") {
			return this.config.layoutShortcuts.includes("alt+shift+m");
		}
		return false;
	}

	private nudgeSplitWidth(deltaPct: number): void {
		if (this.effectiveLayout() !== "split") return;
		const next = Math.max(MIN_SPLIT_PCT, Math.min(MAX_SPLIT_PCT, this.state.splitWidthPercent + deltaPct));
		if (next === this.state.splitWidthPercent) return;
		this.state = { ...this.state, splitWidthPercent: next };
		this.syncOverlayGeometry();
		this.tui.requestRender();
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

	private handleTranscriptSearchInput(data: string): void {
		if (data === "\r" || data === "\n") {
			this.panelMode = "chat";
			this.tui.requestRender();
			return;
		}
		if (data === "\x7f" || data === "\b") {
			this.transcriptSearchQuery = this.transcriptSearchQuery.slice(0, -1);
			this.tui.requestRender();
			return;
		}
		if (!data.startsWith("\x1b") && data.charCodeAt(0) >= 32) {
			this.transcriptSearchQuery += data;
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
			this.callbacks.onSubmit(trimmed);
			this.tui.requestRender();
			return;
		}

		if (data === "\x1b\r" || data === "\x1b[13;2u" || data === "\x1b[13;3u") {
			this.draft = `${this.draft.slice(0, this.cursor)}\n${this.draft.slice(this.cursor)}`;
			this.cursor += 1;
			this.tui.requestRender();
			return;
		}

		if (data === "\x7f" || data === "\b") {
			if (this.cursor > 0) {
				this.draft = `${this.draft.slice(0, this.cursor - 1)}${this.draft.slice(this.cursor)}`;
				this.cursor -= 1;
				this.tui.requestRender();
			}
			return;
		}

		if (data === "\x1b[3~") {
			if (this.cursor < this.draft.length) {
				this.draft = `${this.draft.slice(0, this.cursor)}${this.draft.slice(this.cursor + 1)}`;
				this.tui.requestRender();
			}
			return;
		}

		if (data === "\x1b[D") {
			if (this.cursor > 0) this.cursor -= 1;
			this.tui.requestRender();
			return;
		}
		if (data === "\x1b[C") {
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
			this.tui.requestRender();
			return;
		}
		if (data === "\x0b") {
			this.draft = this.draft.slice(0, this.cursor);
			this.tui.requestRender();
			return;
		}
		if (data === "\x17") {
			const before = this.draft.slice(0, this.cursor);
			const nextBefore = before.replace(/\S+\s*$/, "");
			this.draft = `${nextBefore}${this.draft.slice(this.cursor)}`;
			this.cursor = nextBefore.length;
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
		this.tui.requestRender();
	}

	private buildTranscriptLines(innerWidth: number): string[] {
		const t = this.theme;
		const contentWidth = Math.max(8, innerWidth - 2);
		const lines: string[] = [];
		const searchLower = this.transcriptSearchQuery.trim().toLowerCase();

		const styleMatch = (raw: string): string => {
			if (!searchLower) return raw;
			const idx = raw.toLowerCase().indexOf(searchLower);
			if (idx === -1) return raw;
			return `${raw.slice(0, idx)}${t.fg("warning", raw.slice(idx, idx + searchLower.length))}${raw.slice(idx + searchLower.length)}`;
		};

		if (this.state.thread.exchanges.length === 0 && !this.state.streaming) {
			lines.push(t.fg("dim", "Read-only BTW sidechain anchored to parent session."));
			lines.push(t.fg("dim", "Same-model queries reuse the parent prompt cache prefix."));
			lines.push("");
			lines.push(t.fg("muted", "Commands:"));
			lines.push(t.fg("dim", "  /btw:promote [agent] [goal]   hand off with full tools"));
			lines.push(t.fg("dim", "  /btw:debate [m1,m2] <topic>   multi-model critique"));
			lines.push(t.fg("dim", "  /btw:sync · /btw:inject · /btw:name <title>"));
			lines.push(t.fg("dim", "  Alt+/ focus · Alt+W layout · Ctrl+F find · Esc close"));
			return lines;
		}

		for (const ex of this.state.thread.exchanges) {
			if (ex.role === "user") {
				const wrapped = wrapMultiline(ex.text, Math.max(6, contentWidth - 2));
				for (let i = 0; i < wrapped.length; i++) {
					const prefix = i === 0 ? t.fg("accent", "> ") : "  ";
					lines.push(`${prefix}${t.fg("text", styleMatch(wrapped[i]!))}`);
				}
				lines.push("");
				continue;
			}

			if (ex.role === "system_note") {
				for (const wl of wrapMultiline(ex.text, contentWidth)) {
					lines.push(t.fg("dim", styleMatch(wl)));
				}
				lines.push("");
				continue;
			}

			const sep = renderSep(t);
			const metaParts: string[] = [];
			if (ex.role === "debate_round") {
				metaParts.push(t.fg("warning", `R${ex.debateRound ?? 1} ${ex.debateSpeaker ?? ex.model ?? "model"}`));
			} else {
				const displayModel = ex.model
					? formatModelName(ex.provider ?? "", ex.model, this.state.availableProviderCount, "full")
					: "assistant";
				metaParts.push(t.fg("muted", truncateAscii(displayModel, 28)));
			}
			if (ex.cacheHitRatio !== undefined) {
				const pct = Math.round(ex.cacheHitRatio * 100);
				metaParts.push(
					`${styledIcon(t, ICONS.cacheRead, cacheHitRatioTone(ex.cacheHitRatio))}${paintTone(t, cacheHitRatioTone(ex.cacheHitRatio), `${pct}%`)}`,
				);
			}
			if (ex.viaSubagentRunId) {
				metaParts.push(`${styledIcon(t, ICONS.subagent, "success")}${t.fg("dim", ex.viaSubagentRunId.slice(0, 8))}`);
			}
			lines.push(metaParts.join(sep));

			if (ex.toolCalls && ex.toolCalls.length > 0) {
				const pills = ex.toolCalls
					.map((tc) => {
						const tag = tc.summary ? `${tc.name}(${tc.summary})` : tc.name;
						if (tc.status === "blocked") return `${styledIcon(t, ICONS.lock, "amber")}${paintTone(t, "amber", `${tag} RO`)}`;
						if (tc.status === "error") return `${styledIcon(t, ICONS.failed, "error")}${t.fg("error", tag)}`;
						return `${styledIcon(t, ICONS.tool, "dim")}${t.fg("dim", tag)}`;
					})
					.join(sep);
				for (const wl of wrapPlainLine(pills, contentWidth)) {
					lines.push(wl);
				}
			}

			for (const wl of wrapMultiline(ex.text, contentWidth)) {
				lines.push(t.fg("text", styleMatch(wl)));
			}
			lines.push("");
		}

		if (this.state.streaming) {
			lines.push(`${styledIcon(t, ICONS.spinner, "accent")}${t.fg("accent", "streaming...")}`);
			if (this.state.streamingTools.length > 0) {
				const sep = renderSep(t);
				const pills = this.state.streamingTools
					.map((tc) => {
						const tag = tc.summary ? `${tc.name}(${tc.summary})` : tc.name;
						if (tc.status === "blocked") return paintTone(t, "amber", `${tag} RO`);
						if (tc.status === "running") return `${styledIcon(t, ICONS.tool, "accent")}${t.fg("accent", `${tag}...`)}`;
						if (tc.status === "error") return t.fg("error", `${tag} err`);
						return t.fg("dim", tag);
					})
					.join(sep);
				lines.push(truncateAscii(pills, contentWidth));
			}
			if (this.state.streamingText) {
				for (const wl of wrapMultiline(this.state.streamingText, contentWidth)) {
					lines.push(t.fg("text", wl));
				}
			}
		}

		return lines;
	}

	private buildThreadsDrawerLines(innerWidth: number, bodyRows: number, rowOffset: number, contentLeftCol: number): string[] {
		const t = this.theme;
		const sep = renderSep(t);
		const lines: string[] = [];
		const scopeLabel = this.drawerAllSessions ? "All" : "Session";
		const hintRaw = "Tab:scope · ^R:name · ^D:del · Esc:back";
		const headerLeft = `${styledIcon(t, ICONS.rounds, "accent")}${t.fg("text", "Threads")} ${t.fg("dim", `[${scopeLabel}]`)}`;
		const remainingHint = Math.max(0, innerWidth - visibleWidth(headerLeft) - 1);
		lines.push(remainingHint >= 8 ? `${headerLeft} ${t.fg("muted", truncateAscii(hintRaw, remainingHint))}` : headerLeft);
		const filterLine = `${t.fg("muted", "Search: ")}${this.drawerQuery}${this.focused ? CURSOR_MARKER : ""}`;
		lines.push(filterLine);
		lines.push(t.fg("borderMuted", "─".repeat(Math.max(4, innerWidth))));

		if (this.drawerResults.length === 0) {
			lines.push(t.fg("dim", "No matching BTW threads."));
			return lines;
		}

		const maxItems = Math.max(1, bodyRows - 3);
		const start = Math.max(0, Math.min(this.drawerSelectedIdx - Math.floor(maxItems / 2), Math.max(0, this.drawerResults.length - maxItems)));
		for (let i = start; i < Math.min(this.drawerResults.length, start + maxItems); i++) {
			const item = this.drawerResults[i]!;
			const selected = i === this.drawerSelectedIdx;
			const active = item.summary.id === this.state.thread.id;
			const marker = selected ? ">" : active ? "*" : " ";
			const title = item.summary.title ?? item.summary.id;
			const badge = item.summary.mode === "promoted" ? "[SUB]" : item.summary.mode === "debate" ? "[DEB]" : "[RO]";
			const life = item.summary.lifecycle === "ephemeral" ? "tmp" : item.summary.lifecycle;
			const leaf = item.summary.anchorLeafId ? `@${item.summary.anchorLeafId.slice(0, 6)}` : "@root";
			const raw = `${marker} ${title} ${badge} ${life} ${leaf} ${ICONS.sep} ${item.snippet}`;
			const clipped = truncateAscii(raw, Math.max(8, innerWidth));
			const screenRow = rowOffset + lines.length;
			this.hitRegions.push({
				row: screenRow,
				x0: contentLeftCol,
				x1: contentLeftCol + innerWidth,
				action: "select_thread",
				arg: item.summary.id,
			});
			lines.push(selected ? t.fg("accent", clipped) : active ? t.fg("text", clipped) : t.fg("dim", clipped));
		}

		void sep;
		return lines;
	}

	/**
	 * Build the aligned per-pane statusline footer matching `pi-statusline` Design Tokens,
	 * Progressive Disclosure, Exception-Only model display, and exact `totalUsageTokens` accounting.
	 */
	private buildAlignedFooterRows(innerWidth: number, targetRows: number): string[] {
		const t = this.theme;
		const sep = renderSep(t);
		const u = this.state.thread.localUsage;
		const tokTotal = totalUsageTokens(u);
		const hasActivity = u.turns > 0 || tokTotal > 0 || u.cost > 0;

		const rows: string[] = [];

		// Footer Row 1: Local status / exception-only model override (left) + BTW local spend/tokens when non-zero (right)
		const left1Parts: string[] = [];
		if (this.state.statusMessage) {
			left1Parts.push(`${styledIcon(t, ICONS.progress, "amber")}${paintTone(t, "amber", this.state.statusMessage)}`);
		} else {
			// Exception-only model badge: only show when BTW overrides the parent model (never duplicate left statusline!)
			if (this.state.thread.modelOverride && !this.state.sameModelCache) {
				const modelText = formatModelName(
					this.state.modelProvider,
					this.state.modelId,
					this.state.availableProviderCount,
					"compact",
				);
				left1Parts.push(`${styledIcon(t, ICONS.model, "accent")}${t.fg("text", modelText)}`);
			}
			const modeText =
				this.state.thread.mode === "promoted"
					? `${styledIcon(t, ICONS.subagent, "success")}${t.fg("success", `sub:${(this.state.thread.promotedRunId ?? "run").slice(0, 6)}`)}`
					: this.state.thread.mode === "debate"
						? `${styledIcon(t, ICONS.rounds, "amber")}${paintTone(t, "amber", "debate")}`
						: `${styledIcon(t, ICONS.lock, "accent")}${t.fg("muted", "read-only")}`;
			left1Parts.push(modeText);

			if (this.state.thread.lastCacheHitRatio !== undefined) {
				const pct = Math.round(this.state.thread.lastCacheHitRatio * 100);
				const tone = cacheHitRatioTone(this.state.thread.lastCacheHitRatio);
				left1Parts.push(`${styledIcon(t, ICONS.cacheRead, tone)}${paintTone(t, tone, `${pct}%`)}`);
			} else if (this.state.sameModelCache) {
				left1Parts.push(`${styledIcon(t, ICONS.cacheRead, "dim")}${t.fg("dim", "prefix ready")}`);
			} else {
				left1Parts.push(`${styledIcon(t, ICONS.cacheRead, "amber")}${paintTone(t, "amber", "cold xmodel")}`);
			}
		}

		let right1 = "";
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
			right1 = rightParts.join(sep);
		} else {
			right1 = t.fg("dim", "Alt+/ focus · Alt+W layout");
		}

		const left1 = left1Parts.join(sep);
		if (right1 && visibleWidth(left1) + 2 + visibleWidth(right1) <= innerWidth) {
			const gap = innerWidth - visibleWidth(left1) - visibleWidth(right1);
			rows.push(`${left1}${" ".repeat(gap)}${right1}`);
		} else {
			rows.push(left1);
		}

		// Footer Row 2 (when targetRows >= 2, aligns 1:1 with main statusline's 2-line / 3-line bottom dock)
		if (targetRows >= 2) {
			const left2Parts: string[] = [];
			const leafShort = this.state.thread.anchor.anchorLeafId ? this.state.thread.anchor.anchorLeafId.slice(0, 6) : "root";
			left2Parts.push(`${styledIcon(t, ICONS.detached, "dim")}${t.fg("muted", leafShort)}`);

			const warmTone = this.state.parentCache.state === "warm" ? "dim" : "amber";
			left2Parts.push(`${styledIcon(t, ICONS.clock, warmTone)}${paintTone(t, warmTone, this.state.parentCache.label)}`);

			if (this.state.drift.parentTouchedFiles.length > 0) {
				left2Parts.push(
					`${styledIcon(t, ICONS.unstaged, "amber")}${paintTone(t, "amber", `${this.state.drift.parentTouchedFiles.length}f edited`)}`,
				);
			}

			const left2 = left2Parts.join(sep);
			const right2 = hasActivity ? t.fg("dim", "Alt+/ focus · ^F find") : t.fg("dim", "^F find · Esc close");
			if (visibleWidth(left2) + 2 + visibleWidth(right2) <= innerWidth) {
				const gap2 = innerWidth - visibleWidth(left2) - visibleWidth(right2);
				rows.push(`${left2}${" ".repeat(gap2)}${right2}`);
			} else {
				rows.push(left2);
			}
		}

		// Pad any additional synchronized rows cleanly if main statusline has Row 3/4 active
		while (rows.length < targetRows) {
			rows.push("");
		}
		return rows.slice(0, targetRows);
	}

	render(width: number): string[] {
		const t = this.theme;
		const sep = renderSep(t);
		const safeWidth = Math.max(24, width);
		const termHeight = Math.max(12, this.tui.terminal.rows || 32);
		const effective = this.effectiveLayout();
		const targetHeight = effective === "float" ? Math.max(12, Math.floor(termHeight * 0.68)) : termHeight;

		// Emit Safe Area viewport updates on terminal resize
		this.emitViewportState();
		this.hitRegions = [];

		const leftBorder =
			effective === "split"
				? this.focused
					? t.fg("accent", "┃ ")
					: t.fg("borderMuted", "│ ")
				: effective === "float"
					? this.focused
						? t.fg("accent", "│ ")
						: t.fg("borderMuted", "│ ")
					: "";
		const rightBorder = effective === "float" ? (this.focused ? t.fg("accent", " │") : t.fg("borderMuted", " │")) : " ";
		const leftCols = effective === "full" ? 0 : 2;
		const rightCols = effective === "float" ? 2 : 1;
		const innerWidth = Math.max(12, safeWidth - leftCols - rightCols);

		const frameLine = (content: string): string => {
			const padded = padToWidth(content, innerWidth);
			return `${leftBorder}${padded}${rightBorder}`;
		};

		const rule = (char = "─", tone: "borderMuted" | "accent" = "borderMuted"): string => {
			if (effective === "float") {
				const color = this.focused ? "accent" : "borderMuted";
				return t.fg(color, `├${char.repeat(Math.max(1, safeWidth - 2))}┤`);
			}
			if (effective === "split") {
				const lead = this.focused ? t.fg("accent", "┣") : t.fg("borderMuted", "├");
				return `${lead}${t.fg(tone, char.repeat(Math.max(1, safeWidth - 1)))}`;
			}
			return t.fg(tone, char.repeat(safeWidth));
		};

		const out: string[] = [];

		if (effective === "float") {
			const color = this.focused ? "accent" : "borderMuted";
			out.push(t.fg(color, `┌${"─".repeat(Math.max(1, safeWidth - 2))}┐`));
		}

		// Header Row 1: Shared Nerd Font icon + BTW + Mode + Thread Title ... [Threads] [split] [x]
		const row1Idx = out.length;
		const titleRaw =
			this.state.thread.title ?? (this.state.thread.lifecycle === "ephemeral" ? "ephemeral" : this.state.thread.id);
		const modePill =
			this.state.thread.mode === "promoted"
				? t.fg("success", `[SUB:${(this.state.thread.promotedRunId ?? "run").slice(0, 6)}]`)
				: this.state.thread.mode === "debate"
					? paintTone(t, "amber", "[DEBATE]")
					: t.fg("accent", "[RO]");

		const rightPills1: Array<{ label: string; action: string; color: "muted" | "dim" }> = [
			{ label: "[Threads]", action: "threads", color: "muted" },
			{ label: `[${effective}]`, action: "layout", color: "dim" },
			{ label: "[x]", action: "close", color: "dim" },
		];
		const rightText1Plain = rightPills1.map((p) => p.label).join(" ");
		const leftBudget1 = Math.max(8, innerWidth - rightText1Plain.length - 1);
		const leadIcon = styledIcon(t, ICONS.rounds, this.focused ? "accent" : "dim");
		const leftPrefix1 = `${leadIcon}${t.fg(this.focused ? "text" : "muted", "BTW")} ${modePill} `;
		const titleBudget = Math.max(4, leftBudget1 - visibleWidth(leftPrefix1));
		const leftHeader1 = `${leftPrefix1}${t.fg("text", truncateAscii(titleRaw, titleBudget))}`;

		const rightStartCol1 = leftCols + Math.max(visibleWidth(leftHeader1) + 1, innerWidth - rightText1Plain.length);
		let pillCol = rightStartCol1;
		const rightHeader1Parts: string[] = [];
		for (const pill of rightPills1) {
			this.hitRegions.push({ row: row1Idx, x0: pillCol, x1: pillCol + pill.label.length, action: pill.action });
			rightHeader1Parts.push(t.fg(pill.color, pill.label));
			pillCol += pill.label.length + 1;
		}
		const gap1 = Math.max(1, innerWidth - visibleWidth(leftHeader1) - rightText1Plain.length);
		out.push(frameLine(`${leftHeader1}${" ".repeat(gap1)}${rightHeader1Parts.join(" ")}`));

		// Header Row 2: Anchor + Drift action ... [Promote] [Debate] [Inject]
		const row2Idx = out.length;
		const leafLabel = this.state.thread.anchor.anchorLeafId ? `@${this.state.thread.anchor.anchorLeafId.slice(0, 6)}` : "@root";
		const leftPieces2: string[] = [`${styledIcon(t, ICONS.branch, "dim")}${t.fg("dim", leafLabel)}`];

		let driftPlain = "";
		if (this.state.drift.state === "drifted") {
			driftPlain = `[+${this.state.drift.driftTurns} sync]`;
			const driftX = leftCols + visibleWidth(leftPieces2.join(sep)) + visibleWidth(sep);
			this.hitRegions.push({ row: row2Idx, x0: driftX, x1: driftX + driftPlain.length, action: "sync" });
			leftPieces2.push(paintTone(t, "amber", driftPlain));
		} else if (this.state.drift.state === "compacted") {
			driftPlain = "[compacted]";
			const driftX = leftCols + visibleWidth(leftPieces2.join(sep)) + visibleWidth(sep);
			this.hitRegions.push({ row: row2Idx, x0: driftX, x1: driftX + driftPlain.length, action: "sync" });
			leftPieces2.push(paintTone(t, "amber", driftPlain));
		} else if (this.state.drift.state === "orphaned") {
			driftPlain = "[orphaned]";
			const driftX = leftCols + visibleWidth(leftPieces2.join(sep)) + visibleWidth(sep);
			this.hitRegions.push({ row: row2Idx, x0: driftX, x1: driftX + driftPlain.length, action: "sync" });
			leftPieces2.push(t.fg("error", driftPlain));
		}

		const actionPills2: Array<{ label: string; action: string }> = [
			{ label: "[Promote]", action: "promote" },
			{ label: "[Debate]", action: "debate" },
			{ label: "[Inject]", action: "inject" },
		];
		const rightText2Plain = actionPills2.map((p) => p.label).join(" ");
		const leftHeader2 = leftPieces2.join(sep);
		const rightStartCol2 = leftCols + Math.max(visibleWidth(leftHeader2) + 1, innerWidth - rightText2Plain.length);
		if (visibleWidth(leftHeader2) + 1 + rightText2Plain.length <= innerWidth) {
			let c2 = rightStartCol2;
			const parts2: string[] = [];
			for (const pill of actionPills2) {
				this.hitRegions.push({ row: row2Idx, x0: c2, x1: c2 + pill.label.length, action: pill.action });
				parts2.push(t.fg("muted", pill.label));
				c2 += pill.label.length + 1;
			}
			const gap2 = Math.max(1, innerWidth - visibleWidth(leftHeader2) - rightText2Plain.length);
			out.push(frameLine(`${leftHeader2}${" ".repeat(gap2)}${parts2.join(" ")}`));
		} else {
			out.push(frameLine(leftHeader2));
		}

		out.push(rule("─"));

		// Baseline Alignment: match main workspace bottom dock = composer box (top rule + 1 input + bottom rule = 3) + footerRows
		const alignedFooterRows = Math.max(1, Math.min(8, this.state.syncedFooterRows ?? 2));
		const bottomReserved = (effective === "float" ? 1 : 0) + 3 + alignedFooterRows;
		const bodyRows = Math.max(4, targetHeight - out.length - bottomReserved);
		this.lastViewportRows = bodyRows;

		if (this.panelMode === "threads") {
			const drawerLines = this.buildThreadsDrawerLines(innerWidth, bodyRows, out.length, leftCols);
			for (let r = 0; r < bodyRows; r++) {
				out.push(frameLine(drawerLines[r] ?? ""));
			}
		} else if (this.panelMode === "rename") {
			out.push(frameLine(t.fg("accent", "Rename thread (Enter to save, Esc to cancel):")));
			out.push(frameLine(`${t.fg("text", this.renameDraft)}${this.focused ? CURSOR_MARKER : ""}`));
			for (let r = 2; r < bodyRows; r++) out.push(frameLine(""));
		} else {
			const allTranscript = this.buildTranscriptLines(innerWidth);
			this.lastTranscriptTotal = allTranscript.length;
			const maxScroll = Math.max(0, allTranscript.length - bodyRows);
			const top = this.followEnd ? maxScroll : Math.max(0, Math.min(maxScroll, this.scrollOffset));
			this.scrollOffset = top;

			const needsScrollbar = allTranscript.length > bodyRows;
			const thumbHeight = needsScrollbar ? Math.max(1, Math.round((bodyRows / allTranscript.length) * bodyRows)) : 0;
			const thumbTop =
				needsScrollbar && maxScroll > 0 ? Math.round((top / maxScroll) * Math.max(0, bodyRows - thumbHeight)) : 0;

			for (let r = 0; r < bodyRows; r++) {
				const lineText = allTranscript[top + r] ?? "";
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
				const jumpX = leftCols + Math.max(0, innerWidth - jumpLabel.length - 2);
				this.hitRegions.push({ row: jumpRow, x0: jumpX, x1: jumpX + jumpLabel.length, action: "jump_latest" });
				const base = padToWidth(allTranscript[top + bodyRows - 1] ?? "", Math.max(0, innerWidth - jumpLabel.length - 2));
				out[jumpRow] = frameLine(`${base} ${t.fg("accent", jumpLabel)}`);
			}
		}

		// Composer top rule (aligned horizontally with main editor top border!)
		const composerRuleTone = this.focused ? "accent" : "borderMuted";
		out.push(rule("─", composerRuleTone));

		// Composer input line (with hardware CURSOR_MARKER + fake cursor)
		if (this.panelMode === "search") {
			const searchPrompt = `${t.fg("accent", "/")} ${this.transcriptSearchQuery}${this.focused ? CURSOR_MARKER : ""}`;
			out.push(frameLine(searchPrompt));
		} else {
			const promptPrefix = this.state.thread.mode === "promoted" ? t.fg("success", "sub> ") : t.fg("accent", "btw> ");
			const prefixCols = visibleWidth(promptPrefix);
			const inputBudget = Math.max(4, innerWidth - prefixCols);

			const beforeCursor = this.draft.slice(0, this.cursor).replace(/\n/g, " ↵ ");
			const afterCursor = this.draft.slice(this.cursor).replace(/\n/g, " ↵ ");

			let renderedInput: string;
			if (this.draft.length === 0) {
				const placeholder =
					this.state.thread.mode === "promoted"
						? "Steer promoted subagent..."
						: "Ask a read-only follow-up (/btw:promote, /btw:debate)...";
				renderedInput = this.focused
					? `${CURSOR_MARKER}${renderFakeCursor(" ")} ${t.fg("dim", truncateAscii(placeholder, Math.max(1, inputBudget - 2)))}`
					: t.fg("dim", truncateAscii(placeholder, inputBudget));
			} else {
				const beforeWidth = visibleWidth(beforeCursor);
				let visibleBefore = beforeCursor;
				if (beforeWidth >= inputBudget - 2) {
					visibleBefore = sliceByColumn(beforeCursor, beforeWidth - (inputBudget - 3), inputBudget - 3, true);
				}
				const remCols = Math.max(0, inputBudget - visibleWidth(visibleBefore) - (this.focused ? 1 : 0));
				const cursorChar = afterCursor.length > 0 ? sliceByColumn(afterCursor, 0, 1, true) : " ";
				const restAfter = afterCursor.length > 0 ? afterCursor.slice(cursorChar.length) : "";
				const visibleAfter = remCols > 0 ? sliceByColumn(restAfter, 0, remCols, true) : "";
				renderedInput = this.focused
					? `${t.fg("text", visibleBefore)}${CURSOR_MARKER}${renderFakeCursor(cursorChar)}${t.fg("text", visibleAfter)}`
					: `${t.fg("text", visibleBefore)}${t.fg("text", sliceByColumn(afterCursor, 0, Math.max(0, inputBudget - visibleWidth(visibleBefore)), true))}`;
			}
			out.push(frameLine(`${promptPrefix}${renderedInput}`));
		}

		// Composer bottom rule (aligned horizontally with main editor bottom border!)
		out.push(rule("─", composerRuleTone));

		// Aligned footer rows (same visual grammar & row count as main `pi-statusline`)
		for (const fRow of this.buildAlignedFooterRows(innerWidth, alignedFooterRows)) {
			out.push(frameLine(fRow));
		}

		if (effective === "float") {
			const color = this.focused ? "accent" : "borderMuted";
			out.push(t.fg(color, `└${"─".repeat(Math.max(1, safeWidth - 2))}┘`));
		}

		return out;
	}
}
