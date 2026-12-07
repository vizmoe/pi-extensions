import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	CURSOR_MARKER,
	decodePrintableKey,
	type Focusable,
	isKeyRelease,
	Key,
	matchesKey,
	renderFakeCursor,
	sliceByColumn,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { ICONS, iconGap, paintTone, renderSep } from "../shared/icons.ts";
import { renderMediaBlockToTuiLines } from "./media.ts";
import {
	buildAnswersFromDrafts,
	createEmptyDraft,
	formatAnswerSummary,
	type InterviewQuestion,
	isQuestionAnswered,
} from "./schema.ts";
import {
	countAnswerableQuestions,
	countAnsweredQuestions,
	hasAnyDraftContent,
	type InterviewModel,
	type InterviewMsg,
	submitTabIndex,
} from "./state.ts";

export interface InterviewTuiCallbacks {
	dispatch: (msg: InterviewMsg) => void;
	onOpenGlimpse: () => void;
	onOpenWeb?: () => void;
}

interface HitRegion {
	row: number;
	x0: number;
	x1: number;
	action: string;
	index?: number;
}

function truncateAscii(text: string, maxCols: number): string {
	if (maxCols <= 0) return "";
	if (visibleWidth(text) <= maxCols) return text;
	if (maxCols <= 3) return ".".repeat(maxCols);
	return `${sliceByColumn(text, 0, maxCols - 3, true)}...`;
}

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
		if (!chunk) chunk = rest.slice(0, 1);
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

function wrapMultiline(text: string, width: number, maxLines?: number): string[] {
	const out: string[] = [];
	for (const raw of text.split(/\r?\n/)) {
		out.push(...wrapPlainLine(raw, width));
		if (maxLines !== undefined && out.length >= maxLines) break;
	}
	if (maxLines !== undefined && out.length > maxLines) {
		const clipped = out.slice(0, maxLines);
		clipped[maxLines - 1] = truncateAscii(clipped[maxLines - 1] ?? "", width);
		return clipped;
	}
	return out;
}

function styledIcon(theme: Theme, icon: string, color: Parameters<typeof paintTone>[1]): string {
	return `${paintTone(theme, color, icon)}${iconGap(icon)}`;
}

/** Extract printable text from Kitty CSI-u, modifyOtherKeys, bracketed paste, or legacy UTF-8 input. */
function extractPrintableInput(data: string): string {
	let text = data;
	if (text.startsWith("\x1b[200~") && text.endsWith("\x1b[201~")) {
		text = text.slice(6, -6);
		return text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
	}
	const decoded = decodePrintableKey(text);
	if (decoded !== undefined) {
		return decoded.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
	}
	if (text.startsWith("\x1b")) return "";
	return text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

function extractSingleKeyChar(data: string): string | undefined {
	const decoded = decodePrintableKey(data);
	if (decoded !== undefined) return decoded.length === 1 ? decoded : undefined;
	if (data.length === 1 && !data.startsWith("\x1b") && data.charCodeAt(0) >= 32) return data;
	return undefined;
}

function isEnterKey(data: string): boolean {
	return matchesKey(data, Key.enter) || data === "\r" || data === "\n";
}

function isNewlineModifierKey(data: string): boolean {
	return matchesKey(data, Key.shift("enter")) || matchesKey(data, Key.alt("enter")) || data === "\x1b\r";
}

function isEscapeKey(data: string): boolean {
	return matchesKey(data, Key.escape) || data === "\x1b";
}

function isSubmitShortcut(data: string): boolean {
	return matchesKey(data, Key.ctrl("enter")) || matchesKey(data, Key.ctrl("s")) || data === "\x13";
}

function isGlimpseShortcut(data: string): boolean {
	return matchesKey(data, Key.alt("g")) || data === "\x1bg";
}

function isCollapseShortcut(data: string): boolean {
	return matchesKey(data, Key.ctrl("]")) || data === "\x1d";
}

function isPrevTabShortcut(data: string): boolean {
	return matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.alt("left"));
}

function isNextTabShortcut(data: string): boolean {
	return matchesKey(data, Key.tab) || matchesKey(data, Key.alt("right"));
}

/**
 * Terminal-first interactive questionnaire component for `pi-interview`.
 *
 * Follows repository visual & behavioral invariants:
 * - Uses `pi-tui` `matchesKey` / `decodePrintableKey` for full Kitty protocol (flags 7) + legacy compatibility
 * - `capturesViewportInput = false` so PageUp/PageDown continue scrolling conversation transcript
 * - Zero bold SGR codes, calibrated Nerd Font icon spacing (`extensions/shared/icons.ts`), pure ASCII `...`
 * - Zero line overflow at any width, honoring `pi-btw` Safe Area (`occludedRightCols`)
 * - Pure View over the canonical MVU `InterviewModel` (all mutations flow through `dispatch`)
 */
export class InterviewTuiComponent implements Component, Focusable {
	focused = false;
	capturesViewportInput = false;

	private model: InterviewModel;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly callbacks: InterviewTuiCallbacks;
	private readonly getOccludedRightCols: () => number;

	private textCursor = 0;
	private lastEditKey = "";
	private hitRegions: HitRegion[] = [];

	constructor(options: {
		tui: TUI;
		theme: Theme;
		initialModel: InterviewModel;
		callbacks: InterviewTuiCallbacks;
		getOccludedRightCols?: () => number;
	}) {
		this.tui = options.tui;
		this.theme = options.theme;
		this.model = options.initialModel;
		this.callbacks = options.callbacks;
		this.getOccludedRightCols = options.getOccludedRightCols ?? (() => 0);
		this.syncCursorToActiveInput(true);
	}

