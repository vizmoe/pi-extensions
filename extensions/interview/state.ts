import {
	buildAnswersFromDrafts,
	createEmptyDraft,
	type InterviewAction,
	type InterviewAttachment,
	type InterviewQuestion,
	type InterviewRequest,
	type InterviewSurface,
	isAllowedImageMime,
	isQuestionAnswered,
	MAX_ATTACHMENT_BYTES,
	MAX_ATTACHMENTS_PER_QUESTION,
	MAX_TOTAL_ATTACHMENT_BYTES,
	type QuestionDraft,
	validateDraftForSubmit,
} from "./schema.ts";

export type InterviewInputMode = "navigate" | "custom" | "note" | "global_note";
export type GlimpseSurfaceState = "unavailable" | "closed" | "open" | "error";
export type WebSurfaceState = "unavailable" | "stopped" | "listening" | "error";

export interface InterviewSettlement {
	action: InterviewAction;
	surface: InterviewSurface;
	reason?: string;
}

export interface QuestionRevisionInfo {
	revision: number;
	clientId?: string;
}

export interface InterviewModel {
	request: InterviewRequest;
	/** 0..questions.length-1 = question/info tab; questions.length = Submit/Review tab. */
	activeTab: number;
	drafts: Record<string, QuestionDraft>;
	globalNote: string;
	cursorByTab: Record<number, number>;
	inputMode: InterviewInputMode;
	validationErrors: Record<string, string>;
	collapsed: boolean;
	/** Armed by first Esc when unsaved answers exist; second Esc confirms cancellation. */
	pendingCancelConfirm: boolean;
	glimpseState: GlimpseSurfaceState;
	glimpseError?: string;
	webState: WebSurfaceState;
	webUrl?: string;
	sshHint?: string;
	webError?: string;
	statusNote?: string;
	settled?: InterviewSettlement;
	/** Monotonic revision incremented on every state transition for host->guest sync deduplication. */
	revision: number;
	/** Per-question last-edit revision and editor client ID for optimistic concurrency detection. */
	questionRevisions?: Record<string, QuestionRevisionInfo>;
}

export interface SerializableDraftSnapshot {
	version: 1;
	activeTab: number;
	drafts: Record<string, QuestionDraft>;
	globalNote: string;
}

export type InterviewMsg =
	| { type: "focus_tab"; tabIndex: number }
	| { type: "next_tab" }
	| { type: "prev_tab" }
	| { type: "move_cursor"; delta: number }
	| { type: "set_cursor"; index: number }
	| { type: "select_single"; questionId: string; value: string | null; advance?: boolean; clientId?: string }
	| { type: "toggle_multi"; questionId: string; value: string; clientId?: string }
	| { type: "set_confirm"; questionId: string; confirmed: boolean; advance?: boolean; clientId?: string }
	| { type: "set_text"; questionId: string; value: string; clientId?: string }
	| { type: "set_custom_text"; questionId: string; text: string; enable?: boolean; clientId?: string }
	| { type: "set_question_note"; questionId: string; note: string; clientId?: string }
	| { type: "add_attachment"; questionId: string; attachment: InterviewAttachment; clientId?: string }
	| { type: "remove_attachment"; questionId: string; attachmentId: string; clientId?: string }
	| { type: "set_global_note"; note: string }
	| { type: "enter_mode"; mode: InterviewInputMode }
	| { type: "exit_mode" }
	| { type: "toggle_collapse" }
	| { type: "arm_cancel_confirm" }
	| { type: "glimpse_status"; state: GlimpseSurfaceState; error?: string }
	| { type: "web_status"; state: WebSurfaceState; url?: string; sshHint?: string; error?: string }
	| { type: "set_status_note"; note?: string }
	| {
			type: "apply_external_draft";
			drafts: Record<string, Partial<QuestionDraft>>;
			globalNote?: string;
			activeTab?: number;
			clientId?: string;
	  }
	| { type: "submit"; surface: InterviewSurface }
	| { type: "decline"; surface: InterviewSurface; reason?: string }
	| { type: "cancel"; surface: InterviewSurface; reason?: string };

export function submitTabIndex(request: InterviewRequest): number {
	return request.questions.length;
}

export function totalTabs(request: InterviewRequest): number {
	return request.questions.length + 1;
}

/** Deterministic fingerprint used to match a re-opened questionnaire with a saved cancelled draft. */
export function requestFingerprint(request: InterviewRequest): string {
	const parts = [request.title, ...request.questions.map((q) => `${q.id}:${q.type}:${q.question}`)];
	return parts.join("|");
}

