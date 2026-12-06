import type { JsonValue } from "@earendil-works/pi-ai";
import { type Static, Type } from "typebox";

export const MAX_INTERVIEW_QUESTIONS = 12;
export const MAX_QUESTION_OPTIONS = 20;
export const MAX_TEXT_LENGTH = 8_000;
export const MAX_SHORT_LABEL_LENGTH = 32;

export const InterviewQuestionTypeSchema = Type.Union([
	Type.Literal("single"),
	Type.Literal("multi"),
	Type.Literal("text"),
	Type.Literal("confirm"),
]);

export type InterviewQuestionType = Static<typeof InterviewQuestionTypeSchema>;

export const InterviewSurfaceHintSchema = Type.Union([
	Type.Literal("auto"),
	Type.Literal("tui"),
	Type.Literal("glimpse"),
]);

export type InterviewSurfaceHint = Static<typeof InterviewSurfaceHintSchema>;

export const InterviewOptionInputSchema = Type.Object({
	label: Type.String({ minLength: 1, description: "Short human-readable option label" }),
	value: Type.Optional(Type.String({ description: "Stable machine value returned on selection (defaults to label)" })),
	description: Type.Optional(Type.String({ description: "One-line trade-off or consequence explanation" })),
	preview: Type.Optional(Type.String({ description: "Optional code/ASCII/config preview shown alongside the option" })),
});

export const InterviewQuestionInputSchema = Type.Object({
	id: Type.String({ minLength: 1, description: "Stable snake_case identifier for this question" }),
	type: InterviewQuestionTypeSchema,
	label: Type.Optional(Type.String({ description: "Short tab label (<= 24 chars), e.g. 'Auth' or 'Cache'" })),
	question: Type.String({ minLength: 1, description: "The clear question prompt shown to the user" }),
	context: Type.Optional(Type.String({ description: "Optional concise context or constraint behind this question" })),
	options: Type.Optional(
		Type.Array(InterviewOptionInputSchema, {
			description: "Choices for 'single' or 'multi' questions (typically 2-5 authored options)",
		}),
	),
	recommended: Type.Optional(
		Type.Array(Type.String(), {
			description: "Recommended option value(s) or label(s) highlighted with a badge",
		}),
	),
	allowCustom: Type.Optional(
		Type.Boolean({
			description: "Allow mixed-initiative custom free-text ('Other') answer (default: true)",
		}),
	),
	customPlaceholder: Type.Optional(Type.String({ description: "Placeholder for custom free-text input" })),
	required: Type.Optional(Type.Boolean({ description: "Whether an answer is required before submit (default: true)" })),
	minSelections: Type.Optional(Type.Number({ minimum: 0, description: "Minimum checked selections for 'multi'" })),
	maxSelections: Type.Optional(Type.Number({ minimum: 1, description: "Maximum checked selections for 'multi'" })),
	placeholder: Type.Optional(Type.String({ description: "Placeholder for 'text' questions" })),
	defaultValue: Type.Optional(Type.String({ description: "Default string value for 'text' questions" })),
	multiline: Type.Optional(Type.Boolean({ description: "Allow Shift+Enter/Alt+Enter multiline input for 'text'" })),
	confirmLabel: Type.Optional(Type.String({ description: "Positive choice label for 'confirm' (default: 'Yes')" })),
	cancelLabel: Type.Optional(Type.String({ description: "Negative choice label for 'confirm' (default: 'No')" })),
	defaultConfirm: Type.Optional(Type.Boolean({ description: "Highlighted default boolean for 'confirm'" })),
});

export const INTERVIEW_PARAMS_SCHEMA = Type.Object({
	title: Type.Optional(Type.String({ description: "Short title for the questionnaire" })),
	description: Type.Optional(Type.String({ description: "Optional brief overview of why input is needed" })),
	questions: Type.Array(InterviewQuestionInputSchema, {
		minItems: 1,
		maxItems: MAX_INTERVIEW_QUESTIONS,
		description: "Ordered list of structured questions to ask in one batched dialog",
	}),
	allowGlobalNote: Type.Optional(
		Type.Boolean({ description: "Allow attaching an overall note on the review/submit step (default: true)" }),
	),
	surface: Type.Optional(
		InterviewSurfaceHintSchema,
	),
});