	setModel(next: InterviewModel): void {
		const prevKey = this.activeEditKey(this.model);
		const nextKey = this.activeEditKey(next);
		this.model = next;
		this.syncCursorToActiveInput(prevKey !== nextKey);
		this.tui.requestRender();
	}

	getModel(): InterviewModel {
		return this.model;
	}

	invalidate(): void {
		// Recomputed cleanly on render
	}

	private activeQuestion(): InterviewQuestion | undefined {
		return this.model.request.questions[this.model.activeTab];
	}

	private isOnSubmitTab(): boolean {
		return this.model.activeTab >= submitTabIndex(this.model.request);
	}

	private activeEditKey(m: InterviewModel): string {
		if (m.collapsed || m.inputMode === "navigate") return "";
		const q = m.request.questions[m.activeTab];
		return `${m.inputMode}:${q?.id ?? "submit"}`;
	}

	private getActiveEditBuffer(): { value: string; multiline: boolean } | undefined {
		const m = this.model;
		if (m.collapsed || m.inputMode === "navigate") return undefined;
		if (m.inputMode === "global_note") {
			return { value: m.globalNote, multiline: true };
		}
		const q = this.activeQuestion();
		if (!q) return undefined;
		const draft = m.drafts[q.id] ?? createEmptyDraft(q);
		if (m.inputMode === "note") {
			return { value: draft.note, multiline: true };
		}
		if (q.type === "text") {
			return { value: draft.textValue, multiline: q.multiline };
		}
		return { value: draft.customText, multiline: false };
	}

	private writeActiveEditBuffer(nextValue: string): void {
		const m = this.model;
		if (m.inputMode === "global_note") {
			this.callbacks.dispatch({ type: "set_global_note", note: nextValue });
			return;
		}
		const q = this.activeQuestion();
		if (!q) return;
		if (m.inputMode === "note") {
			this.callbacks.dispatch({ type: "set_question_note", questionId: q.id, note: nextValue });
			return;
		}
		if (q.type === "text") {
			this.callbacks.dispatch({ type: "set_text", questionId: q.id, value: nextValue });
			return;
		}
		this.callbacks.dispatch({
			type: "set_custom_text",
			questionId: q.id,
			text: nextValue,
			enable: true,
		});
	}

	private syncCursorToActiveInput(resetToEnd: boolean): void {
		const key = this.activeEditKey(this.model);
		const buf = this.getActiveEditBuffer();
		if (!key || !buf) {
			this.lastEditKey = "";
			this.textCursor = 0;
			return;
		}
		if (resetToEnd || key !== this.lastEditKey) {
			this.lastEditKey = key;
			this.textCursor = buf.value.length;
		} else {
			this.textCursor = Math.max(0, Math.min(buf.value.length, this.textCursor));
		}
	}

	private requestEscapeCancel(): void {
		if (hasAnyDraftContent(this.model) && !this.model.pendingCancelConfirm) {
			this.callbacks.dispatch({ type: "arm_cancel_confirm" });
			return;
		}
		this.callbacks.dispatch({ type: "cancel", surface: "tui", reason: "Cancelled with Esc" });
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "wheel") {
			const delta = event.wheelDelta ?? 0;
			if (delta !== 0 && !this.model.collapsed && this.model.inputMode === "navigate") {
				this.callbacks.dispatch({ type: "move_cursor", delta: delta > 0 ? 1 : -1 });
				return { handled: true, render: true };
			}
			return { handled: true, render: false };
		}

		if (event.type === "click" && event.button === "left") {
			const hit = this.hitRegions.find((r) => r.row === event.y && event.x >= r.x0 && event.x < r.x1);
			if (hit) {
				this.executeHitAction(hit);
				return { handled: true, focus: true, render: true };
			}
		}