/** Number of navigable rows on a question tab (options + optional custom row). */
export function optionRowCountForQuestion(question: InterviewQuestion): number {
	if (question.type === "single" || question.type === "multi") {
		return question.options.length + (question.allowCustom ? 1 : 0);
	}
	if (question.type === "confirm") {
		return 2 + (question.allowCustom ? 1 : 0);
	}
	return 1;
}

export function initialCursorForQuestion(question: InterviewQuestion): number {
	if (question.type === "single" && question.recommended) {
		const idx = question.options.findIndex((o) => o.value === question.recommended);
		return Math.max(idx, 0);
	}
	if (question.type === "multi" && question.recommended.length > 0) {
		const idx = question.options.findIndex((o) => o.value === question.recommended[0]);
		return Math.max(idx, 0);
	}
	if (question.type === "confirm" && question.defaultValue === false) {
		return 1;
	}
	return 0;
}

export function createInitialModel(
	request: InterviewRequest,
	options: {
		preselectRecommended?: boolean;
		glimpseAvailable?: boolean;
		webAvailable?: boolean;
	} = {},
): InterviewModel {
	const drafts: Record<string, QuestionDraft> = {};
	const cursorByTab: Record<number, number> = {};
	const preselect = Boolean(options.preselectRecommended);

	for (let i = 0; i < request.questions.length; i++) {
		const q = request.questions[i]!;
		drafts[q.id] = createEmptyDraft(q, preselect);
		cursorByTab[i] = initialCursorForQuestion(q);
	}
	cursorByTab[submitTabIndex(request)] = 0;

	return {
		request,
		activeTab: 0,
		drafts,
		globalNote: "",
		cursorByTab,
		inputMode: request.questions[0]?.type === "text" ? "custom" : "navigate",
		validationErrors: {},
		collapsed: false,
		pendingCancelConfirm: false,
		glimpseState: options.glimpseAvailable ? "closed" : "unavailable",
		webState: options.webAvailable ? "stopped" : "unavailable",
		revision: 0,
		questionRevisions: {},
	};
}

export function hasAnyDraftContent(model: InterviewModel): boolean {
	if (model.globalNote.trim().length > 0) return true;
	for (const q of model.request.questions) {
		const d = model.drafts[q.id];
		if (!d) continue;
		if (d.singleSelected !== null) return true;
		if (d.multiSelected.length > 0) return true;
		if (d.confirmed !== null) return true;
		if (d.customText.trim().length > 0) return true;
		if (d.note.trim().length > 0) return true;
		if (d.attachments.length > 0) return true;
		if (q.type === "text") {
			const baseline = (q.defaultValue ?? "").trim();
			if (d.textValue.trim().length > 0 && d.textValue.trim() !== baseline) return true;
		}
	}
	return false;
}

export function serializeDraftSnapshot(model: InterviewModel): SerializableDraftSnapshot {
	const drafts: Record<string, QuestionDraft> = {};
	for (const q of model.request.questions) {
		const d = model.drafts[q.id] ?? createEmptyDraft(q);
		drafts[q.id] = {
			singleSelected: d.singleSelected,
			multiSelected: [...d.multiSelected],
			textValue: d.textValue,
			confirmed: d.confirmed,
			customEnabled: d.customEnabled,
			customText: d.customText,
			note: d.note,
			attachments: d.attachments.map((a) => ({ ...a })),
		};
	}
	return {
		version: 1,
		activeTab: model.activeTab,
		drafts,
		globalNote: model.globalNote,
	};
}

export function hydrateDraftSnapshot(model: InterviewModel, snapshot: SerializableDraftSnapshot): InterviewModel {
	const hydrated = reduceInterview(model, {
		type: "apply_external_draft",
		drafts: snapshot.drafts,
		globalNote: snapshot.globalNote,
		activeTab: snapshot.activeTab,
	});
	return {
		...hydrated,
		inputMode: defaultInputModeForTab(hydrated.request, hydrated.activeTab),
	};
}

export function countAnswerableQuestions(request: InterviewRequest): number {
	return request.questions.filter((q) => q.type !== "info").length;
}

export function countAnsweredQuestions(model: InterviewModel): number {
	let count = 0;
	for (const q of model.request.questions) {
		if (q.type === "info") continue;
		if (isQuestionAnswered(q, model.drafts[q.id])) count += 1;
	}
	return count;
}

function clampTab(request: InterviewRequest, tab: number): number {
	return Math.max(0, Math.min(submitTabIndex(request), Math.floor(tab)));
}