export type InterviewToolParams = Static<typeof INTERVIEW_PARAMS_SCHEMA>;

export const InterviewActionSchema = Type.Union([
	Type.Literal("accept"),
	Type.Literal("decline"),
	Type.Literal("cancel"),
]);

export type InterviewAction = Static<typeof InterviewActionSchema>;

export const InterviewSurfaceSchema = Type.Union([
	Type.Literal("tui"),
	Type.Literal("glimpse"),
	Type.Literal("rpc"),
	Type.Literal("noninteractive"),
]);

export type InterviewSurface = Static<typeof InterviewSurfaceSchema>;

export const InterviewAnswerSchema = Type.Object({
	type: InterviewQuestionTypeSchema,
	selected: Type.Optional(Type.Union([Type.String(), Type.Null(), Type.Array(Type.String())])),
	selectedLabels: Type.Optional(Type.Array(Type.String())),
	value: Type.Optional(Type.String()),
	confirmed: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
	customText: Type.Optional(Type.String()),
	note: Type.Optional(Type.String()),
});

export const INTERVIEW_OUTPUT_SCHEMA = Type.Object({
	action: InterviewActionSchema,
	surface: InterviewSurfaceSchema,
	answers: Type.Optional(Type.Record(Type.String(), InterviewAnswerSchema)),
	globalNote: Type.Optional(Type.String()),
	reason: Type.Optional(Type.String()),
	elapsedMs: Type.Number(),
});

export interface InterviewOption {
	value: string;
	label: string;
	description?: string;
	preview?: string;
}

interface BaseQuestion {
	id: string;
	label: string;
	question: string;
	context?: string;
	required: boolean;
}

export interface SingleSelectQuestion extends BaseQuestion {
	type: "single";
	options: InterviewOption[];
	recommended?: string;
	allowCustom: boolean;
	customPlaceholder?: string;
}

export interface MultiSelectQuestion extends BaseQuestion {
	type: "multi";
	options: InterviewOption[];
	recommended: string[];
	minSelections?: number;
	maxSelections?: number;
	allowCustom: boolean;
	customPlaceholder?: string;
}

export interface TextQuestion extends BaseQuestion {
	type: "text";
	placeholder?: string;
	defaultValue?: string;
	multiline: boolean;
}

export interface ConfirmQuestion extends BaseQuestion {
	type: "confirm";
	confirmLabel: string;
	cancelLabel: string;
	defaultValue?: boolean;
	allowCustom: boolean;
	customPlaceholder?: string;
}

export type InterviewQuestion =
	| SingleSelectQuestion
	| MultiSelectQuestion
	| TextQuestion
	| ConfirmQuestion;

export interface InterviewRequest {
	title: string;
	description?: string;
	questions: InterviewQuestion[];
	allowGlobalNote: boolean;
	surface: InterviewSurfaceHint;
}

export interface SingleAnswer {
	type: "single";
	selected: string | null;
	selectedLabels?: string[];
	customText?: string;
	note?: string;
}

export interface MultiAnswer {
	type: "multi";
	selected: string[];
	selectedLabels?: string[];
	customText?: string;
	note?: string;
}

export interface TextAnswer {
	type: "text";
	value: string;
	note?: string;
}

export interface ConfirmAnswer {
	type: "confirm";
	confirmed: boolean | null;
	customText?: string;
	note?: string;
}

export type InterviewAnswer = SingleAnswer | MultiAnswer | TextAnswer | ConfirmAnswer;

export type InterviewOutcome =
	| {
			action: "accept";
			surface: InterviewSurface;
			answers: Record<string, InterviewAnswer>;
			globalNote?: string;
			elapsedMs: number;
	  }
	| {
			action: "decline";
			surface: InterviewSurface;
			reason?: string;
			elapsedMs: number;
	  }
	| {
			action: "cancel";
			surface: InterviewSurface;
			reason?: string;
			elapsedMs: number;
	  };

export interface QuestionDraft {
	singleSelected: string | null;
	multiSelected: string[];
	textValue: string;
	confirmed: boolean | null;
	customEnabled: boolean;
	customText: string;
	note: string;
}

