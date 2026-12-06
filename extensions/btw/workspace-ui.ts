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
	modelLabel: string;
	sameModelCache: boolean;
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
		// Slice to exact display column width
		let chunk = sliceByColumn(rest, 0, width, true);
		if (!chunk) {
			chunk = rest.slice(0, 1);
		}
		// Prefer breaking on whitespace for readability when ASCII prose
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

/**
 * Compute mutable `OverlayOptions` for Pi 1.8.0 `TuiAltScreen` / `TuiBase`.
 * Mutating fields on this object + calling `tui.requestRender()` resizes/repositions
 * the dual-workspace pane in-place with zero loss of focus, scroll, or composer draft.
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
		target.minWidth = 36;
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

	// Compact floating window
	target.anchor = "top-center";
	target.width = "82%";
	target.minWidth = 34;
	target.maxHeight = "68%";
	target.row = undefined;
	target.col = undefined;
	target.margin = { top: 1, right: 2, bottom: 1, left: 2 };
}

/**
 * Dual-Workspace Fullscreen & Adaptive TUI Pane for `pi-btw`.
 *
 * Key invariants:
 * - Zero bold SGR codes (uniform regular weight matching pi-extensions typography)
 * - Pure ASCII `...` truncation
 * - `capturesViewportInput = true` so PageUp/PageDown/arrows stay inside BTW when focused
 * - `handleMouse` routes wheel strictly to BTW without stealing focus (`focus` omitted) and
 *   never leaks wheel events to the main transcript at boundaries
 * - Emits hardware `CURSOR_MARKER` at the composer cursor when focused for IME positioning
 * - Supports draggable left divider in `split` mode and borderless `full` mode for clean selection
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
	private lastRenderedLines: string[] = [];
	private lastViewportRows = 12;
	private lastTranscriptTotal = 0;
	private hitRegions: HitRegion[] = [];
	private draggingDivider = false;

	// Inline drawer / search modes (zero modal hijacking)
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

	syncOverlayGeometry(): void {
		const termWidth = this.tui.terminal.columns || 120;
		applyOverlayLayoutOptions(
			this.overlayOptions,
			this.state.layoutMode,
			this.state.splitWidthPercent,
			termWidth,
			this.config.minSplitTerminalWidth,
		);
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
		this.lastRenderedLines = [];
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const effective = this.effectiveLayout();

		// 1. Divider drag resize in split mode (left border column x <= 1)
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

		// 2. Wheel scrolls ONLY BTW transcript — never steals keyboard focus, never leaks to main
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

		// 3. Divider press initiation in split mode
		if (event.type === "press" && event.button === "left" && effective === "split" && event.x <= 1) {
			this.draggingDivider = true;
			return { handled: true, capture: true, render: true };
		}

		// 4. Hit-tested header pills / jump-to-latest / drawer items
		if (event.type === "click" && event.button === "left") {
			const hit = this.hitRegions.find((r) => r.row === event.y && event.x >= r.x0 && event.x < r.x1);
			if (hit) {
				this.executeHitAction(hit);
				return { handled: true, focus: hit.action !== "close", render: true };
			}
		}

		// 5. Clicking anywhere inside BTW focuses the BTW composer cleanly
		if (event.type === "press" && event.button === "left") {
			return { handled: true, focus: true, render: true };
		}

		// Consume hover/move/release inside overlay bounds cleanly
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

		// Focus toggle shortcuts (Alt+/ or Ctrl+Alt+B / Ctrl+Alt+W)
		if (this.matchesFocusShortcut(data)) {
			this.callbacks.onFocusToggle();
			return;
		}

		// Layout cycle shortcuts (Alt+W or Alt+Shift+M)
		if (this.matchesLayoutShortcut(data)) {
			this.callbacks.onLayoutCycle();
			return;
		}

		// Split width nudge: Alt+[ / Alt+]
		if (data === "\x1b[" || data === "\x1b[91;3u") {
			this.nudgeSplitWidth(-4);
			return;
		}
		if (data === "\x1b]" || data === "\x1b[93;3u") {
			this.nudgeSplitWidth(4);
			return;
		}

		// Escape handling (layered: abort -> close drawer/search -> dismiss pane)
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

		// Ctrl+C aborts active stream or clears draft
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

		// Ctrl+F opens transcript search
		if (data === "\x06") {
			this.panelMode = this.panelMode === "search" ? "chat" : "search";
			this.tui.requestRender();
			return;
		}

		// Sub-modes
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

		// Scroll viewport keys while in chat mode
		if (data === "\x1b[5~") {
			// PageUp
			this.scrollTranscriptBy(-Math.max(3, this.lastViewportRows - 2));
			this.tui.requestRender();
			return;
		}
		if (data === "\x1b[6~") {
			// PageDown
			this.scrollTranscriptBy(Math.max(3, this.lastViewportRows - 2));
			this.tui.requestRender();
			return;
		}
		if (data === "\x1b[1;2A" || (data === "\x1b[A" && this.draft.length === 0)) {
			// Shift+Up or Up on empty draft
			this.scrollTranscriptBy(-2);
			this.tui.requestRender();
			return;
		}
		if (data === "\x1b[1;2B" || (data === "\x1b[B" && this.draft.length === 0)) {
			// Shift+Down or Down on empty draft
			this.scrollTranscriptBy(2);
			this.tui.requestRender();
			return;
		}

		this.handleComposerInput(data);
	}

	private matchesFocusShortcut(data: string): boolean {
		// Alt+/ (\x1b/), Kitty CSI u (\x1b[47;3u), Ctrl+Alt+B (\x1b\x02), Ctrl+Alt+W (\x1b\x17)
		if (data === "\x1b/" || data === "\x1b[47;3u") return this.config.focusShortcuts.includes("alt+/");
		if (data === "\x1b\x02" || data === "\x1b[98;7u") return this.config.focusShortcuts.includes("ctrl+alt+b");
		if (data === "\x1b\x17" || data === "\x1b[119;7u") return this.config.focusShortcuts.includes("ctrl+alt+w");
		return false;
	}

	private matchesLayoutShortcut(data: string): boolean {
		// Alt+W (\x1bw / \x1bW / CSI u), Alt+Shift+M (\x1bM / CSI u)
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
			// Ctrl+R -> rename selected thread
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
			// Ctrl+D -> delete selected thread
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
		// Submit on Enter (\r or \n or Kitty Enter)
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

		// Shift+Enter or Alt+Enter inserts a newline
		if (data === "\x1b\r" || data === "\x1b[13;2u" || data === "\x1b[13;3u") {
			this.draft = `${this.draft.slice(0, this.cursor)}\n${this.draft.slice(this.cursor)}`;
			this.cursor += 1;
			this.tui.requestRender();
			return;
		}

		// Backspace
		if (data === "\x7f" || data === "\b") {
			if (this.cursor > 0) {
				this.draft = `${this.draft.slice(0, this.cursor - 1)}${this.draft.slice(this.cursor)}`;
				this.cursor -= 1;
				this.tui.requestRender();
			}
			return;
		}

		// Delete forward
		if (data === "\x1b[3~") {
			if (this.cursor < this.draft.length) {
				this.draft = `${this.draft.slice(0, this.cursor)}${this.draft.slice(this.cursor + 1)}`;
				this.tui.requestRender();
			}
			return;
		}

		// Left / Right / Home / End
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
		// Ctrl+U clear line before cursor
		if (data === "\x15") {
			this.draft = this.draft.slice(this.cursor);
			this.cursor = 0;
			this.tui.requestRender();
			return;
		}
		// Ctrl+K clear line after cursor
		if (data === "\x0b") {
			this.draft = this.draft.slice(0, this.cursor);
			this.tui.requestRender();
			return;
		}
		// Ctrl+W delete previous word
		if (data === "\x17") {
			const before = this.draft.slice(0, this.cursor);
			const nextBefore = before.replace(/\S+\s*$/, "");
			this.draft = `${nextBefore}${this.draft.slice(this.cursor)}`;
			this.cursor = nextBefore.length;
			this.tui.requestRender();
			return;
		}

		// Bracketed paste or printable UTF-8 text (including CJK / IME committed text)
		let printable = data;
		if (printable.startsWith("\x1b[200~") && printable.endsWith("\x1b[201~")) {
			printable = printable.slice(6, -6);
		}
		if (printable.startsWith("\x1b")) return;
		// Filter remaining control bytes except newline/tab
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
			lines.push(t.fg("muted", "Tips:"));
			lines.push(t.fg("dim", "  /btw:promote [agent] [goal]   hand off with full tools"));
			lines.push(t.fg("dim", "  /btw:debate [m1,m2] <topic>   multi-model critique"));
			lines.push(t.fg("dim", "  /btw:sync  |  /btw:inject  |  /btw:name <title>"));
			lines.push(t.fg("dim", "  Alt+/ toggle focus  |  Alt+W cycle split/full/float"));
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

			// Assistant or Debate round
			const metaParts: string[] = [];
			if (ex.role === "debate_round") {
				metaParts.push(`R${ex.debateRound ?? 1} ${ex.debateSpeaker ?? ex.model ?? "model"}`);
			} else {
				metaParts.push(ex.model ? truncateAscii(ex.model, 28) : "assistant");
			}
			if (ex.cacheHitRatio !== undefined) {
				metaParts.push(`cache ${Math.round(ex.cacheHitRatio * 100)}%`);
			}
			if (ex.viaSubagentRunId) {
				metaParts.push(`sub:${ex.viaSubagentRunId.slice(0, 8)}`);
			}
			lines.push(t.fg("muted", `[${metaParts.join(" | ")}]`));

			if (ex.toolCalls && ex.toolCalls.length > 0) {
				const pills = ex.toolCalls
					.map((tc) => {
						const tag = tc.summary ? `${tc.name}(${tc.summary})` : tc.name;
						if (tc.status === "blocked") return t.fg("warning", `[${tag} blocked RO]`);
						if (tc.status === "error") return t.fg("error", `[${tag} err]`);
						return t.fg("dim", `[${tag} ok]`);
					})
					.join(" ");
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
			lines.push(t.fg("accent", "[streaming...]"));
			if (this.state.streamingTools.length > 0) {
				const pills = this.state.streamingTools
					.map((tc) => {
						const tag = tc.summary ? `${tc.name}(${tc.summary})` : tc.name;
						if (tc.status === "blocked") return t.fg("warning", `[${tag} blocked RO]`);
						if (tc.status === "running") return t.fg("accent", `[${tag}...]`);
						if (tc.status === "error") return t.fg("error", `[${tag} err]`);
						return t.fg("dim", `[${tag} ok]`);
					})
					.join(" ");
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
		const lines: string[] = [];
		const scopeLabel = this.drawerAllSessions ? "All" : "Session";
		const hintRaw = `Tab:scope ^R:name ^D:del Esc:back`;
		const headerLeft = `${t.fg("accent", "Threads")} ${t.fg("dim", `[${scopeLabel}]`)}`;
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
			const raw = `${marker} ${title} ${badge} ${life} ${leaf} - ${item.snippet}`;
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

		return lines;
	}

	render(width: number): string[] {
		const t = this.theme;
		const safeWidth = Math.max(24, width);
		const termHeight = Math.max(12, this.tui.terminal.rows || 32);
		const effective = this.effectiveLayout();
		const targetHeight = effective === "float" ? Math.max(12, Math.floor(termHeight * 0.68)) : termHeight;

		this.hitRegions = [];

		// Border geometry:
		// - `split`: crisp left divider column (`┃` focused / `│` unfocused), right edge flush
		// - `full`: zero side borders (horizontal rules only -> clean terminal Shift+drag text selection!)
		// - `float`: full box frame (`┌─┐ │ └─┘`)
		const leftBorder = effective === "split" ? (this.focused ? t.fg("accent", "┃ ") : t.fg("borderMuted", "│ ")) : effective === "float" ? (this.focused ? t.fg("accent", "│ ") : t.fg("borderMuted", "│ ")) : "";
		const rightBorder = effective === "float" ? (this.focused ? t.fg("accent", " │") : t.fg("borderMuted", " │")) : " ";
		const leftCols = effective === "full" ? 0 : 2;
		const rightCols = effective === "float" ? 2 : 1;
		const innerWidth = Math.max(12, safeWidth - leftCols - rightCols);

		const frameLine = (content: string): string => {
			const padded = padToWidth(content, innerWidth);
			return `${leftBorder}${padded}${rightBorder}`;
		};

		const rule = (char = "─"): string => {
			if (effective === "float") {
				const color = this.focused ? "accent" : "borderMuted";
				return t.fg(color, `├${char.repeat(Math.max(1, safeWidth - 2))}┤`);
			}
			if (effective === "split") {
				const lead = this.focused ? t.fg("accent", "┣") : t.fg("borderMuted", "├");
				return `${lead}${t.fg("borderMuted", char.repeat(Math.max(1, safeWidth - 1)))}`;
			}
			return t.fg("borderMuted", char.repeat(safeWidth));
		};

		const out: string[] = [];

		// Top border for float mode
		if (effective === "float") {
			const color = this.focused ? "accent" : "borderMuted";
			out.push(t.fg(color, `┌${"─".repeat(Math.max(1, safeWidth - 2))}┐`));
		}

		// Header Row 1: Focus dot + Title + Mode badge ... [Threads] [Layout] [x]
		// Geometric circles (● / ○) visually absorb 1 trailing space in Sarasa Mono SC Nerd Font; pair with 2 spaces.
		const row1Idx = out.length;
		const focusDot = this.focused ? t.fg("accent", "●") : t.fg("dim", "○");
		const titleRaw = this.state.thread.title ?? (this.state.thread.lifecycle === "ephemeral" ? "ephemeral" : this.state.thread.id);
		const modePill =
			this.state.thread.mode === "promoted"
				? t.fg("success", `[SUB:${(this.state.thread.promotedRunId ?? "run").slice(0, 6)}]`)
				: this.state.thread.mode === "debate"
					? t.fg("warning", "[DEBATE]")
					: t.fg("accent", "[RO]");

		const rightPills1: Array<{ label: string; action: string; color: "muted" | "dim" | "error" }> = [
			{ label: "[Threads]", action: "threads", color: "muted" },
			{ label: `[${effective}]`, action: "layout", color: "dim" },
			{ label: "[x]", action: "close", color: "dim" },
		];
		const rightText1Plain = rightPills1.map((p) => p.label).join(" ");
		const leftBudget1 = Math.max(8, innerWidth - rightText1Plain.length - 1);
		const leftPrefix1 = `${focusDot}  ${t.fg("text", "BTW")} ${modePill} `;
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

		// Header Row 2: Anchor + Cache hit + Main TTL + Drift ... [Promote] [Debate] [Inject]
		const row2Idx = out.length;
		const leafLabel = this.state.thread.anchor.anchorLeafId ? `@${this.state.thread.anchor.anchorLeafId.slice(0, 6)}` : "@root";
		const cacheLabel =
			this.state.thread.lastCacheHitRatio !== undefined
				? `cache ${Math.round(this.state.thread.lastCacheHitRatio * 100)}%`
				: this.state.sameModelCache
					? "cache ready"
					: "cache cold(xmodel)";
		const cacheColored =
			this.state.thread.lastCacheHitRatio !== undefined && this.state.thread.lastCacheHitRatio >= 0.7
				? t.fg("success", cacheLabel)
				: this.state.sameModelCache
					? t.fg("dim", cacheLabel)
					: t.fg("warning", cacheLabel);
		const parentWarmColored =
			this.state.parentCache.state === "cold"
				? t.fg("warning", this.state.parentCache.label)
				: this.state.parentCache.state === "expiring"
					? t.fg("warning", this.state.parentCache.label)
					: t.fg("dim", this.state.parentCache.label);

		let driftPill = "";
		let driftPlain = "";
		if (this.state.drift.state === "drifted") {
			driftPlain = `[+${this.state.drift.driftTurns} sync]`;
			driftPill = t.fg("warning", driftPlain);
		} else if (this.state.drift.state === "compacted") {
			driftPlain = "[compacted]";
			driftPill = t.fg("warning", driftPlain);
		} else if (this.state.drift.state === "orphaned") {
			driftPlain = "[orphaned]";
			driftPill = t.fg("error", driftPlain);
		}

		const actionPills2: Array<{ label: string; action: string }> = [
			{ label: "[Promote]", action: "promote" },
			{ label: "[Debate]", action: "debate" },
			{ label: "[Inject]", action: "inject" },
		];
		const rightText2Plain = actionPills2.map((p) => p.label).join(" ");
		const leftPieces2 = [t.fg("dim", leafLabel), cacheColored, parentWarmColored];
		if (driftPill) {
			const driftX = leftCols + visibleWidth(leftPieces2.join(" ")) + 1;
			this.hitRegions.push({ row: row2Idx, x0: driftX, x1: driftX + driftPlain.length, action: "sync" });
			leftPieces2.push(driftPill);
		}
		const leftHeader2 = leftPieces2.join(" ");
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

		// Compute remaining rows for body (reserve composer + separator + status/hint + optional bottom border)
		const bottomReserved = (effective === "float" ? 1 : 0) + 4; // rule + composer(2) + status(1) + optional bottom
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

			// Clickable jump-to-latest pill when scrolled up
			if (!this.followEnd && maxScroll > 0 && bodyRows > 0) {
				const jumpRow = out.length - 1;
				const jumpLabel = "[v Jump to latest]";
				const jumpX = leftCols + Math.max(0, innerWidth - jumpLabel.length - 2);
				this.hitRegions.push({ row: jumpRow, x0: jumpX, x1: jumpX + jumpLabel.length, action: "jump_latest" });
				const base = padToWidth(allTranscript[top + bodyRows - 1] ?? "", Math.max(0, innerWidth - jumpLabel.length - 2));
				out[jumpRow] = frameLine(`${base} ${t.fg("accent", jumpLabel)}`);
			}
		}

		// Divider above composer
		out.push(rule("─"));

		// Composer (2 rows: active input with hardware CURSOR_MARKER + model/status footer)
		if (this.panelMode === "search") {
			const searchPrompt = `${t.fg("accent", "/")} ${this.transcriptSearchQuery}${this.focused ? CURSOR_MARKER : ""}`;
			out.push(frameLine(searchPrompt));
			out.push(frameLine(t.fg("dim", "Transcript filter active | Enter confirm | Esc clear")));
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
						: "Ask a read-only follow-up (or /btw:promote, /btw:debate)...";
				renderedInput = this.focused
					? `${CURSOR_MARKER}${renderFakeCursor(" ")}${t.fg("dim", truncateAscii(placeholder, Math.max(1, inputBudget - 1)))}`
					: t.fg("dim", truncateAscii(placeholder, inputBudget));
			} else {
				// Window around cursor when draft exceeds single-row width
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

			// Second composer row (overflow preview or live status)
			const statusLine = this.state.statusMessage
				? t.fg("warning", truncateAscii(this.state.statusMessage, innerWidth))
				: t.fg(
						"dim",
						truncateAscii(
							`${this.state.modelLabel} | Alt+/ focus | Alt+W layout | Ctrl+F find | Esc close`,
							innerWidth,
						),
					);
			out.push(frameLine(statusLine));
		}

		// Bottom telemetry bar
		const u = this.state.thread.localUsage;
		const tokTotal = u.input + u.output + u.cacheRead;
		const costStr = u.cost > 0 ? `$${u.cost.toFixed(4)}` : "$0.0000";
		const footerText = `${u.turns}t | ${tokTotal} tok | ${costStr}${this.state.drift.parentTouchedFiles.length > 0 ? ` | main edited ${this.state.drift.parentTouchedFiles.length}f` : ""}`;
		out.push(frameLine(t.fg("dim", truncateAscii(footerText, innerWidth))));

		if (effective === "float") {
			const color = this.focused ? "accent" : "borderMuted";
			out.push(t.fg(color, `└${"─".repeat(Math.max(1, safeWidth - 2))}┘`));
		}

		this.lastRenderedLines = out;
		return out;
	}
}