function defaultInputModeForTab(request: InterviewRequest, tabIndex: number): InterviewInputMode {
	const q = request.questions[tabIndex];
	return q?.type === "text" ? "custom" : "navigate";
}

export function decodedBase64Bytes(cleanB64: string): number {
	const padding = cleanB64.endsWith("==") ? 2 : cleanB64.endsWith("=") ? 1 : 0;
	return Math.max(0, Math.floor((cleanB64.length * 3) / 4) - padding);
}

export function computeTotalAttachmentBytes(
	drafts: Readonly<Record<string, QuestionDraft>>,
	exclude?: { questionId: string; attachmentId: string },
): number {
	let total = 0;
	for (const [qid, draft] of Object.entries(drafts)) {
		if (!draft?.attachments) continue;
		for (const att of draft.attachments) {
			if (exclude && qid === exclude.questionId && att.id === exclude.attachmentId) continue;
			total += Math.max(att.bytes, decodedBase64Bytes(att.dataBase64));
		}
	}
	return total;
}

export function sanitizeAttachment(raw: unknown): InterviewAttachment | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const rec = raw as Record<string, unknown>;
	if (typeof rec.id !== "string" || !rec.id.trim()) return undefined;
	if (typeof rec.name !== "string" || !rec.name.trim()) return undefined;
	if (!isAllowedImageMime(rec.mimeType)) return undefined;
	if (typeof rec.dataBase64 !== "string" || rec.dataBase64.length === 0) return undefined;
	const cleanB64 = rec.dataBase64.replace(/\s+/g, "");
	if (!/^[A-Za-z0-9+/=]+$/.test(cleanB64)) return undefined;
	const rawBytes = decodedBase64Bytes(cleanB64);
	if (rawBytes <= 0 || rawBytes > MAX_ATTACHMENT_BYTES) return undefined;
	return {
		id: rec.id.trim().slice(0, 64),
		name: rec.name.trim().slice(0, 120),
		mimeType: rec.mimeType,
		dataBase64: cleanB64,
		bytes: rawBytes,
	};
}

function applyCustomTextPatch(
	allowCustom: boolean,
	next: QuestionDraft,
	patch: Partial<QuestionDraft>,
	clearSingleOnCustom: boolean,
): void {
	if (!allowCustom || typeof patch.customText !== "string") return;
	next.customText = patch.customText;
	next.customEnabled = patch.customEnabled ?? patch.customText.trim().length > 0;
	if (clearSingleOnCustom && next.customText.trim().length > 0 && patch.singleSelected === undefined) {
		next.singleSelected = null;
	}
}

function applySinglePatch(
	question: Extract<InterviewQuestion, { type: "single" }>,
	next: QuestionDraft,
	patch: Partial<QuestionDraft>,
): void {
	let selectedFixed = false;
	if (patch.singleSelected === null) {
		next.singleSelected = null;
	} else if (
		typeof patch.singleSelected === "string" &&
		question.options.some((o) => o.value === patch.singleSelected)
	) {
		next.singleSelected = patch.singleSelected;
		selectedFixed = true;
	}
	if (selectedFixed && patch.customEnabled !== true) {
		next.customEnabled = false;
		next.customText = "";
		return;
	}
	if (patch.customEnabled === false) {
		next.customEnabled = false;
		next.customText = "";
		return;
	}
	applyCustomTextPatch(question.allowCustom, next, patch, true);
}

function applyMultiPatch(
	question: Extract<InterviewQuestion, { type: "multi" }>,
	next: QuestionDraft,
	patch: Partial<QuestionDraft>,
): void {
	if (Array.isArray(patch.multiSelected)) {
		const valid = new Set(question.options.map((o) => o.value));
		const deduped = [...new Set(patch.multiSelected.filter((v) => typeof v === "string" && valid.has(v)))];
		next.multiSelected = deduped;
	}
	applyCustomTextPatch(question.allowCustom, next, patch, false);
}

function applyConfirmPatch(
	question: Extract<InterviewQuestion, { type: "confirm" }>,
	next: QuestionDraft,
	patch: Partial<QuestionDraft>,
): void {
	if (patch.confirmed === true || patch.confirmed === false || patch.confirmed === null) {
		next.confirmed = patch.confirmed;
	}
	applyCustomTextPatch(question.allowCustom, next, patch, false);
}