		if (event.type === "press" && event.button === "left") {
			return { handled: true, focus: true, render: true };
		}
		return { handled: true, render: false };
	}

	private executeHitAction(hit: HitRegion): void {
		const q = this.activeQuestion();
		switch (hit.action) {
			case "collapse":
				this.callbacks.dispatch({ type: "toggle_collapse" });
				break;
			case "glimpse":
				this.callbacks.onOpenGlimpse();
				break;
			case "web":
				this.callbacks.onOpenWeb?.();
				break;
			case "prev_tab":
				this.callbacks.dispatch({ type: "prev_tab" });
				break;
			case "next_tab":
				this.callbacks.dispatch({ type: "next_tab" });
				break;
			case "tab":
				if (hit.index !== undefined) {
					this.callbacks.dispatch({ type: "focus_tab", tabIndex: hit.index });
				}
				break;
			case "option":
				if (q && hit.index !== undefined) {
					this.callbacks.dispatch({ type: "set_cursor", index: hit.index });
					this.activateQuestionRow(q, hit.index);
				}
				break;
			case "submit_action":
				this.callbacks.dispatch({ type: "submit", surface: "tui" });
				break;
			case "note":
				if (this.isOnSubmitTab()) {
					if (this.model.request.allowGlobalNote) {
						this.callbacks.dispatch({ type: "enter_mode", mode: "global_note" });
					}
				} else {
					this.callbacks.dispatch({ type: "enter_mode", mode: "note" });
				}
				break;
		}
	}

	private activateQuestionRow(q: InterviewQuestion, rowIndex: number): void {
		const singleQuestionFastSubmit = this.model.request.questions.length === 1;

		if (q.type === "single") {
			if (rowIndex < q.options.length) {
				const opt = q.options[rowIndex]!;
				this.callbacks.dispatch({
					type: "select_single",
					questionId: q.id,
					value: opt.value,
					advance: !singleQuestionFastSubmit,
				});
				if (singleQuestionFastSubmit) {
					this.callbacks.dispatch({ type: "submit", surface: "tui" });
				}
			} else if (q.allowCustom) {
				this.callbacks.dispatch({ type: "enter_mode", mode: "custom" });
			}
			return;
		}

		if (q.type === "multi") {
			if (rowIndex < q.options.length) {
				const opt = q.options[rowIndex]!;
				this.callbacks.dispatch({ type: "toggle_multi", questionId: q.id, value: opt.value });
			} else if (q.allowCustom) {
				this.callbacks.dispatch({ type: "enter_mode", mode: "custom" });
			}
			return;
		}

		if (q.type === "confirm") {
			if (rowIndex === 0 || rowIndex === 1) {
				this.callbacks.dispatch({
					type: "set_confirm",
					questionId: q.id,
					confirmed: rowIndex === 0,
					advance: !singleQuestionFastSubmit,
				});
				if (singleQuestionFastSubmit) {
					this.callbacks.dispatch({ type: "submit", surface: "tui" });
				}
			} else if (q.allowCustom) {
				this.callbacks.dispatch({ type: "enter_mode", mode: "custom" });
			}
		}
	}

	handleInput(data: string): void {
		if (!data || isKeyRelease(data)) return;

		if (matchesKey(data, Key.ctrl("c")) || data === "\x03") {
			this.callbacks.dispatch({ type: "cancel", surface: "tui", reason: "Aborted with Ctrl+C" });
			return;
		}

		if (isCollapseShortcut(data)) {
			this.callbacks.dispatch({ type: "toggle_collapse" });
			return;
		}

		if (isGlimpseShortcut(data)) {
			this.callbacks.onOpenGlimpse();
			return;
		}

		if (isSubmitShortcut(data)) {
			this.callbacks.dispatch({ type: "submit", surface: "tui" });
			return;
		}

		if (this.model.collapsed) {
			const keyChar = extractSingleKeyChar(data);
			if (isEnterKey(data) || matchesKey(data, Key.space)) {
				this.callbacks.dispatch({ type: "toggle_collapse" });
			} else if (isEscapeKey(data)) {
				this.requestEscapeCancel();
			} else if (keyChar === "g" || keyChar === "G") {
				this.callbacks.onOpenGlimpse();
			}
			return;
		}

		// Tab / Shift+Tab / Alt+Left / Alt+Right switch questions on EVERY tab, including text inputs!
		if (isPrevTabShortcut(data)) {
			this.callbacks.dispatch({ type: "prev_tab" });
			return;
		}
		if (isNextTabShortcut(data)) {
			this.callbacks.dispatch({ type: "next_tab" });
			return;
		}

		if (this.model.inputMode !== "navigate") {
			this.handleTextEditInput(data);
			return;
		}

		if (isEscapeKey(data)) {
			this.requestEscapeCancel();
			return;
		}

		const keyChar = extractSingleKeyChar(data);

		if (keyChar === "g" || keyChar === "G") {
			this.callbacks.onOpenGlimpse();
			return;
		}
		if (keyChar === "w" || keyChar === "W") {
			this.callbacks.onOpenWeb?.();
			return;
		}

		if (matchesKey(data, Key.left) || keyChar === "h") {
			this.callbacks.dispatch({ type: "prev_tab" });
			return;
		}
		if (matchesKey(data, Key.right) || keyChar === "l") {
			this.callbacks.dispatch({ type: "next_tab" });
			return;
		}
		if (matchesKey(data, Key.up) || keyChar === "k") {
			this.callbacks.dispatch({ type: "move_cursor", delta: -1 });
			return;
		}
		if (matchesKey(data, Key.down) || keyChar === "j") {
			this.callbacks.dispatch({ type: "move_cursor", delta: 1 });
			return;
		}

		if (this.isOnSubmitTab()) {
			this.handleSubmitTabInput(data, keyChar);
			return;
		}

		const q = this.activeQuestion();
		if (!q) return;

		if (keyChar === "n" && q.type !== "confirm") {
			this.callbacks.dispatch({ type: "enter_mode", mode: "note" });
			return;
		}

		if (q.type === "confirm") {
			if (keyChar === "y" || keyChar === "Y") {
				this.activateQuestionRow(q, 0);
				return;
			}
			if (keyChar === "n" || keyChar === "N") {
				this.activateQuestionRow(q, 1);
				return;
			}
			if (keyChar === "o" || keyChar === "O") {
				if (q.allowCustom) this.callbacks.dispatch({ type: "enter_mode", mode: "custom" });
				return;
			}
			if (keyChar === "m" || keyChar === "M") {
				this.callbacks.dispatch({ type: "enter_mode", mode: "note" });
				return;
			}
		}

		if (keyChar && keyChar >= "1" && keyChar <= "9") {
			const idx = Number(keyChar) - 1;
			if (q.type === "single" || q.type === "multi") {
				if (idx < q.options.length) {
					this.callbacks.dispatch({ type: "set_cursor", index: idx });
					this.activateQuestionRow(q, idx);
					return;
				}
				if (idx === q.options.length && q.allowCustom) {
					this.callbacks.dispatch({ type: "set_cursor", index: idx });
					this.callbacks.dispatch({ type: "enter_mode", mode: "custom" });
					return;
				}
			} else if (q.type === "confirm" && idx <= (q.allowCustom ? 2 : 1)) {
				this.callbacks.dispatch({ type: "set_cursor", index: idx });
				this.activateQuestionRow(q, idx);
				return;
			}
		}

		const cur = this.model.cursorByTab[this.model.activeTab] ?? 0;

		if (matchesKey(data, Key.space)) {
			if (q.type === "multi") {
				this.activateQuestionRow(q, cur);
				return;
			}
			if (q.type === "single" && cur < q.options.length) {
				this.activateQuestionRow(q, cur);
				return;
			}
			if (q.type === "confirm" && (cur === 0 || cur === 1)) {
				this.activateQuestionRow(q, cur);
				return;
			}
		}

		if (isEnterKey(data)) {
			if (q.type === "info") {
				this.callbacks.dispatch({ type: "next_tab" });
				return;
			}
			if (q.type === "multi") {
				if (cur === q.options.length && q.allowCustom) {
					this.callbacks.dispatch({ type: "enter_mode", mode: "custom" });
				} else {
					const draft = this.model.drafts[q.id];
					const hasAny = (draft?.multiSelected.length ?? 0) > 0 || Boolean(draft?.customText.trim());
					if (!hasAny && cur < q.options.length) {
						this.activateQuestionRow(q, cur);
					} else {
						this.callbacks.dispatch({ type: "next_tab" });
					}
				}
				return;
			}
			this.activateQuestionRow(q, cur);
		}
	}

	private handleSubmitTabInput(data: string, keyChar: string | undefined): void {
		if (keyChar === "n" || keyChar === "N") {
			if (this.model.request.allowGlobalNote) {
				this.callbacks.dispatch({ type: "enter_mode", mode: "global_note" });
			}
			return;
		}
		if (keyChar === "s" || keyChar === "S" || keyChar === "1" || isEnterKey(data) || matchesKey(data, Key.space)) {
			this.callbacks.dispatch({ type: "submit", surface: "tui" });
		}
	}

	private handleTextEditInput(data: string): void {
		const buf = this.getActiveEditBuffer();
		if (!buf) {
			this.callbacks.dispatch({ type: "exit_mode" });
			return;
		}
		const mode = this.model.inputMode;
		const q = this.activeQuestion();

		if (isEscapeKey(data)) {
			if (q?.type === "text" && mode === "custom") {
				this.requestEscapeCancel();
			} else {
				this.callbacks.dispatch({ type: "exit_mode" });
			}
			return;
		}

		if (isNewlineModifierKey(data) && buf.multiline) {
			const next = `${buf.value.slice(0, this.textCursor)}\n${buf.value.slice(this.textCursor)}`;
			this.textCursor += 1;
			this.writeActiveEditBuffer(next);
			return;
		}

		if (isEnterKey(data)) {
			if (mode === "note" || mode === "global_note") {
				this.callbacks.dispatch({ type: "exit_mode" });
				return;
			}
			if (q?.type === "text") {
				if (this.model.request.questions.length === 1) {
					this.callbacks.dispatch({ type: "submit", surface: "tui" });
				} else {
					this.callbacks.dispatch({ type: "next_tab" });
				}
				return;
			}
			if (this.model.request.questions.length === 1 && q?.type !== "multi" && buf.value.trim().length > 0) {
				this.callbacks.dispatch({ type: "submit", surface: "tui" });
			} else if (q?.type === "multi") {
				this.callbacks.dispatch({ type: "exit_mode" });
			} else {
				this.callbacks.dispatch({ type: "next_tab" });
			}
			return;
		}

		if (matchesKey(data, Key.backspace) || data === "\x7f" || data === "\b") {
			if (this.textCursor > 0) {
				const next = `${buf.value.slice(0, this.textCursor - 1)}${buf.value.slice(this.textCursor)}`;
				this.textCursor -= 1;
				this.writeActiveEditBuffer(next);
			}
			return;
		}

		if (matchesKey(data, Key.delete)) {
			if (this.textCursor < buf.value.length) {
				const next = `${buf.value.slice(0, this.textCursor)}${buf.value.slice(this.textCursor + 1)}`;
				this.writeActiveEditBuffer(next);
			}
			return;
		}

		if (matchesKey(data, Key.left)) {
			if (this.textCursor > 0) {
				this.textCursor -= 1;
				this.tui.requestRender();
			}
			return;
		}
		if (matchesKey(data, Key.right)) {
			if (this.textCursor < buf.value.length) {
				this.textCursor += 1;
				this.tui.requestRender();
			}
			return;
		}
		if (matchesKey(data, Key.home) || matchesKey(data, Key.ctrl("a"))) {
			this.textCursor = 0;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, Key.end) || matchesKey(data, Key.ctrl("e"))) {
			this.textCursor = buf.value.length;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, Key.ctrl("u"))) {
			const next = buf.value.slice(this.textCursor);
			this.textCursor = 0;
			this.writeActiveEditBuffer(next);
			return;
		}
		if (matchesKey(data, Key.ctrl("k"))) {
			const next = buf.value.slice(0, this.textCursor);
			this.writeActiveEditBuffer(next);
			return;
		}
		if (matchesKey(data, Key.ctrl("w"))) {
			const before = buf.value.slice(0, this.textCursor);
			const nextBefore = before.replace(/\S+\s*$/, "");
			const next = `${nextBefore}${buf.value.slice(this.textCursor)}`;
			this.textCursor = nextBefore.length;
			this.writeActiveEditBuffer(next);
			return;
		}

		// Up/Down on single-line text question lets users escape back to prev/next tab intuitively if desired?
		// Keep Up/Down harmless inside text edit so users don't accidentally leave while typing; Shift+Tab / Alt+Left / Alt+Right switch tabs.
		if (matchesKey(data, Key.up) || matchesKey(data, Key.down)) {
			return;
		}

		const printable = extractPrintableInput(data);
		if (!printable) return;
		const normalized = buf.multiline ? printable : printable.replace(/\r?\n/g, " ");
		const next = `${buf.value.slice(0, this.textCursor)}${normalized}${buf.value.slice(this.textCursor)}`;
		this.textCursor += normalized.length;
		this.writeActiveEditBuffer(next);
	}

	private renderEditableLine(
		prefix: string,
		value: string,
		placeholder: string,
		innerWidth: number,
		isActiveInput: boolean,
	): string {
		const t = this.theme;
		const prefixCols = visibleWidth(prefix);
		const budget = Math.max(4, innerWidth - prefixCols);
		const flatValue = value.replace(/\r?\n/g, " / ");

		if (!isActiveInput) {
			const display = flatValue
				? t.fg("text", truncateAscii(flatValue, budget))
				: t.fg("dim", truncateAscii(placeholder, budget));
			return `${prefix}${display}`;
		}

		const cursorIdx = Math.max(0, Math.min(value.length, this.textCursor));
		const before = value.slice(0, cursorIdx).replace(/\r?\n/g, " / ");
		const after = value.slice(cursorIdx).replace(/\r?\n/g, " / ");

		if (value.length === 0) {
			const rendered = this.focused
				? `${CURSOR_MARKER}${renderFakeCursor(" ")} ${t.fg("dim", truncateAscii(placeholder, Math.max(1, budget - 2)))}`
				: t.fg("dim", truncateAscii(placeholder, budget));
			return `${prefix}${rendered}`;
		}

		const beforeWidth = visibleWidth(before);
		let visibleBefore = before;
		if (beforeWidth >= budget - 2) {
			visibleBefore = sliceByColumn(before, beforeWidth - (budget - 3), budget - 3, true);
		}
		const remCols = Math.max(0, budget - visibleWidth(visibleBefore) - (this.focused ? 1 : 0));
		const cursorChar = after.length > 0 ? sliceByColumn(after, 0, 1, true) : " ";
		const restAfter = after.length > 0 ? after.slice(cursorChar.length) : "";
		const visibleAfter = remCols > 0 ? sliceByColumn(restAfter, 0, remCols, true) : "";

		if (this.focused) {
			return `${prefix}${t.fg("text", visibleBefore)}${CURSOR_MARKER}${renderFakeCursor(cursorChar)}${t.fg("text", visibleAfter)}`;
		}
		return `${prefix}${t.fg("text", truncateAscii(flatValue, budget))}`;
	}

	render(rawWidth: number): string[] {
		const t = this.theme;
		const sep = renderSep(t);
		const occluded = Math.max(0, Math.floor(this.getOccludedRightCols()));
		const safeWidth = Math.max(32, occluded > 0 && rawWidth - occluded >= 36 ? rawWidth - occluded : rawWidth);
		const innerWidth = Math.max(20, safeWidth - 4);
		this.hitRegions = [];

		const borderColor = this.focused ? "accent" : "borderMuted";
		const topBorder = t.fg(borderColor, `┌${"─".repeat(Math.max(1, safeWidth - 2))}┐`);
		const midRule = t.fg("borderMuted", `├${"─".repeat(Math.max(1, safeWidth - 2))}┤`);
		const bottomBorder = t.fg(borderColor, `└${"─".repeat(Math.max(1, safeWidth - 2))}┘`);
		const frameLine = (content: string): string =>
			`${t.fg(borderColor, "│")} ${padToWidth(content, innerWidth)} ${t.fg(borderColor, "│")}`;

		const answered = countAnsweredQuestions(this.model);
		const answerable = countAnswerableQuestions(this.model.request);
		const total = this.model.request.questions.length;

		if (this.model.collapsed) {
			const expandLabel = "[Expand]";
			let glimpseLabel = "";
			if (this.model.glimpseState === "open") {
				glimpseLabel = "[Glimpse live]";
			} else if (this.model.glimpseState === "closed") {
				glimpseLabel = "[Glimpse]";
			}
			const rightPlain = glimpseLabel ? `${glimpseLabel} ${expandLabel}` : expandLabel;
			const leftBudget = Math.max(8, innerWidth - rightPlain.length - 1);
			const progressText = `${answered}/${answerable}`;
			const lead = `${styledIcon(t, ICONS.progress, "accent")}${t.fg("text", truncateAscii(this.model.request.title, Math.max(4, leftBudget - 10)))} ${t.fg("dim", progressText)}`;
			const gap = Math.max(1, innerWidth - visibleWidth(lead) - rightPlain.length);
			const rightStart = 2 + visibleWidth(lead) + gap;
			const rightRenderedParts: string[] = [];
			let col = rightStart;
			if (glimpseLabel) {
				this.hitRegions.push({ row: 1, x0: col, x1: col + glimpseLabel.length, action: "glimpse" });
				rightRenderedParts.push(
					this.model.glimpseState === "open" ? t.fg("success", glimpseLabel) : t.fg("muted", glimpseLabel),
				);
				col += glimpseLabel.length + 1;
			}
			this.hitRegions.push({ row: 1, x0: col, x1: col + expandLabel.length, action: "collapse" });
			rightRenderedParts.push(t.fg("accent", expandLabel));
			return [topBorder, frameLine(`${lead}${" ".repeat(gap)}${rightRenderedParts.join(" ")}`), bottomBorder];
		}

		const out: string[] = [topBorder];

		// Header row: icon + title + progress ... [Glimpse] [Web] [Fold]
		const headerRowIdx = out.length;
		const rightPills: Array<{ label: string; action: string; tone: "accent" | "success" | "muted" | "dim" }> = [];
		if (this.model.glimpseState === "open") {
			rightPills.push({ label: "[Glimpse live]", action: "glimpse", tone: "success" });
		} else if (this.model.glimpseState === "closed") {
			rightPills.push({ label: "[Glimpse]", action: "glimpse", tone: "muted" });
		}
		if (this.model.webState === "listening") {
			rightPills.push({ label: "[Web live]", action: "web", tone: "success" });
		} else if (this.model.webState === "stopped") {
			rightPills.push({ label: "[Web]", action: "web", tone: "muted" });
		}
		rightPills.push({ label: "[Fold]", action: "collapse", tone: "dim" });

		const rightPlain = rightPills.map((p) => p.label).join(" ");
		const progressPlain = `${answered}/${answerable}`;
		const leadIcon = styledIcon(t, ICONS.progress, this.focused ? "accent" : "dim");
		const leftBudget = Math.max(8, innerWidth - rightPlain.length - 1);
		const titleBudget = Math.max(4, leftBudget - visibleWidth(leadIcon) - progressPlain.length - 2);
		const leftHeader = `${leadIcon}${t.fg("text", truncateAscii(this.model.request.title, titleBudget))} ${t.fg("dim", progressPlain)}`;
		const gapH = Math.max(1, innerWidth - visibleWidth(leftHeader) - rightPlain.length);
		let pillX = 2 + visibleWidth(leftHeader) + gapH;
		const renderedPills: string[] = [];
		for (const pill of rightPills) {
			this.hitRegions.push({ row: headerRowIdx, x0: pillX, x1: pillX + pill.label.length, action: pill.action });
			renderedPills.push(t.fg(pill.tone, pill.label));
			pillX += pill.label.length + 1;
		}
		out.push(frameLine(`${leftHeader}${" ".repeat(gapH)}${renderedPills.join(" ")}`));

		if (this.model.request.description) {
			for (const line of wrapMultiline(this.model.request.description, innerWidth, 2)) {
				out.push(frameLine(t.fg("muted", line)));
			}
		}

		// Tab strip
		const tabRowIdx = out.length;
		const tabParts: string[] = [];
		let tabCol = 2;
		const maxTabLabel = total > 4 ? 12 : 18;
		for (let i = 0; i < total; i++) {
			const q = this.model.request.questions[i]!;
			const isActive = this.model.activeTab === i;
			const hasErr = Boolean(this.model.validationErrors[q.id]);
			const done = isQuestionAnswered(q, this.model.drafts[q.id]);
			const badge = hasErr ? "!" : done ? "+" : "·";
			const rawLabel = `[${badge} ${i + 1}.${truncateAscii(q.label, maxTabLabel)}]`;
			if (tabCol - 2 + rawLabel.length + 1 > innerWidth && tabParts.length > 0) break;
			this.hitRegions.push({ row: tabRowIdx, x0: tabCol, x1: tabCol + rawLabel.length, action: "tab", index: i });
			const styled = isActive
				? t.fg("accent", rawLabel)
				: hasErr
					? t.fg("error", rawLabel)
					: done
						? t.fg("success", rawLabel)
						: t.fg("dim", rawLabel);
			tabParts.push(styled);
			tabCol += rawLabel.length + 1;
		}
		const submitRaw = "[Submit]";
		if (tabCol - 2 + submitRaw.length <= innerWidth) {
			this.hitRegions.push({
				row: tabRowIdx,
				x0: tabCol,
				x1: tabCol + submitRaw.length,
				action: "tab",
				index: submitTabIndex(this.model.request),
			});
			tabParts.push(this.isOnSubmitTab() ? t.fg("accent", submitRaw) : t.fg("muted", submitRaw));
		}
		out.push(frameLine(tabParts.join(" ")));
		out.push(midRule);

		if (this.isOnSubmitTab()) {
			this.renderSubmitBody(out, innerWidth, frameLine);
		} else {
			const q = this.activeQuestion();
			if (q) {
				this.renderQuestionBody(q, out, innerWidth, frameLine);
			}
		}

		if (this.model.statusNote) {
			out.push(midRule);
			const tone =
				this.model.pendingCancelConfirm ||
				this.model.glimpseError ||
				Object.keys(this.model.validationErrors).length > 0
					? "amber"
					: "muted";
			out.push(frameLine(paintTone(t, tone, truncateAscii(this.model.statusNote, innerWidth))));
		}

		out.push(midRule);
		out.push(frameLine(this.buildKeyHintLine(innerWidth, sep)));
		out.push(bottomBorder);

		return out;
	}

	private renderQuestionBody(
		q: InterviewQuestion,
		out: string[],
		innerWidth: number,
		frameLine: (content: string) => string,
	): void {
		const t = this.theme;
		const draft = this.model.drafts[q.id] ?? createEmptyDraft(q);
		const cursor = this.model.cursorByTab[this.model.activeTab] ?? 0;

		const typeTag = t.fg("dim", `[${q.type}${q.required ? "" : " optional"}]`);
		const qLines = wrapMultiline(q.question, innerWidth, 3);
		for (let idx = 0; idx < qLines.length; idx++) {
			const line = qLines[idx]!;
			if (idx === 0 && visibleWidth(line) + 1 + visibleWidth(typeTag) <= innerWidth) {
				const gap = innerWidth - visibleWidth(line) - visibleWidth(typeTag);
				out.push(frameLine(`${t.fg("text", line)}${" ".repeat(gap)}${typeTag}`));
			} else {
				out.push(frameLine(t.fg("text", line)));
			}
		}

		if (q.context) {
			for (const line of wrapMultiline(q.context, innerWidth, 2)) {
				out.push(frameLine(t.fg("muted", line)));
			}
		}

		if (q.media && q.media.length > 0) {
			for (const block of q.media) {
				out.push(frameLine(""));
				for (const mLine of renderMediaBlockToTuiLines(block, t, innerWidth)) {
					out.push(frameLine(mLine));
				}
			}
		}

		const err = this.model.validationErrors[q.id];
		if (err) {
			out.push(
				frameLine(`${styledIcon(t, ICONS.warning, "error")}${t.fg("error", truncateAscii(err, innerWidth - 4))}`),
			);
		}

		out.push(frameLine(""));

		if (q.type === "single" || q.type === "multi") {
			let focusedPreview: string | undefined;
			for (let i = 0; i < q.options.length; i++) {
				const opt = q.options[i]!;
				const isCursor = cursor === i && this.model.inputMode === "navigate";
				const isSelected =
					q.type === "single" ? draft.singleSelected === opt.value : draft.multiSelected.includes(opt.value);
				const isRec = q.type === "single" ? q.recommended === opt.value : q.recommended.includes(opt.value);

				const rowIdx = out.length;
				const pointer = isCursor ? t.fg("accent", "> ") : "  ";
				const mark =
					q.type === "single"
						? isSelected
							? t.fg("accent", "(o)")
							: t.fg("dim", "( )")
						: isSelected
							? t.fg("accent", "[x]")
							: t.fg("dim", "[ ]");
				const num = t.fg("dim", `${i + 1}.`);
				const recBadge = isRec ? ` ${t.fg("success", "(Recommended)")}` : "";
				const prefixPlainWidth = 2 + 3 + 1 + `${i + 1}.`.length + 1 + (isRec ? 14 : 0);
				const labelText = truncateAscii(opt.label, Math.max(8, innerWidth - prefixPlainWidth));
				const labelStyled = isCursor || isSelected ? t.fg("text", labelText) : t.fg("muted", labelText);

				this.hitRegions.push({ row: rowIdx, x0: 2, x1: 2 + innerWidth, action: "option", index: i });
				out.push(frameLine(`${pointer}${mark} ${num} ${labelStyled}${recBadge}`));

				if (opt.description) {
					const descLines = wrapMultiline(opt.description, Math.max(8, innerWidth - 7), 2);
					for (const dl of descLines) {
						this.hitRegions.push({ row: out.length, x0: 2, x1: 2 + innerWidth, action: "option", index: i });
						out.push(frameLine(`       ${t.fg("dim", dl)}`));
					}
				}
				if (isCursor && opt.preview) {
					focusedPreview = opt.preview;
				}
			}

			if (q.allowCustom) {
				const customRowIdx = out.length;
				const isCursor = cursor === q.options.length && this.model.inputMode === "navigate";
				const isEditingCustom = this.model.inputMode === "custom";
				const hasCustom = draft.customText.trim().length > 0;
				const pointer = isCursor || isEditingCustom ? t.fg("accent", "> ") : "  ";
				const mark =
					q.type === "single"
						? hasCustom && draft.singleSelected === null
							? t.fg("accent", "(o)")
							: t.fg("dim", "( )")
						: hasCustom
							? t.fg("accent", "[x]")
							: t.fg("dim", "[ ]");
				const prefix = `${pointer}${mark} ${t.fg("dim", "Other:")} `;
				const placeholder =
					q.customPlaceholder ??
					(q.type === "multi" ? "Type custom answer (combined with checked)..." : "Type custom answer...");
				this.hitRegions.push({
					row: customRowIdx,
					x0: 2,
					x1: 2 + innerWidth,
					action: "option",
					index: q.options.length,
				});
				out.push(
					frameLine(this.renderEditableLine(prefix, draft.customText, placeholder, innerWidth, isEditingCustom)),
				);
			}

			if (focusedPreview) {
				out.push(frameLine(""));
				out.push(frameLine(t.fg("dim", "Preview:")));
				for (const pl of wrapMultiline(focusedPreview, Math.max(8, innerWidth - 4), 6)) {
					out.push(frameLine(`  ${t.fg("borderMuted", "│")} ${t.fg("muted", pl)}`));
				}
			}
		} else if (q.type === "confirm") {
			const choices: Array<{ idx: number; label: string; value: boolean; isDefault: boolean }> = [
				{ idx: 0, label: q.confirmLabel, value: true, isDefault: q.defaultValue === true },
				{ idx: 1, label: q.cancelLabel, value: false, isDefault: q.defaultValue === false },
			];
			for (const ch of choices) {
				const isCursor = cursor === ch.idx && this.model.inputMode === "navigate";
				const isSelected = draft.confirmed === ch.value;
				const rowIdx = out.length;
				const pointer = isCursor ? t.fg("accent", "> ") : "  ";
				const mark = isSelected ? t.fg("accent", "(o)") : t.fg("dim", "( )");
				const defBadge = ch.isDefault ? ` ${t.fg("success", "(Default)")}` : "";
				this.hitRegions.push({ row: rowIdx, x0: 2, x1: 2 + innerWidth, action: "option", index: ch.idx });
				out.push(
					frameLine(
						`${pointer}${mark} ${t.fg("dim", `${ch.idx + 1}.`)} ${t.fg(isCursor || isSelected ? "text" : "muted", truncateAscii(ch.label, Math.max(8, innerWidth - 20)))}${defBadge}`,
					),
				);
			}
			if (q.allowCustom) {
				const rowIdx = out.length;
				const isCursor = cursor === 2 && this.model.inputMode === "navigate";
				const isEditingCustom = this.model.inputMode === "custom";
				const pointer = isCursor || isEditingCustom ? t.fg("accent", "> ") : "  ";
				const mark = draft.customText.trim().length > 0 ? t.fg("accent", "(o)") : t.fg("dim", "( )");
				const prefix = `${pointer}${mark} ${t.fg("dim", "Other:")} `;
				this.hitRegions.push({ row: rowIdx, x0: 2, x1: 2 + innerWidth, action: "option", index: 2 });
				out.push(
					frameLine(
						this.renderEditableLine(
							prefix,
							draft.customText,
							q.customPlaceholder ?? "Or explain / qualify your answer...",
							innerWidth,
							isEditingCustom,
						),
					),
				);
			}
		} else if (q.type === "info") {
			out.push(frameLine(t.fg("dim", "Read-only context panel · Press Enter or → to continue.")));
		} else {
			// Text question
			const isEditing = this.model.inputMode === "custom";
			const prefix = `${t.fg("accent", "> ")}`;
			out.push(
				frameLine(
					this.renderEditableLine(
						prefix,
						draft.textValue,
						q.placeholder ?? "Type your response...",
						innerWidth,
						isEditing,
					),
				),
			);
			if (q.multiline) {
				out.push(frameLine(t.fg("dim", "  Shift+Enter newline · Shift+Tab/Tab prev/next · Enter continue")));
			}
		}

		if (draft.attachments.length > 0) {
			out.push(frameLine(""));
			const attNames = draft.attachments.map((a) => a.name).join(", ");
			out.push(
				frameLine(
					`${styledIcon(t, ICONS.folder, "success")}${t.fg("success", `${draft.attachments.length} img attached:`)} ${t.fg("muted", truncateAscii(attNames, Math.max(8, innerWidth - 22)))}`,
				),
			);
		}

		// Per-question note row
		if (this.model.inputMode === "note" || draft.note.trim().length > 0) {
			out.push(frameLine(""));
			const isEditingNote = this.model.inputMode === "note";
			const prefix = `${t.fg("dim", "Note:")} `;
			out.push(
				frameLine(
					this.renderEditableLine(prefix, draft.note, "Optional note for this question...", innerWidth, isEditingNote),
				),
			);
		}
	}

	private renderSubmitQuestionRow(
		out: string[],
		q: InterviewQuestion,
		index: number,
		answer: ReturnType<typeof buildAnswersFromDrafts>[string] | undefined,
		innerWidth: number,
		frameLine: (content: string) => string,
	): void {
		const t = this.theme;
		const draft = this.model.drafts[q.id];
		const answered = isQuestionAnswered(q, draft);
		const summary = formatAnswerSummary(q, answer);
		let statusGlyph = t.fg("dim", "·");
		let valTone: "text" | "amber" | "dim" = "dim";
		if (answered) {
			statusGlyph = t.fg("success", "+");
			valTone = "text";
		} else if (q.required) {
			statusGlyph = paintTone(t, "amber", "!");
			valTone = "amber";
		}
		const labelText = `${index + 1}.${truncateAscii(q.label, 18)}:`;
		const head = `${statusGlyph} ${t.fg("muted", labelText)} `;
		const valBudget = Math.max(6, innerWidth - visibleWidth(head));
		this.hitRegions.push({ row: out.length, x0: 2, x1: 2 + innerWidth, action: "tab", index });
		out.push(frameLine(`${head}${paintTone(t, valTone, truncateAscii(summary, valBudget))}`));
		const trimmedNote = draft?.note.trim();
		if (trimmedNote) {
			const noteText = `note: ${truncateAscii(trimmedNote, Math.max(6, innerWidth - 10))}`;
			out.push(frameLine(`    ${t.fg("dim", noteText)}`));
		}
	}

	private renderSubmitBody(out: string[], innerWidth: number, frameLine: (content: string) => string): void {
		const t = this.theme;
		const answers = buildAnswersFromDrafts(this.model.request, this.model.drafts);

		out.push(frameLine(t.fg("text", "Review answers (click or Shift+Tab / ← to edit):")));
		out.push(frameLine(""));

		for (let i = 0; i < this.model.request.questions.length; i++) {
			const q = this.model.request.questions[i]!;
			if (q.type === "info") continue;
			this.renderSubmitQuestionRow(out, q, i, answers[q.id], innerWidth, frameLine);
		}

		if (
			this.model.request.allowGlobalNote &&
			(this.model.inputMode === "global_note" || this.model.globalNote.trim())
		) {
			out.push(frameLine(""));
			const prefix = `${t.fg("dim", "Global note:")} `;
			out.push(
				frameLine(
					this.renderEditableLine(
						prefix,
						this.model.globalNote,
						"Optional note for the agent...",
						innerWidth,
						this.model.inputMode === "global_note",
					),
				),
			);
		}

		out.push(frameLine(""));
		const submitRowIdx = out.length;
		const submitLabel = "> [Enter] Submit answers";
		this.hitRegions.push({ row: submitRowIdx, x0: 2, x1: 2 + innerWidth, action: "submit_action", index: 0 });
		out.push(frameLine(t.fg("success", submitLabel)));
	}

	private buildKeyHintLine(innerWidth: number, sep: string): string {
		const t = this.theme;
		const parts: string[] = [];

		if (this.model.inputMode === "note" || this.model.inputMode === "global_note") {
			parts.push("Enter save note", "Esc back");
		} else if (this.model.inputMode === "custom") {
			parts.push("Enter next", "Shift+Tab/Tab tabs", "Ctrl+S submit", "Esc back");
		} else if (this.isOnSubmitTab()) {
			parts.push("Enter submit", "←/→ edit");
			if (this.model.request.allowGlobalNote) parts.push("n note");
			if (this.model.glimpseState === "closed" || this.model.glimpseState === "open") parts.push("g glimpse");
			if (this.model.webState === "stopped" || this.model.webState === "listening") parts.push("w web");
			parts.push("Esc cancel");
		} else {
			const q = this.activeQuestion();
			if (q?.type === "info") {
				parts.push("Enter next", "←/→ tabs");
			} else if (q?.type === "multi") {
				parts.push("↑/↓ move", "Space toggle", "Enter next", "←/→ tabs", "n note");
			} else if (q?.type === "confirm") {
				parts.push("↑/↓ or y/n choose", "←/→ tabs", "m note");
			} else {
				parts.push("↑/↓ select", "Enter/Space next", "←/→ tabs", "n note");
			}
			if (this.model.glimpseState === "closed" || this.model.glimpseState === "open") {
				parts.push("g glimpse");
			}
			if (this.model.webState === "stopped" || this.model.webState === "listening") {
				parts.push("w web");
			}
			parts.push("Ctrl+] fold", "Esc cancel");
		}

		const joined = parts.map((p) => t.fg("dim", p)).join(sep);
		return visibleWidth(joined) <= innerWidth ? joined : t.fg("dim", truncateAscii(parts.join(" · "), innerWidth));
	}
}