export function createEmptyDraft(question: InterviewQuestion, preselectRecommended = false): QuestionDraft {
	if (question.type === "single") {
		return {
			singleSelected: preselectRecommended && question.recommended ? question.recommended : null,
			multiSelected: [],
			textValue: "",
			confirmed: null,
			customEnabled: false,
			customText: "",
			note: "",
		};
	}
	if (question.type === "multi") {
		return {
			singleSelected: null,
			multiSelected: preselectRecommended ? [...question.recommended] : [],
			textValue: "",
			confirmed: null,
			customEnabled: false,
			customText: "",
			note: "",
		};
	}
	if (question.type === "text") {
		return {
			singleSelected: null,
			multiSelected: [],
			textValue: question.defaultValue ?? "",
			confirmed: null,
			customEnabled: false,
			customText: "",
			note: "",
		};
	}
	return {
		singleSelected: null,
		multiSelected: [],
		textValue: "",
		confirmed: preselectRecommended && question.defaultValue !== undefined ? question.defaultValue : null,
		customEnabled: false,
		customText: "",
		note: "",
	};
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function cleanString(value: unknown, maxLen = MAX_TEXT_LENGTH): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (!trimmed) return undefined;
	return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function normalizeQuestionType(raw: unknown, hasOptions: boolean): InterviewQuestionType {
	if (typeof raw === "string") {
		const lower = raw.trim().toLowerCase();
		if (lower === "single" || lower === "single_select" || lower === "radio" || lower === "select") {
			return "single";
		}
		if (lower === "multi" || lower === "multi_select" || lower === "multiselect" || lower === "checkbox") {
			return "multi";
		}
		if (lower === "confirm" || lower === "boolean" || lower === "yes_no" || lower === "yesno") {
			return "confirm";
		}
		if (lower === "text" || lower === "string" || lower === "input" || lower === "free_text") {
			return "text";
		}
	}
	return hasOptions ? "single" : "text";
}

function normalizeOptionsInput(raw: unknown): Static<typeof InterviewOptionInputSchema>[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const out: Static<typeof InterviewOptionInputSchema>[] = [];
	const seenValues = new Set<string>();
	for (const item of raw) {
		if (out.length >= MAX_QUESTION_OPTIONS) break;
		if (typeof item === "string") {
			const label = cleanString(item, 400);
			if (!label) continue;
			const value = seenValues.has(label) ? `${label}_${out.length + 1}` : label;
			seenValues.add(value);
			out.push({ label, value });
			continue;
		}
		const rec = asRecord(item);
		if (!rec) continue;
		const label = cleanString(rec.label ?? rec.title ?? rec.value, 400);
		if (!label) continue;
		const baseValue = cleanString(rec.value, 400) ?? label;
		const value = seenValues.has(baseValue) ? `${baseValue}_${out.length + 1}` : baseValue;
		seenValues.add(value);
		const description = cleanString(rec.description, 1_000);
		const preview = cleanString(rec.preview, 4_000);
		out.push({
			label,
			value,
			...(description ? { description } : {}),
			...(preview ? { preview } : {}),
		});
	}
	return out.length > 0 ? out : undefined;
}

function normalizeRecommendedInput(raw: unknown): string[] | undefined {
	if (typeof raw === "string") {
		const cleaned = cleanString(raw, 400);
		return cleaned ? [cleaned] : undefined;
	}
	if (Array.isArray(raw)) {
		const list = raw
			.map((v) => cleanString(v, 400))
			.filter((v): v is string => Boolean(v));
		return list.length > 0 ? [...new Set(list)] : undefined;
	}
	return undefined;
}

/**
 * Compatibility shim for `ToolDefinition.prepareArguments`:
 * accepts aliases (`single_select`, `boolean`, bare string options, string `recommended`, `header` label)
 * and normalizes them to conform strictly to `INTERVIEW_PARAMS_SCHEMA` before TypeBox validation.
 */
export function prepareInterviewArguments(raw: unknown): InterviewToolParams {
	const rec = asRecord(raw) ?? {};
	const rawQuestions = Array.isArray(rec.questions) ? rec.questions : [];
	const usedIds = new Set<string>();
	const questions: Static<typeof InterviewQuestionInputSchema>[] = [];

	for (let i = 0; i < rawQuestions.length && questions.length < MAX_INTERVIEW_QUESTIONS; i++) {
		const qRec = asRecord(rawQuestions[i]);
		if (!qRec) continue;

		const options = normalizeOptionsInput(qRec.options);
		const type = normalizeQuestionType(qRec.type, Boolean(options && options.length > 0));
		const questionText = cleanString(qRec.question ?? qRec.prompt ?? qRec.title, 2_000) ?? `Question ${i + 1}`;
		const rawId = cleanString(qRec.id, 64) ?? `q${i + 1}`;
		let id = rawId.replace(/[^A-Za-z0-9_-]/g, "_") || `q${i + 1}`;
		if (usedIds.has(id)) {
			id = `${id}_${i + 1}`;
		}
		usedIds.add(id);

		const label = cleanString(qRec.label ?? qRec.header, MAX_SHORT_LABEL_LENGTH);
		const context = cleanString(qRec.context, 2_000);
		const recommended = normalizeRecommendedInput(qRec.recommended);
		const customPlaceholder = cleanString(qRec.customPlaceholder ?? qRec.otherPlaceholder, 200);
		const placeholder = cleanString(qRec.placeholder, 200);
		const confirmLabel = cleanString(qRec.confirmLabel ?? qRec.yesLabel, 64);
		const cancelLabel = cleanString(qRec.cancelLabel ?? qRec.noLabel, 64);

		const defaultValue = typeof qRec.defaultValue === "string" ? qRec.defaultValue : undefined;
		const defaultConfirm =
			typeof qRec.defaultConfirm === "boolean"
				? qRec.defaultConfirm
				: typeof qRec.defaultValue === "boolean"
					? qRec.defaultValue
					: undefined;

		const minSelections =
			typeof qRec.minSelections === "number" && Number.isFinite(qRec.minSelections)
				? Math.max(0, Math.floor(qRec.minSelections))
				: undefined;
		const maxSelections =
			typeof qRec.maxSelections === "number" && Number.isFinite(qRec.maxSelections)
				? Math.max(1, Math.floor(qRec.maxSelections))
				: undefined;

		const normalizedType: InterviewQuestionType =
			(type === "single" || type === "multi") && (!options || options.length === 0) ? "text" : type;

		const entry: Static<typeof InterviewQuestionInputSchema> = {
			id,
			type: normalizedType,
			question: questionText,
			...(label ? { label } : {}),
			...(context ? { context } : {}),
			...(options && (normalizedType === "single" || normalizedType === "multi") ? { options } : {}),
			...(recommended ? { recommended } : {}),
			...(typeof qRec.allowCustom === "boolean" ? { allowCustom: qRec.allowCustom } : {}),
			...(customPlaceholder ? { customPlaceholder } : {}),
			...(typeof qRec.required === "boolean" ? { required: qRec.required } : {}),
			...(minSelections !== undefined ? { minSelections } : {}),
			...(maxSelections !== undefined ? { maxSelections } : {}),
			...(placeholder ? { placeholder } : {}),
			...(defaultValue !== undefined ? { defaultValue } : {}),
			...(typeof qRec.multiline === "boolean" ? { multiline: qRec.multiline } : {}),
			...(confirmLabel ? { confirmLabel } : {}),
			...(cancelLabel ? { cancelLabel } : {}),
			...(defaultConfirm !== undefined ? { defaultConfirm } : {}),
		};
		questions.push(entry);
	}

	const title = cleanString(rec.title, 120);
	const description = cleanString(rec.description, 1_500);
	const surfaceRaw = typeof rec.surface === "string" ? rec.surface.trim().toLowerCase() : undefined;
	const surface: InterviewSurfaceHint | undefined =
		surfaceRaw === "auto" || surfaceRaw === "tui" || surfaceRaw === "glimpse" ? surfaceRaw : undefined;

	return {
		...(title ? { title } : {}),
		...(description ? { description } : {}),
		questions,
		...(typeof rec.allowGlobalNote === "boolean" ? { allowGlobalNote: rec.allowGlobalNote } : {}),
		...(surface ? { surface } : {}),
	};
}

function matchOptionValue(options: readonly InterviewOption[], raw: string): string | undefined {
	const exactValue = options.find((o) => o.value === raw);
	if (exactValue) return exactValue.value;
	const exactLabel = options.find((o) => o.label === raw);
	if (exactLabel) return exactLabel.value;
	const lower = raw.toLowerCase();
	const ci = options.find((o) => o.value.toLowerCase() === lower || o.label.toLowerCase() === lower);
	return ci?.value;
}

function defaultShortLabel(id: string, index: number): string {
	const cleaned = id.replace(/[_-]+/g, " ").trim();
	if (!cleaned) return `Q${index + 1}`;
	const titled = cleaned.slice(0, 1).toUpperCase() + cleaned.slice(1);
	return titled.length <= 20 ? titled : `${titled.slice(0, 17)}...`;
}

export function normalizeInterviewRequest(params: InterviewToolParams): InterviewRequest {
	const prepared = prepareInterviewArguments(params);
	const questions: InterviewQuestion[] = prepared.questions.map((q, idx) => {
		const label = q.label ?? defaultShortLabel(q.id, idx);
		const required = q.required ?? true;

		if (q.type === "single") {
			const options: InterviewOption[] = (q.options ?? []).map((o) => ({
				value: o.value ?? o.label,
				label: o.label,
				...(o.description ? { description: o.description } : {}),
				...(o.preview ? { preview: o.preview } : {}),
			}));
			const recommended =
				q.recommended && q.recommended.length > 0 ? matchOptionValue(options, q.recommended[0]!) : undefined;
			return {
				id: q.id,
				type: "single",
				label,
				question: q.question,
				...(q.context ? { context: q.context } : {}),
				options,
				...(recommended ? { recommended } : {}),
				allowCustom: q.allowCustom ?? true,
				...(q.customPlaceholder ? { customPlaceholder: q.customPlaceholder } : {}),
				required,
			};
		}

		if (q.type === "multi") {
			const options: InterviewOption[] = (q.options ?? []).map((o) => ({
				value: o.value ?? o.label,
				label: o.label,
				...(o.description ? { description: o.description } : {}),
				...(o.preview ? { preview: o.preview } : {}),
			}));
			const recommended = (q.recommended ?? [])
				.map((r) => matchOptionValue(options, r))
				.filter((v): v is string => Boolean(v));
			return {
				id: q.id,
				type: "multi",
				label,
				question: q.question,
				...(q.context ? { context: q.context } : {}),
				options,
				recommended: [...new Set(recommended)],
				...(q.minSelections !== undefined ? { minSelections: q.minSelections } : {}),
				...(q.maxSelections !== undefined ? { maxSelections: q.maxSelections } : {}),
				allowCustom: q.allowCustom ?? true,
				...(q.customPlaceholder ? { customPlaceholder: q.customPlaceholder } : {}),
				required,
			};
		}

		if (q.type === "confirm") {
			return {
				id: q.id,
				type: "confirm",
				label,
				question: q.question,
				...(q.context ? { context: q.context } : {}),
				confirmLabel: q.confirmLabel ?? "Yes",
				cancelLabel: q.cancelLabel ?? "No",
				...(q.defaultConfirm !== undefined ? { defaultValue: q.defaultConfirm } : {}),
				allowCustom: q.allowCustom ?? true,
				...(q.customPlaceholder ? { customPlaceholder: q.customPlaceholder } : {}),
				required,
			};
		}

		return {
			id: q.id,
			type: "text",
			label,
			question: q.question,
			...(q.context ? { context: q.context } : {}),
			...(q.placeholder ? { placeholder: q.placeholder } : {}),
			...(q.defaultValue !== undefined ? { defaultValue: q.defaultValue } : {}),
			multiline: q.multiline ?? false,
			required,
		};
	});

	return {
		title: prepared.title ?? (questions.length === 1 ? questions[0]!.label : "Interview"),
		...(prepared.description ? { description: prepared.description } : {}),
		questions,
		allowGlobalNote: prepared.allowGlobalNote ?? true,
		surface: prepared.surface ?? "auto",
	};
}

export function isQuestionAnswered(question: InterviewQuestion, draft: QuestionDraft | undefined): boolean {
	if (!draft) return false;
	const customTrimmed = draft.customText.trim();
	switch (question.type) {
		case "single":
			return draft.singleSelected !== null || (question.allowCustom && customTrimmed.length > 0);
		case "multi":
			return draft.multiSelected.length > 0 || (question.allowCustom && customTrimmed.length > 0);
		case "text":
			return draft.textValue.trim().length > 0;
		case "confirm":
			return draft.confirmed !== null || (question.allowCustom && customTrimmed.length > 0);
	}
}

export function validateDraftForSubmit(
	request: InterviewRequest,
	drafts: Readonly<Record<string, QuestionDraft>>,
): Record<string, string> {
	const errors: Record<string, string> = {};
	for (const q of request.questions) {
		const draft = drafts[q.id];
		const customTrimmed = draft?.customText.trim() ?? "";

		if (q.type === "single") {
			const hasSelection = draft?.singleSelected !== null && draft?.singleSelected !== undefined;
			const hasCustom = q.allowCustom && customTrimmed.length > 0;
			if (q.required && !hasSelection && !hasCustom) {
				errors[q.id] = q.allowCustom
					? "Select an option or enter a custom answer."
					: "Select one option.";
			} else if (hasSelection && !q.options.some((o) => o.value === draft!.singleSelected)) {
				errors[q.id] = "Selected option is no longer valid.";
			}
			continue;
		}

		if (q.type === "multi") {
			const validValues = new Set(q.options.map((o) => o.value));
			const checked = (draft?.multiSelected ?? []).filter((v) => validValues.has(v));
			const totalCount = checked.length + (q.allowCustom && customTrimmed.length > 0 ? 1 : 0);
			const effectiveMin = q.minSelections ?? (q.required ? 1 : 0);
			if (totalCount < effectiveMin) {
				errors[q.id] =
					effectiveMin === 1
						? "Select at least one option or enter a custom answer."
						: `Select at least ${effectiveMin} options.`;
			} else if (q.maxSelections !== undefined && totalCount > q.maxSelections) {
				errors[q.id] = `Select at most ${q.maxSelections} options.`;
			}
			continue;
		}

		if (q.type === "text") {
			const val = draft?.textValue.trim() ?? "";
			if (q.required && val.length === 0) {
				errors[q.id] = "Enter a response before submitting.";
			}
			continue;
		}

		const hasConfirm = draft?.confirmed !== null && draft?.confirmed !== undefined;
		const hasCustom = q.allowCustom && customTrimmed.length > 0;
		if (q.required && !hasConfirm && !hasCustom) {
			errors[q.id] = `Choose ${q.confirmLabel}/${q.cancelLabel} or enter a custom answer.`;
		}
	}
	return errors;
}

export function buildAnswersFromDrafts(
	request: InterviewRequest,
	drafts: Readonly<Record<string, QuestionDraft>>,
): Record<string, InterviewAnswer> {
	const answers: Record<string, InterviewAnswer> = {};
	for (const q of request.questions) {
		const draft = drafts[q.id] ?? createEmptyDraft(q);
		const note = draft.note.trim();
		const custom = draft.customText.trim();

		if (q.type === "single") {
			const opt = draft.singleSelected ? q.options.find((o) => o.value === draft.singleSelected) : undefined;
			answers[q.id] = {
				type: "single",
				selected: opt ? opt.value : null,
				...(opt ? { selectedLabels: [opt.label] } : {}),
				...(q.allowCustom && custom ? { customText: custom } : {}),
				...(note ? { note } : {}),
			};
			continue;
		}

		if (q.type === "multi") {
			const optMap = new Map(q.options.map((o) => [o.value, o.label]));
			const selected = draft.multiSelected.filter((v) => optMap.has(v));
			const selectedLabels = selected.map((v) => optMap.get(v)!);
			answers[q.id] = {
				type: "multi",
				selected,
				...(selectedLabels.length > 0 ? { selectedLabels } : {}),
				...(q.allowCustom && custom ? { customText: custom } : {}),
				...(note ? { note } : {}),
			};
			continue;
		}

		if (q.type === "text") {
			answers[q.id] = {
				type: "text",
				value: draft.textValue.trim(),
				...(note ? { note } : {}),
			};
			continue;
		}

		answers[q.id] = {
			type: "confirm",
			confirmed: draft.confirmed,
			...(q.allowCustom && custom ? { customText: custom } : {}),
			...(note ? { note } : {}),
		};
	}
	return answers;
}

export function outcomeToStructuredContent(outcome: InterviewOutcome): JsonValue {
	if (outcome.action === "accept") {
		const serializedAnswers: Record<string, JsonValue> = {};
		for (const [id, ans] of Object.entries(outcome.answers)) {
			const obj: Record<string, JsonValue> = { type: ans.type };
			if (ans.type === "single") {
				obj.selected = ans.selected;
				if (ans.selectedLabels) obj.selectedLabels = ans.selectedLabels;
				if (ans.customText) obj.customText = ans.customText;
			} else if (ans.type === "multi") {
				obj.selected = ans.selected;
				if (ans.selectedLabels) obj.selectedLabels = ans.selectedLabels;
				if (ans.customText) obj.customText = ans.customText;
			} else if (ans.type === "text") {
				obj.value = ans.value;
			} else {
				obj.confirmed = ans.confirmed;
				if (ans.customText) obj.customText = ans.customText;
			}
			if (ans.note) obj.note = ans.note;
			serializedAnswers[id] = obj;
		}
		return {
			action: "accept",
			surface: outcome.surface,
			answers: serializedAnswers,
			...(outcome.globalNote ? { globalNote: outcome.globalNote } : {}),
			elapsedMs: outcome.elapsedMs,
		};
	}

	return {
		action: outcome.action,
		surface: outcome.surface,
		...(outcome.reason ? { reason: outcome.reason } : {}),
		elapsedMs: outcome.elapsedMs,
	};
}

export function formatAnswerSummary(question: InterviewQuestion, answer: InterviewAnswer | undefined): string {
	if (!answer) return "(unanswered)";
	if (answer.type === "single") {
		const parts: string[] = [];
		if (answer.selected !== null) {
			const label = answer.selectedLabels?.[0] ?? answer.selected;
			parts.push(label === answer.selected ? label : `${label} (${answer.selected})`);
		}
		if (answer.customText) {
			parts.push(`Custom: ${answer.customText}`);
		}
		return parts.length > 0 ? parts.join(" | ") : "(unanswered)";
	}
	if (answer.type === "multi") {
		const parts: string[] = [];
		if (answer.selected.length > 0) {
			const labels = answer.selectedLabels ?? answer.selected;
			parts.push(labels.join(", "));
		}
		if (answer.customText) {
			parts.push(`Custom: ${answer.customText}`);
		}
		return parts.length > 0 ? parts.join(" + ") : "(none)";
	}
	if (answer.type === "text") {
		return answer.value ? answer.value : "(empty)";
	}
	const parts: string[] = [];
	if (answer.confirmed !== null && question.type === "confirm") {
		parts.push(answer.confirmed ? `${question.confirmLabel} (true)` : `${question.cancelLabel} (false)`);
	}
	if (answer.customText) {
		parts.push(`Custom: ${answer.customText}`);
	}
	return parts.length > 0 ? parts.join(" | ") : "(unanswered)";
}

/**
 * Render concise, unambiguous model-facing text reflecting Three-Action Elicitation semantics.
 */
export function formatInterviewResultForModel(request: InterviewRequest, outcome: InterviewOutcome): string {
	if (outcome.action === "decline") {
		const detail = outcome.reason ? ` Reason: ${outcome.reason}` : "";
		return `User declined the interview ("${request.title}") via ${outcome.surface}.${detail} Do not silently assume answers; ask differently, state assumptions explicitly, or let the user redirect.`;
	}
	if (outcome.action === "cancel") {
		const detail = outcome.reason ? ` (${outcome.reason})` : "";
		return `Interview ("${request.title}") was cancelled via ${outcome.surface}${detail}. No answers were submitted.`;
	}

	const lines: string[] = [`Interview accepted via ${outcome.surface}: ${request.title}`];
	for (const q of request.questions) {
		const ans = outcome.answers[q.id];
		lines.push(`- ${q.id} (${q.label}): ${formatAnswerSummary(q, ans)}`);
		if (ans?.note) {
			lines.push(`  user note: ${ans.note}`);
		}
	}
	if (outcome.globalNote) {
		lines.push(`- global note: ${outcome.globalNote}`);
	}
	return lines.join("\n");
}