function sanitizeAttachmentList(
	rawAttachments: readonly unknown[],
	maxTotalBytes = MAX_TOTAL_ATTACHMENT_BYTES,
): { attachments: InterviewAttachment[]; usedBytes: number; budgetExceeded: boolean } {
	const validAtts: InterviewAttachment[] = [];
	const seen = new Set<string>();
	let usedBytes = 0;
	let budgetExceeded = false;
	for (const item of rawAttachments) {
		if (validAtts.length >= MAX_ATTACHMENTS_PER_QUESTION) break;
		const clean = sanitizeAttachment(item);
		if (!clean || seen.has(clean.id)) continue;
		if (usedBytes + clean.bytes > maxTotalBytes) {
			budgetExceeded = true;
			continue;
		}
		seen.add(clean.id);
		usedBytes += clean.bytes;
		validAtts.push(clean);
	}
	return { attachments: validAtts, usedBytes, budgetExceeded };
}

function sanitizeDraftPatch(
	question: InterviewQuestion,
	base: QuestionDraft,
	patch: Partial<QuestionDraft>,
	remainingTotalBytes = MAX_TOTAL_ATTACHMENT_BYTES,
): { draft: QuestionDraft; attachmentBytes: number; budgetExceeded: boolean } {
	const next: QuestionDraft = {
		singleSelected: base.singleSelected,
		multiSelected: [...base.multiSelected],
		textValue: base.textValue,
		confirmed: base.confirmed,
		customEnabled: base.customEnabled,
		customText: base.customText,
		note: base.note,
		attachments: base.attachments.map((a) => ({ ...a })),
	};

	if (question.type === "single") {
		applySinglePatch(question, next, patch);
	} else if (question.type === "multi") {
		applyMultiPatch(question, next, patch);
	} else if (question.type === "text" && typeof patch.textValue === "string") {
		next.textValue = patch.textValue;
	} else if (question.type === "confirm") {
		applyConfirmPatch(question, next, patch);
	}

	let attachmentBytes = 0;
	let budgetExceeded = false;
	if (question.allowAttachments && Array.isArray(patch.attachments)) {
		const sanitized = sanitizeAttachmentList(patch.attachments, remainingTotalBytes);
		next.attachments = sanitized.attachments;
		attachmentBytes = sanitized.usedBytes;
		budgetExceeded = sanitized.budgetExceeded;
	} else {
		for (const att of next.attachments) {
			attachmentBytes += Math.max(att.bytes, decodedBase64Bytes(att.dataBase64));
		}
	}

	if (typeof patch.note === "string") {
		next.note = patch.note;
	}
	return { draft: next, attachmentBytes, budgetExceeded };
}

function areDraftsEqual(a: QuestionDraft, b: QuestionDraft): boolean {
	if (
		a.singleSelected !== b.singleSelected ||
		a.textValue !== b.textValue ||
		a.confirmed !== b.confirmed ||
		a.customEnabled !== b.customEnabled ||
		a.customText !== b.customText ||
		a.note !== b.note ||
		a.multiSelected.length !== b.multiSelected.length ||
		a.attachments.length !== b.attachments.length
	) {
		return false;
	}
	for (let i = 0; i < a.multiSelected.length; i++) {
		if (a.multiSelected[i] !== b.multiSelected[i]) return false;
	}
	for (let i = 0; i < a.attachments.length; i++) {
		const aa = a.attachments[i]!;
		const bb = b.attachments[i]!;
		if (
			aa.id !== bb.id ||
			aa.name !== bb.name ||
			aa.mimeType !== bb.mimeType ||
			aa.bytes !== bb.bytes ||
			aa.dataBase64 !== bb.dataBase64
		) {
			return false;
		}
	}
	return true;
}

function withQuestionRevision(
	current: Record<string, QuestionRevisionInfo> | undefined,
	questionId: string,
	prevDraft: QuestionDraft,
	nextDraft: QuestionDraft,
	nextRevision: number,
	clientId?: string,
): Record<string, QuestionRevisionInfo> {
	if (areDraftsEqual(prevDraft, nextDraft)) {
		return current ?? {};
	}
	return {
		...(current ?? {}),
		[questionId]: {
			revision: nextRevision,
			...(clientId ? { clientId } : {}),
		},
	};
}

function totalBudgetExceededNote(): string {
	return `Total attachment budget exceeded (max ${Math.round(MAX_TOTAL_ATTACHMENT_BYTES / (1024 * 1024))} MiB across all questions).`;
}

function clearValidationError(errors: Record<string, string>, questionId: string): Record<string, string> {
	if (!(questionId in errors)) return errors;
	const copy = { ...errors };
	delete copy[questionId];
	return copy;
}

function clearCancelArm(model: InterviewModel): Pick<InterviewModel, "pendingCancelConfirm" | "statusNote"> {
	if (!model.pendingCancelConfirm) {
		return { pendingCancelConfirm: false, statusNote: model.statusNote };
	}
	return { pendingCancelConfirm: false, statusNote: undefined };
}

/**
 * Pure Model-View-Update (MVU) reducer for `pi-interview`.
 * Every TUI event, Glimpse guest message, Web HTTP message, and controller lifecycle action passes through here.
 */
export function reduceInterview(model: InterviewModel, msg: InterviewMsg): InterviewModel {
	if (model.settled) return model;

	switch (msg.type) {
		case "focus_tab": {
			const nextTab = clampTab(model.request, msg.tabIndex);
			return {
				...model,
				...clearCancelArm(model),
				activeTab: nextTab,
				inputMode: defaultInputModeForTab(model.request, nextTab),
				collapsed: false,
				revision: model.revision + 1,
			};
		}

		case "next_tab": {
			const count = totalTabs(model.request);
			const nextTab = (model.activeTab + 1) % count;
			return {
				...model,
				...clearCancelArm(model),
				activeTab: nextTab,
				inputMode: defaultInputModeForTab(model.request, nextTab),
				collapsed: false,
				revision: model.revision + 1,
			};
		}

		case "prev_tab": {
			const count = totalTabs(model.request);
			const nextTab = (model.activeTab - 1 + count) % count;
			return {
				...model,
				...clearCancelArm(model),
				activeTab: nextTab,
				inputMode: defaultInputModeForTab(model.request, nextTab),
				collapsed: false,
				revision: model.revision + 1,
			};
		}

		case "move_cursor": {
			const q = model.request.questions[model.activeTab];
			const rowCount = q ? optionRowCountForQuestion(q) : 1; // Submit tab: single primary Submit action
			if (rowCount <= 0) return model;
			const cur = model.cursorByTab[model.activeTab] ?? 0;
			const next = (cur + msg.delta + rowCount * 100) % rowCount;
			return {
				...model,
				...clearCancelArm(model),
				cursorByTab: { ...model.cursorByTab, [model.activeTab]: next },
				revision: model.revision + 1,
			};
		}

		case "set_cursor": {
			const q = model.request.questions[model.activeTab];
			const rowCount = q ? optionRowCountForQuestion(q) : 1;
			const clamped = Math.max(0, Math.min(Math.max(0, rowCount - 1), Math.floor(msg.index)));
			return {
				...model,
				...clearCancelArm(model),
				cursorByTab: { ...model.cursorByTab, [model.activeTab]: clamped },
				revision: model.revision + 1,
			};
		}

		case "select_single": {
			const qIdx = model.request.questions.findIndex((q) => q.id === msg.questionId);
			if (qIdx === -1) return model;
			const q = model.request.questions[qIdx]!;
			if (q.type !== "single") return model;
			if (msg.value !== null && !q.options.some((o) => o.value === msg.value)) return model;

			const prev = model.drafts[q.id] ?? createEmptyDraft(q);
			const nextDraft: QuestionDraft = {
				...prev,
				singleSelected: msg.value,
				customEnabled: msg.value === null ? prev.customEnabled : false,
				customText: msg.value === null ? prev.customText : "",
			};
			const nextTab =
				msg.advance && model.activeTab === qIdx ? Math.min(submitTabIndex(model.request), qIdx + 1) : model.activeTab;

			const nextRevision = model.revision + 1;
			return {
				...model,
				...clearCancelArm(model),
				activeTab: nextTab,
				inputMode: nextTab !== model.activeTab ? defaultInputModeForTab(model.request, nextTab) : "navigate",
				drafts: { ...model.drafts, [q.id]: nextDraft },
				validationErrors: clearValidationError(model.validationErrors, q.id),
				revision: nextRevision,
				questionRevisions: withQuestionRevision(
					model.questionRevisions,
					q.id,
					prev,
					nextDraft,
					nextRevision,
					msg.clientId,
				),
			};
		}

		case "toggle_multi": {
			const q = model.request.questions.find((item) => item.id === msg.questionId);
			if (q?.type !== "multi") return model;
			if (!q.options.some((o) => o.value === msg.value)) return model;

			const prev = model.drafts[q.id] ?? createEmptyDraft(q);
			const exists = prev.multiSelected.includes(msg.value);
			let nextSelected: string[];
			let statusNote = model.pendingCancelConfirm ? undefined : model.statusNote;
			if (exists) {
				nextSelected = prev.multiSelected.filter((v) => v !== msg.value);
			} else {
				const customCount = q.allowCustom && prev.customText.trim().length > 0 ? 1 : 0;
				if (q.maxSelections !== undefined && prev.multiSelected.length + customCount >= q.maxSelections) {
					return {
						...model,
						pendingCancelConfirm: false,
						statusNote: `At most ${q.maxSelections} selection(s) allowed for ${q.label}.`,
						revision: model.revision + 1,
					};
				}
				nextSelected = [...prev.multiSelected, msg.value];
				statusNote = undefined;
			}

			const nextDraft: QuestionDraft = { ...prev, multiSelected: nextSelected };
			const nextRevision = model.revision + 1;
			return {
				...model,
				pendingCancelConfirm: false,
				drafts: { ...model.drafts, [q.id]: nextDraft },
				validationErrors: clearValidationError(model.validationErrors, q.id),
				statusNote,
				revision: nextRevision,
				questionRevisions: withQuestionRevision(
					model.questionRevisions,
					q.id,
					prev,
					nextDraft,
					nextRevision,
					msg.clientId,
				),
			};
		}

		case "set_confirm": {
			const qIdx = model.request.questions.findIndex((q) => q.id === msg.questionId);
			if (qIdx === -1) return model;
			const q = model.request.questions[qIdx]!;
			if (q.type !== "confirm") return model;

			const prev = model.drafts[q.id] ?? createEmptyDraft(q);
			const nextDraft: QuestionDraft = {
				...prev,
				confirmed: msg.confirmed,
			};
			const nextTab =
				msg.advance && model.activeTab === qIdx ? Math.min(submitTabIndex(model.request), qIdx + 1) : model.activeTab;

			const nextRevision = model.revision + 1;
			return {
				...model,
				...clearCancelArm(model),
				activeTab: nextTab,
				inputMode: nextTab !== model.activeTab ? defaultInputModeForTab(model.request, nextTab) : "navigate",
				drafts: { ...model.drafts, [q.id]: nextDraft },
				validationErrors: clearValidationError(model.validationErrors, q.id),
				revision: nextRevision,
				questionRevisions: withQuestionRevision(
					model.questionRevisions,
					q.id,
					prev,
					nextDraft,
					nextRevision,
					msg.clientId,
				),
			};
		}

		case "set_text": {
			const q = model.request.questions.find((item) => item.id === msg.questionId);
			if (q?.type !== "text") return model;
			const prev = model.drafts[q.id] ?? createEmptyDraft(q);
			const nextDraft: QuestionDraft = { ...prev, textValue: msg.value };
			const nextRevision = model.revision + 1;
			return {
				...model,
				...clearCancelArm(model),
				drafts: { ...model.drafts, [q.id]: nextDraft },
				validationErrors: clearValidationError(model.validationErrors, q.id),
				revision: nextRevision,
				questionRevisions: withQuestionRevision(
					model.questionRevisions,
					q.id,
					prev,
					nextDraft,
					nextRevision,
					msg.clientId,
				),
			};
		}

		case "set_custom_text": {
			const q = model.request.questions.find((item) => item.id === msg.questionId);
			if (!q || q.type === "text" || q.type === "info" || !q.allowCustom) return model;
			const prev = model.drafts[q.id] ?? createEmptyDraft(q);
			const hasCustom = msg.text.trim().length > 0;
			const nextDraft: QuestionDraft = {
				...prev,
				customText: msg.text,
				customEnabled: msg.enable ?? hasCustom,
				singleSelected: q.type === "single" && hasCustom ? null : prev.singleSelected,
			};
			const nextRevision = model.revision + 1;
			return {
				...model,
				...clearCancelArm(model),
				drafts: { ...model.drafts, [q.id]: nextDraft },
				validationErrors: clearValidationError(model.validationErrors, q.id),
				revision: nextRevision,
				questionRevisions: withQuestionRevision(
					model.questionRevisions,
					q.id,
					prev,
					nextDraft,
					nextRevision,
					msg.clientId,
				),
			};
		}

		case "set_question_note": {
			const q = model.request.questions.find((item) => item.id === msg.questionId);
			if (!q) return model;
			const prev = model.drafts[q.id] ?? createEmptyDraft(q);
			const nextDraft: QuestionDraft = { ...prev, note: msg.note };
			const nextRevision = model.revision + 1;
			return {
				...model,
				...clearCancelArm(model),
				drafts: { ...model.drafts, [q.id]: nextDraft },
				revision: nextRevision,
				questionRevisions: withQuestionRevision(
					model.questionRevisions,
					q.id,
					prev,
					nextDraft,
					nextRevision,
					msg.clientId,
				),
			};
		}

		case "add_attachment": {
			const q = model.request.questions.find((item) => item.id === msg.questionId);
			if (!q?.allowAttachments) return model;
			const clean = sanitizeAttachment(msg.attachment);
			if (!clean) return model;
			const prev = model.drafts[q.id] ?? createEmptyDraft(q);
			const existingWithoutId = prev.attachments.filter((a) => a.id !== clean.id);
			if (existingWithoutId.length >= MAX_ATTACHMENTS_PER_QUESTION) {
				return {
					...model,
					statusNote: `At most ${MAX_ATTACHMENTS_PER_QUESTION} images per question.`,
					revision: model.revision + 1,
				};
			}
			const currentTotalBytes = computeTotalAttachmentBytes(model.drafts, {
				questionId: q.id,
				attachmentId: clean.id,
			});
			if (currentTotalBytes + clean.bytes > MAX_TOTAL_ATTACHMENT_BYTES) {
				return {
					...model,
					statusNote: totalBudgetExceededNote(),
					revision: model.revision + 1,
				};
			}
			const nextAtts = [...existingWithoutId, clean];
			const nextDraft: QuestionDraft = { ...prev, attachments: nextAtts };
			const nextRevision = model.revision + 1;
			return {
				...model,
				...clearCancelArm(model),
				drafts: { ...model.drafts, [q.id]: nextDraft },
				validationErrors: clearValidationError(model.validationErrors, q.id),
				revision: nextRevision,
				questionRevisions: withQuestionRevision(
					model.questionRevisions,
					q.id,
					prev,
					nextDraft,
					nextRevision,
					msg.clientId,
				),
			};
		}

		case "remove_attachment": {
			const q = model.request.questions.find((item) => item.id === msg.questionId);
			if (!q) return model;
			const prev = model.drafts[q.id] ?? createEmptyDraft(q);
			const nextDraft: QuestionDraft = {
				...prev,
				attachments: prev.attachments.filter((a) => a.id !== msg.attachmentId),
			};
			const nextRevision = model.revision + 1;
			return {
				...model,
				...clearCancelArm(model),
				drafts: {
					...model.drafts,
					[q.id]: nextDraft,
				},
				revision: nextRevision,
				questionRevisions: withQuestionRevision(
					model.questionRevisions,
					q.id,
					prev,
					nextDraft,
					nextRevision,
					msg.clientId,
				),
			};
		}

		case "set_global_note": {
			if (!model.request.allowGlobalNote) return model;
			return {
				...model,
				...clearCancelArm(model),
				globalNote: msg.note,
				revision: model.revision + 1,
			};
		}

		case "enter_mode": {
			return {
				...model,
				...clearCancelArm(model),
				inputMode: msg.mode,
				collapsed: false,
				revision: model.revision + 1,
			};
		}

		case "exit_mode": {
			const q = model.request.questions[model.activeTab];
			const fallback: InterviewInputMode = q?.type === "text" && model.inputMode !== "custom" ? "custom" : "navigate";
			return {
				...model,
				...clearCancelArm(model),
				inputMode: fallback,
				revision: model.revision + 1,
			};
		}

		case "toggle_collapse": {
			return {
				...model,
				...clearCancelArm(model),
				collapsed: !model.collapsed,
				inputMode: !model.collapsed ? "navigate" : defaultInputModeForTab(model.request, model.activeTab),
				revision: model.revision + 1,
			};
		}

		case "arm_cancel_confirm": {
			return {
				...model,
				pendingCancelConfirm: true,
				statusNote: "Unsaved answers -- press Esc again to cancel (draft saved for /interview resume).",
				revision: model.revision + 1,
			};
		}

		case "glimpse_status": {
			const note =
				msg.state === "open"
					? "Glimpse window open (synced with TUI)."
					: msg.state === "closed" && model.glimpseState === "open"
						? "Glimpse window closed; drafts kept in TUI."
						: msg.state === "error" && msg.error
							? `Glimpse unavailable: ${msg.error}`
							: model.statusNote;
			return {
				...model,
				glimpseState: msg.state,
				glimpseError: msg.state === "error" ? msg.error : undefined,
				statusNote: note,
				revision: model.revision + 1,
			};
		}

		case "web_status": {
			const note =
				msg.state === "listening" && msg.url
					? msg.sshHint
						? `Web UI: ${msg.url} | Tunnel: ${msg.sshHint}`
						: `Web UI ready: ${msg.url}`
					: msg.state === "error" && msg.error
						? `Web server error: ${msg.error}`
						: model.statusNote;
			return {
				...model,
				webState: msg.state,
				webUrl: msg.state === "listening" ? msg.url : undefined,
				sshHint: msg.state === "listening" ? msg.sshHint : undefined,
				webError: msg.state === "error" ? msg.error : undefined,
				statusNote: note,
				revision: model.revision + 1,
			};
		}

		case "set_status_note": {
			return {
				...model,
				statusNote: msg.note,
				revision: model.revision + 1,
			};
		}

		case "apply_external_draft": {
			const nextDrafts: Record<string, QuestionDraft> = { ...model.drafts };
			const updatingAttachmentQids = new Set<string>();
			for (const q of model.request.questions) {
				const patch = msg.drafts[q.id];
				if (q.allowAttachments && patch && Array.isArray(patch.attachments)) {
					updatingAttachmentQids.add(q.id);
				}
			}

			let untouchedAttachmentBytes = 0;
			for (const q of model.request.questions) {
				if (updatingAttachmentQids.has(q.id)) continue;
				const d = nextDrafts[q.id];
				if (!d) continue;
				for (const att of d.attachments) {
					untouchedAttachmentBytes += Math.max(att.bytes, decodedBase64Bytes(att.dataBase64));
				}
			}

			let remainingBudget = Math.max(0, MAX_TOTAL_ATTACHMENT_BYTES - untouchedAttachmentBytes);
			let budgetExceeded = false;
			const nextRevision = model.revision + 1;
			let nextQuestionRevisions = model.questionRevisions ?? {};

			for (const q of model.request.questions) {
				const patch = msg.drafts[q.id];
				if (!patch) continue;
				const base = nextDrafts[q.id] ?? createEmptyDraft(q);
				const patched = sanitizeDraftPatch(q, base, patch, remainingBudget);
				nextDrafts[q.id] = patched.draft;
				if (updatingAttachmentQids.has(q.id)) {
					remainingBudget = Math.max(0, remainingBudget - patched.attachmentBytes);
					if (patched.budgetExceeded) budgetExceeded = true;
				}
				nextQuestionRevisions = withQuestionRevision(
					nextQuestionRevisions,
					q.id,
					base,
					patched.draft,
					nextRevision,
					msg.clientId,
				);
			}
			const nextGlobalNote =
				model.request.allowGlobalNote && typeof msg.globalNote === "string" ? msg.globalNote : model.globalNote;
			const nextTab = typeof msg.activeTab === "number" ? clampTab(model.request, msg.activeTab) : model.activeTab;

			const cancelCleared = clearCancelArm(model);
			return {
				...model,
				...cancelCleared,
				...(budgetExceeded ? { statusNote: totalBudgetExceededNote() } : {}),
				activeTab: nextTab,
				drafts: nextDrafts,
				globalNote: nextGlobalNote,
				validationErrors: {},
				revision: nextRevision,
				questionRevisions: nextQuestionRevisions,
			};
		}

		case "submit": {
			const errors = validateDraftForSubmit(model.request, model.drafts);
			const invalidIds = Object.keys(errors);
			if (invalidIds.length > 0) {
				const firstInvalidIdx = model.request.questions.findIndex((q) => q.id === invalidIds[0]);
				const targetTab = firstInvalidIdx >= 0 ? firstInvalidIdx : model.activeTab;
				return {
					...model,
					pendingCancelConfirm: false,
					activeTab: targetTab,
					inputMode: defaultInputModeForTab(model.request, targetTab),
					collapsed: false,
					validationErrors: errors,
					statusNote: errors[invalidIds[0]!] ?? "Please complete required questions.",
					revision: model.revision + 1,
				};
			}

			return {
				...model,
				pendingCancelConfirm: false,
				validationErrors: {},
				settled: { action: "accept", surface: msg.surface },
				revision: model.revision + 1,
			};
		}

		case "decline": {
			const reason = msg.reason?.trim();
			return {
				...model,
				pendingCancelConfirm: false,
				settled: {
					action: "decline",
					surface: msg.surface,
					...(reason ? { reason } : {}),
				},
				revision: model.revision + 1,
			};
		}

		case "cancel": {
			const reason = msg.reason?.trim();
			return {
				...model,
				pendingCancelConfirm: false,
				settled: {
					action: "cancel",
					surface: msg.surface,
					...(reason ? { reason } : {}),
				},
				revision: model.revision + 1,
			};
		}
	}
}

export function extractAcceptedAnswers(model: InterviewModel) {
	return buildAnswersFromDrafts(model.request, model.drafts);
}
