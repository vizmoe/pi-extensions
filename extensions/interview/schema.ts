import type { ImageContent, JsonValue } from "@earendil-works/pi-ai";
import { type Static, Type } from "typebox";

export const MAX_INTERVIEW_QUESTIONS = 12;
export const MAX_QUESTION_OPTIONS = 20;
export const MAX_TEXT_LENGTH = 8_000;
export const MAX_SHORT_LABEL_LENGTH = 32;
export const MAX_MEDIA_BLOCKS_PER_QUESTION = 10;
export const MAX_ATTACHMENTS_PER_QUESTION = 4;
export const MAX_ATTACHMENT_BYTES = 2 * 1024 * 1024; // 2 MiB per attached image
export const MAX_TOTAL_ATTACHMENT_BYTES = 24 * 1024 * 1024; // 24 MiB raw across all questions in a single interview
export const MAX_LOCAL_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MiB for local preview images

export const ALLOWED_IMAGE_MIMES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;

export type AllowedImageMime = (typeof ALLOWED_IMAGE_MIMES)[number];

export const InterviewQuestionTypeSchema = Type.Union([
	Type.Literal("single"),
	Type.Literal("multi"),
	Type.Literal("text"),
	Type.Literal("confirm"),
	Type.Literal("info"),
]);

export type InterviewQuestionType = Static<typeof InterviewQuestionTypeSchema>;

export const InterviewSurfaceHintSchema = Type.Union([
	Type.Literal("auto"),
	Type.Literal("tui"),
	Type.Literal("glimpse"),
	Type.Literal("web"),
]);

export type InterviewSurfaceHint = Static<typeof InterviewSurfaceHintSchema>;

export const InterviewMediaKindSchema = Type.Union([
	Type.Literal("markdown"),
	Type.Literal("code"),
	Type.Literal("diff"),
	Type.Literal("table"),
	Type.Literal("image"),
	Type.Literal("mermaid"),
	Type.Literal("chart"),
	Type.Literal("html"),
]);

export type InterviewMediaKind = Static<typeof InterviewMediaKindSchema>;

export const InterviewChartSeriesInputSchema = Type.Object({
	name: Type.String({ minLength: 1 }),
	values: Type.Array(Type.Number()),
});

export const InterviewMediaInputSchema = Type.Object({
	kind: InterviewMediaKindSchema,
	title: Type.Optional(
		Type.String({ description: "Short heading for this media block (e.g. 'Trade-offs', 'Proposed patch')" }),
	),
	content: Type.Optional(
		Type.String({
			description: "Required for kind='markdown'|'code'|'diff'|'mermaid'|'html' (omit for table/image/chart)",
		}),
	),
	language: Type.Optional(
		Type.String({ description: "Optional syntax language hint for kind='code' (e.g. 'ts', 'sql')" }),
	),
	headers: Type.Optional(Type.Array(Type.String(), { description: "Required column headers for kind='table'" })),
	rows: Type.Optional(
		Type.Array(Type.Array(Type.String()), { description: "Required row cells matching headers for kind='table'" }),
	),
	src: Type.Optional(
		Type.String({
			description: "Required local image file path or data:image/... URI for kind='image' (no http URLs)",
		}),
	),
	alt: Type.Optional(Type.String({ description: "Alt text / TUI label for kind='image'" })),
	caption: Type.Optional(Type.String({ description: "Optional one-line caption shown beneath the media block" })),
	chartType: Type.Optional(
		Type.Union([Type.Literal("bar"), Type.Literal("line")], {
			description: "Chart style for kind='chart' (default: 'bar')",
		}),
	),
	labels: Type.Optional(Type.Array(Type.String(), { description: "Required category/axis labels for kind='chart'" })),
	series: Type.Optional(
		Type.Array(InterviewChartSeriesInputSchema, {
			description: "Required numeric data series matching labels for kind='chart'",
		}),
	),
	unit: Type.Optional(
		Type.String({ description: "Optional unit suffix for kind='chart' values (e.g. 'ms', '%', 'KB')" }),
	),
});

export const InterviewOptionInputSchema = Type.Object({
	label: Type.String({
		minLength: 1,
		description:
			"Short display label (1-5 words). Do NOT append '(Recommended)' here; use the question's `recommended` field instead.",
	}),
	value: Type.Optional(
		Type.String({ description: "Stable machine value returned on selection (snake_case; defaults to label)" }),
	),
	description: Type.Optional(
		Type.String({
			description:
				"One concise sentence explaining the concrete trade-off or consequence if selected (no time estimates)",
		}),
	),
	preview: Type.Optional(
		Type.String({ description: "Optional short code/config snippet shown when this option is focused" }),
	),
});

export const InterviewQuestionInputSchema = Type.Object({
	id: Type.String({
		minLength: 1,
		description: "Stable snake_case identifier for mapping answers (e.g. 'cache_backend')",
	}),
	type: InterviewQuestionTypeSchema,
	label: Type.Optional(
		Type.String({
			description: "Very short tab chip label (<= 16 chars; abbreviate e.g. 'Auth', 'Cache', 'DB', 'Scope')",
		}),
	),
	question: Type.String({
		minLength: 1,
		description:
			"Single clear, specific question ending with '?' (avoid compound 'A and also B?' questions); or heading for type='info'",
	}),
	context: Type.Optional(
		Type.String({
			description: "Optional 1-2 line constraint or rationale (prefer `media` for tables, diffs, diagrams, or charts)",
		}),
	),
	media: Type.Optional(
		Type.Array(InterviewMediaInputSchema, {
			maxItems: MAX_MEDIA_BLOCKS_PER_QUESTION,
			description:
				"Optional structured evidence shown inline ('table' for comparisons, 'diff' for patches, 'mermaid' for flows, 'chart' for metrics)",
		}),
	),
	options: Type.Optional(
		Type.Array(InterviewOptionInputSchema, {
			description:
				"2-4 mutually exclusive choices for type='single' or 'multi'. Put the recommended option first. NEVER add an 'Other'/'Custom' option—the UI provides free-text 'Other' automatically when allowCustom is true.",
		}),
	),
	recommended: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"Option value(s) highlighted with a '(Recommended)' badge (put the recommended choice first in `options`)",
		}),
	),
	allowCustom: Type.Optional(
		Type.Boolean({
			description: "Allow mixed-initiative custom free-text ('Other') row (default: true)",
		}),
	),
	allowAttachments: Type.Optional(
		Type.Boolean({
			description: "Allow attaching/pasting screenshots or images on this question (default: true except type='info')",
		}),
	),
	customPlaceholder: Type.Optional(Type.String({ description: "Placeholder for custom 'Other' free-text input" })),
	required: Type.Optional(Type.Boolean({ description: "Whether an answer is required before submit (default: true)" })),
	minSelections: Type.Optional(Type.Number({ minimum: 0, description: "Minimum checked selections for type='multi'" })),
	maxSelections: Type.Optional(Type.Number({ minimum: 1, description: "Maximum checked selections for type='multi'" })),
	placeholder: Type.Optional(Type.String({ description: "Placeholder hint for type='text'" })),
	defaultValue: Type.Optional(Type.String({ description: "Default string value for type='text'" })),
	multiline: Type.Optional(
		Type.Boolean({ description: "Allow Shift+Enter/Alt+Enter multiline input for type='text'" }),
	),
	confirmLabel: Type.Optional(
		Type.String({ description: "Positive action label for type='confirm' (default: 'Yes')" }),
	),
	cancelLabel: Type.Optional(Type.String({ description: "Negative action label for type='confirm' (default: 'No')" })),
	defaultConfirm: Type.Optional(Type.Boolean({ description: "Highlighted default boolean for type='confirm'" })),
});

export const INTERVIEW_PARAMS_SCHEMA = Type.Object({
	title: Type.Optional(Type.String({ description: "Concise title for the questionnaire (e.g. 'Cache Strategy')" })),
	description: Type.Optional(
		Type.String({ description: "Optional one-sentence overview of why these decisions are needed" }),
	),
	questions: Type.Array(InterviewQuestionInputSchema, {
		minItems: 1,
		maxItems: MAX_INTERVIEW_QUESTIONS,
		description:
			"1-4 ordered, orthogonal questions to ask in one batched dialog (prefer 1-3; only exceed 4 for an explicit deep discovery interview)",
	}),
	allowGlobalNote: Type.Optional(
		Type.Boolean({ description: "Allow attaching an overall note on the review/submit step (default: true)" }),
	),
	surface: Type.Optional(InterviewSurfaceHintSchema),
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
	Type.Literal("web"),
	Type.Literal("rpc"),
	Type.Literal("noninteractive"),
]);

export type InterviewSurface = Static<typeof InterviewSurfaceSchema>;

export const InterviewAttachmentMetaSchema = Type.Object({
	id: Type.String(),
	name: Type.String(),
	mimeType: Type.String(),
	bytes: Type.Number(),
});

export const InterviewAnswerSchema = Type.Object({
	type: InterviewQuestionTypeSchema,
	selected: Type.Optional(Type.Union([Type.String(), Type.Null(), Type.Array(Type.String())])),
	selectedLabels: Type.Optional(Type.Array(Type.String())),
	value: Type.Optional(Type.String()),
	confirmed: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
	customText: Type.Optional(Type.String()),
	note: Type.Optional(Type.String()),
	attachments: Type.Optional(Type.Array(InterviewAttachmentMetaSchema)),
});

export const INTERVIEW_OUTPUT_SCHEMA = Type.Object({
	action: InterviewActionSchema,
	surface: InterviewSurfaceSchema,
	answers: Type.Optional(Type.Record(Type.String(), InterviewAnswerSchema)),
	globalNote: Type.Optional(Type.String()),
	reason: Type.Optional(Type.String()),
	elapsedMs: Type.Number(),
});

export type InterviewMediaBlock =
	| { kind: "markdown"; title?: string; content: string; caption?: string }
	| { kind: "code"; title?: string; language?: string; content: string; caption?: string }
	| { kind: "diff"; title?: string; content: string; caption?: string }
	| { kind: "table"; title?: string; headers: string[]; rows: string[][]; caption?: string }
	| {
			kind: "image";
			title?: string;
			src: string;
			resolvedDataUri?: string;
			alt?: string;
			caption?: string;
			error?: string;
	  }
	| { kind: "mermaid"; title?: string; content: string; caption?: string; asciiLines?: string[] }
	| {
			kind: "chart";
			title?: string;
			chartType: "bar" | "line";
			labels: string[];
			series: Array<{ name: string; values: number[] }>;
			unit?: string;
			caption?: string;
	  }
	| { kind: "html"; title?: string; content: string; caption?: string };

export interface InterviewAttachment {
	id: string;
	name: string;
	mimeType: AllowedImageMime;
	dataBase64: string;
	bytes: number;
}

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
	media?: InterviewMediaBlock[];
	required: boolean;
	allowAttachments: boolean;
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

export interface InfoQuestion extends BaseQuestion {
	type: "info";
	required: false;
	allowAttachments: false;
}

export type InterviewQuestion =
	| SingleSelectQuestion
	| MultiSelectQuestion
	| TextQuestion
	| ConfirmQuestion
	| InfoQuestion;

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
	attachments?: InterviewAttachment[];
}

export interface MultiAnswer {
	type: "multi";
	selected: string[];
	selectedLabels?: string[];
	customText?: string;
	note?: string;
	attachments?: InterviewAttachment[];
}

export interface TextAnswer {
	type: "text";
	value: string;
	note?: string;
	attachments?: InterviewAttachment[];
}

export interface ConfirmAnswer {
	type: "confirm";
	confirmed: boolean | null;
	customText?: string;
	note?: string;
	attachments?: InterviewAttachment[];
}

export interface InfoAnswer {
	type: "info";
	note?: string;
}

export type InterviewAnswer = SingleAnswer | MultiAnswer | TextAnswer | ConfirmAnswer | InfoAnswer;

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
	attachments: InterviewAttachment[];
}

export function isAllowedImageMime(value: unknown): value is AllowedImageMime {
	return typeof value === "string" && (ALLOWED_IMAGE_MIMES as readonly string[]).includes(value);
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
			attachments: [],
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
			attachments: [],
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
			attachments: [],
		};
	}
	if (question.type === "confirm") {
		return {
			singleSelected: null,
			multiSelected: [],
			textValue: "",
			confirmed: preselectRecommended && question.defaultValue !== undefined ? question.defaultValue : null,
			customEnabled: false,
			customText: "",
			note: "",
			attachments: [],
		};
	}
	return {
		singleSelected: null,
		multiSelected: [],
		textValue: "",
		confirmed: null,
		customEnabled: false,
		customText: "",
		note: "",
		attachments: [],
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

function normalizeQuestionType(raw: unknown, hasOptions: boolean, multiSelect = false): InterviewQuestionType {
	if (typeof raw === "string") {
		const lower = raw.trim().toLowerCase();
		if (lower === "multi" || lower === "multi_select" || lower === "multiselect" || lower === "checkbox") {
			return "multi";
		}
		if (
			lower === "single" ||
			lower === "single_select" ||
			lower === "radio" ||
			lower === "select" ||
			lower === "choice"
		) {
			return multiSelect ? "multi" : "single";
		}
		if (lower === "confirm" || lower === "boolean" || lower === "yes_no" || lower === "yesno") {
			return "confirm";
		}
		if (lower === "info" || lower === "panel" || lower === "context") {
			return "info";
		}
		if (lower === "text" || lower === "string" || lower === "input" || lower === "free_text") {
			return "text";
		}
	}
	if (hasOptions) return multiSelect ? "multi" : "single";
	return "text";
}

function extractMediaRawKind(rec: Record<string, unknown>): string {
	if (typeof rec.kind === "string") return rec.kind.trim().toLowerCase();
	if (typeof rec.type === "string") return rec.type.trim().toLowerCase();
	return "";
}

function normalizeMediaInput(raw: unknown): Static<typeof InterviewMediaInputSchema>[] | undefined {
	let rawList: unknown[] = [];
	if (Array.isArray(raw)) {
		rawList = raw;
	} else if (raw && typeof raw === "object") {
		rawList = [raw];
	}
	if (rawList.length === 0) return undefined;

	const out: Static<typeof InterviewMediaInputSchema>[] = [];
	for (const item of rawList) {
		if (out.length >= MAX_MEDIA_BLOCKS_PER_QUESTION) break;
		const rec = asRecord(item);
		if (!rec) continue;

		const rawKind = extractMediaRawKind(rec);
		let kind: InterviewMediaKind | undefined;
		if (
			rawKind === "markdown" ||
			rawKind === "code" ||
			rawKind === "diff" ||
			rawKind === "table" ||
			rawKind === "image" ||
			rawKind === "mermaid" ||
			rawKind === "chart" ||
			rawKind === "html"
		) {
			kind = rawKind;
		} else if (typeof rec.mermaid === "string") {
			kind = "mermaid";
		} else if (typeof rec.image === "string" || typeof rec.src === "string") {
			kind = "image";
		} else if (Array.isArray(rec.headers) && Array.isArray(rec.rows)) {
			kind = "table";
		} else if (Array.isArray(rec.series) && Array.isArray(rec.labels)) {
			kind = "chart";
		} else if (typeof rec.html === "string") {
			kind = "html";
		}
		if (!kind) continue;

		const title = cleanString(rec.title, 160);
		const caption = cleanString(rec.caption, 400);
		const content = cleanString(rec.content ?? rec.mermaid ?? rec.html ?? rec.markdown ?? rec.code ?? rec.diff, 24_000);
		const language = cleanString(rec.language ?? rec.lang, 32);
		const src = cleanString(rec.src ?? rec.image ?? rec.path, 4_000);
		const alt = cleanString(rec.alt, 200);
		const unit = cleanString(rec.unit, 24);
		const chartType = rec.chartType === "line" ? "line" : "bar";

		const headers = Array.isArray(rec.headers)
			? rec.headers.slice(0, 12).map((h) => (typeof h === "string" ? h.trim().slice(0, 120) : String(h ?? "")))
			: undefined;
		const rows = Array.isArray(rec.rows)
			? rec.rows
					.slice(0, 40)
					.map((r) =>
						Array.isArray(r)
							? r.slice(0, 12).map((c) => (typeof c === "string" ? c.trim().slice(0, 240) : String(c ?? "")))
							: [],
					)
			: undefined;

		const labels = Array.isArray(rec.labels)
			? rec.labels.slice(0, 24).map((l) => (typeof l === "string" ? l.trim().slice(0, 64) : String(l ?? "")))
			: undefined;
		const series = Array.isArray(rec.series)
			? rec.series
					.slice(0, 6)
					.map((s) => {
						const sr = asRecord(s);
						if (!sr) return undefined;
						const name = cleanString(sr.name ?? sr.label, 64) ?? "Series";
						const values = Array.isArray(sr.values ?? sr.data)
							? ((sr.values ?? sr.data) as unknown[])
									.slice(0, 24)
									.map((v) => (typeof v === "number" && Number.isFinite(v) ? v : 0))
							: [];
						return { name, values };
					})
					.filter((s): s is { name: string; values: number[] } => Boolean(s && s.values.length > 0))
			: undefined;

		out.push({
			kind,
			...(title ? { title } : {}),
			...(caption ? { caption } : {}),
			...(content ? { content } : {}),
			...(language ? { language } : {}),
			...(headers && headers.length > 0 ? { headers } : {}),
			...(rows && rows.length > 0 ? { rows } : {}),
			...(src ? { src } : {}),
			...(alt ? { alt } : {}),
			...(kind === "chart" ? { chartType } : {}),
			...(labels && labels.length > 0 ? { labels } : {}),
			...(series && series.length > 0 ? { series } : {}),
			...(unit ? { unit } : {}),
		});
	}

	return out.length > 0 ? out : undefined;
}

function materializeMediaBlocks(
	inputs: readonly Static<typeof InterviewMediaInputSchema>[] | undefined,
): InterviewMediaBlock[] | undefined {
	if (!inputs || inputs.length === 0) return undefined;
	const blocks: InterviewMediaBlock[] = [];

	for (const m of inputs) {
		switch (m.kind) {
			case "markdown":
				if (m.content) {
					blocks.push({
						kind: "markdown",
						content: m.content,
						...(m.title ? { title: m.title } : {}),
						...(m.caption ? { caption: m.caption } : {}),
					});
				}
				break;
			case "code":
				if (m.content) {
					blocks.push({
						kind: "code",
						content: m.content,
						...(m.language ? { language: m.language } : {}),
						...(m.title ? { title: m.title } : {}),
						...(m.caption ? { caption: m.caption } : {}),
					});
				}
				break;
			case "diff":
				if (m.content) {
					blocks.push({
						kind: "diff",
						content: m.content,
						...(m.title ? { title: m.title } : {}),
						...(m.caption ? { caption: m.caption } : {}),
					});
				}
				break;
			case "table":
				if (m.headers && m.headers.length > 0 && m.rows && m.rows.length > 0) {
					blocks.push({
						kind: "table",
						headers: m.headers,
						rows: m.rows,
						...(m.title ? { title: m.title } : {}),
						...(m.caption ? { caption: m.caption } : {}),
					});
				}
				break;
			case "image":
				if (m.src) {
					blocks.push({
						kind: "image",
						src: m.src,
						...(m.alt ? { alt: m.alt } : {}),
						...(m.title ? { title: m.title } : {}),
						...(m.caption ? { caption: m.caption } : {}),
					});
				}
				break;
			case "mermaid":
				if (m.content) {
					blocks.push({
						kind: "mermaid",
						content: m.content,
						...(m.title ? { title: m.title } : {}),
						...(m.caption ? { caption: m.caption } : {}),
					});
				}
				break;
			case "chart":
				if (m.labels && m.labels.length > 0 && m.series && m.series.length > 0) {
					blocks.push({
						kind: "chart",
						chartType: m.chartType ?? "bar",
						labels: m.labels,
						series: m.series,
						...(m.unit ? { unit: m.unit } : {}),
						...(m.title ? { title: m.title } : {}),
						...(m.caption ? { caption: m.caption } : {}),
					});
				}
				break;
			case "html":
				if (m.content) {
					blocks.push({
						kind: "html",
						content: m.content,
						...(m.title ? { title: m.title } : {}),
						...(m.caption ? { caption: m.caption } : {}),
					});
				}
				break;
		}
	}

	return blocks.length > 0 ? blocks : undefined;
}

const TRAILING_RECOMMENDED_RE = /[([（【]\s*(?:recommended|推荐)\s*[)\]）】]$/i;
const SYNTHETIC_OTHER_LABEL_RE = /^(?:other|custom|none of the above|其他|自定义)(?:\s*[([（:：-].*)?$/i;

function stripRecommendedSuffix(raw: string): { label: string; hadSuffix: boolean } {
	const trimmed = raw.trim();
	const stripped = trimmed.replace(TRAILING_RECOMMENDED_RE, "").trim();
	if (stripped && stripped.length < trimmed.length) {
		return { label: stripped, hadSuffix: true };
	}
	return { label: trimmed, hadSuffix: false };
}

function normalizeOptionsInput(
	raw: unknown,
	allowCustom: boolean,
): { options: Static<typeof InterviewOptionInputSchema>[] | undefined; inferredRecommended: string[] } {
	if (!Array.isArray(raw)) return { options: undefined, inferredRecommended: [] };
	const out: Static<typeof InterviewOptionInputSchema>[] = [];
	const inferredRecommended: string[] = [];
	const seenValues = new Set<string>();
	for (const item of raw) {
		if (out.length >= MAX_QUESTION_OPTIONS) break;
		if (typeof item === "string") {
			const rawLabel = cleanString(item, 400);
			if (!rawLabel) continue;
			const { label, hadSuffix } = stripRecommendedSuffix(rawLabel);
			const value = seenValues.has(label) ? `${label}_${out.length + 1}` : label;
			seenValues.add(value);
			if (hadSuffix) inferredRecommended.push(value);
			out.push({ label, value });
			continue;
		}
		const rec = asRecord(item);
		if (!rec) continue;
		const rawLabel = cleanString(rec.label ?? rec.title ?? rec.value, 400);
		if (!rawLabel) continue;
		const { label, hadSuffix } = stripRecommendedSuffix(rawLabel);
		const explicitValue = cleanString(rec.value, 400);
		const baseValue = explicitValue ? stripRecommendedSuffix(explicitValue).label : label;
		const value = seenValues.has(baseValue) ? `${baseValue}_${out.length + 1}` : baseValue;
		seenValues.add(value);
		if (hadSuffix) inferredRecommended.push(value);
		const description = cleanString(rec.description, 1_000);
		const preview = cleanString(rec.preview, 4_000);
		out.push({
			label,
			value,
			...(description ? { description } : {}),
			...(preview ? { preview } : {}),
		});
	}

	// Deduplicate synthetic "Other"/"Custom" options when UI already renders an automatic Other row.
	let filtered = out;
	if (allowCustom && out.length >= 3) {
		const nonOther = out.filter((opt) => !(!opt.preview && SYNTHETIC_OTHER_LABEL_RE.test(opt.label)));
		if (nonOther.length >= 2) {
			filtered = nonOther;
		}
	}

	return {
		options: filtered.length > 0 ? filtered : undefined,
		inferredRecommended,
	};
}

function normalizeRecommendedInput(raw: unknown): string[] | undefined {
	if (typeof raw === "string") {
		const cleaned = cleanString(raw, 400);
		return cleaned ? [cleaned] : undefined;
	}
	if (Array.isArray(raw)) {
		const list = raw.map((v) => cleanString(v, 400)).filter((v): v is string => Boolean(v));
		return list.length > 0 ? [...new Set(list)] : undefined;
	}
	return undefined;
}

/**
 * Compatibility shim for `ToolDefinition.prepareArguments`:
 * accepts aliases (`single_select`, `boolean`, bare string options, string `recommended`, `header` label, single `media` object)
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

		const allowCustomEffective = typeof qRec.allowCustom === "boolean" ? qRec.allowCustom : true;
		const { options, inferredRecommended } = normalizeOptionsInput(qRec.options, allowCustomEffective);
		const multiSelect = qRec.multiSelect === true || qRec.multi_select === true;
		const type = normalizeQuestionType(qRec.type, Boolean(options && options.length > 0), multiSelect);
		const questionText = cleanString(qRec.question ?? qRec.prompt ?? qRec.title, 2_000) ?? `Question ${i + 1}`;
		const rawId = cleanString(qRec.id, 64) ?? `q${i + 1}`;
		let id = rawId.replace(/[^A-Za-z0-9_-]/g, "_") || `q${i + 1}`;
		if (usedIds.has(id)) {
			id = `${id}_${i + 1}`;
		}
		usedIds.add(id);

		const label = cleanString(qRec.label ?? qRec.header, MAX_SHORT_LABEL_LENGTH);
		const context = cleanString(qRec.context, 2_000);
		const media = normalizeMediaInput(qRec.media);
		const explicitRecommended = normalizeRecommendedInput(qRec.recommended) ?? [];
		const mergedRecommended = [
			...new Set([...explicitRecommended.map((r) => stripRecommendedSuffix(r).label), ...inferredRecommended]),
		];
		const recommended = mergedRecommended.length > 0 ? mergedRecommended : undefined;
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
			...(media ? { media } : {}),
			...(options && (normalizedType === "single" || normalizedType === "multi") ? { options } : {}),
			...(recommended ? { recommended } : {}),
			...(typeof qRec.allowCustom === "boolean" ? { allowCustom: qRec.allowCustom } : {}),
			...(typeof qRec.allowAttachments === "boolean" ? { allowAttachments: qRec.allowAttachments } : {}),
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
		surfaceRaw === "auto" || surfaceRaw === "tui" || surfaceRaw === "glimpse" || surfaceRaw === "web"
			? surfaceRaw
			: undefined;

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
		const media = materializeMediaBlocks(q.media);
		const allowAttachments = q.allowAttachments ?? true;

		if (q.type === "info") {
			return {
				id: q.id,
				type: "info",
				label,
				question: q.question,
				...(q.context ? { context: q.context } : {}),
				...(media ? { media } : {}),
				required: false,
				allowAttachments: false,
			};
		}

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
				...(media ? { media } : {}),
				options,
				...(recommended ? { recommended } : {}),
				allowCustom: q.allowCustom ?? true,
				allowAttachments,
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
				...(media ? { media } : {}),
				options,
				recommended: [...new Set(recommended)],
				...(q.minSelections !== undefined ? { minSelections: q.minSelections } : {}),
				...(q.maxSelections !== undefined ? { maxSelections: q.maxSelections } : {}),
				allowCustom: q.allowCustom ?? true,
				allowAttachments,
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
				...(media ? { media } : {}),
				confirmLabel: q.confirmLabel ?? "Yes",
				cancelLabel: q.cancelLabel ?? "No",
				...(q.defaultConfirm !== undefined ? { defaultValue: q.defaultConfirm } : {}),
				allowCustom: q.allowCustom ?? true,
				allowAttachments,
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
			...(media ? { media } : {}),
			...(q.placeholder ? { placeholder: q.placeholder } : {}),
			...(q.defaultValue !== undefined ? { defaultValue: q.defaultValue } : {}),
			multiline: q.multiline ?? false,
			allowAttachments,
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
	if (question.type === "info") return true;
	if (!draft) return false;
	const customTrimmed = draft.customText.trim();
	const hasAttachments = draft.attachments.length > 0;
	switch (question.type) {
		case "single": {
			const opt =
				draft.singleSelected !== null ? question.options.find((o) => o.value === draft.singleSelected) : undefined;
			return Boolean(opt) || (question.allowCustom && !opt && draft.customEnabled && customTrimmed.length > 0);
		}
		case "multi":
			return draft.multiSelected.length > 0 || (question.allowCustom && customTrimmed.length > 0);
		case "text":
			return draft.textValue.trim().length > 0 || hasAttachments;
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
		if (q.type === "info") continue;
		const draft = drafts[q.id];
		const customTrimmed = draft?.customText.trim() ?? "";

		if (q.type === "single") {
			const hasSelection = draft?.singleSelected !== null && draft?.singleSelected !== undefined;
			const opt = hasSelection ? q.options.find((o) => o.value === draft!.singleSelected) : undefined;
			const hasCustom = Boolean(q.allowCustom && !opt && draft?.customEnabled && customTrimmed.length > 0);
			if (q.required && !hasSelection && !hasCustom) {
				errors[q.id] = q.allowCustom ? "Select an option or enter a custom answer." : "Select one option.";
			} else if (hasSelection && !opt) {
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
			const hasAtt = (draft?.attachments.length ?? 0) > 0;
			if (q.required && val.length === 0 && !hasAtt) {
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
		const attachments =
			q.allowAttachments && draft.attachments.length > 0
				? draft.attachments.slice(0, MAX_ATTACHMENTS_PER_QUESTION)
				: undefined;

		if (q.type === "info") {
			if (note) {
				answers[q.id] = { type: "info", note };
			}
			continue;
		}

		if (q.type === "single") {
			const opt = draft.singleSelected ? q.options.find((o) => o.value === draft.singleSelected) : undefined;
			const hasCustom = Boolean(q.allowCustom && !opt && draft.customEnabled && custom.length > 0);
			answers[q.id] = {
				type: "single",
				selected: opt ? opt.value : null,
				...(opt ? { selectedLabels: [opt.label] } : {}),
				...(hasCustom ? { customText: custom } : {}),
				...(note ? { note } : {}),
				...(attachments ? { attachments } : {}),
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
				...(attachments ? { attachments } : {}),
			};
			continue;
		}

		if (q.type === "text") {
			answers[q.id] = {
				type: "text",
				value: draft.textValue.trim(),
				...(note ? { note } : {}),
				...(attachments ? { attachments } : {}),
			};
			continue;
		}

		answers[q.id] = {
			type: "confirm",
			confirmed: draft.confirmed,
			...(q.allowCustom && custom ? { customText: custom } : {}),
			...(note ? { note } : {}),
			...(attachments ? { attachments } : {}),
		};
	}
	return answers;
}

/** Extract all user-attached images as Pi `ImageContent` blocks for multimodal tool results. */
export function extractImageContentsFromOutcome(outcome: InterviewOutcome): ImageContent[] {
	if (outcome.action !== "accept") return [];
	const images: ImageContent[] = [];
	for (const ans of Object.values(outcome.answers)) {
		if (ans.type === "info" || !ans.attachments) continue;
		for (const att of ans.attachments) {
			images.push({
				type: "image",
				data: att.dataBase64,
				mimeType: att.mimeType,
			});
		}
	}
	return images;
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
			} else if (ans.type === "confirm") {
				obj.confirmed = ans.confirmed;
				if (ans.customText) obj.customText = ans.customText;
			}
			if (ans.note) obj.note = ans.note;
			if (ans.type !== "info" && ans.attachments && ans.attachments.length > 0) {
				obj.attachments = ans.attachments.map((a) => ({
					id: a.id,
					name: a.name,
					mimeType: a.mimeType,
					bytes: a.bytes,
				}));
			}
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
	if (question.type === "info") return "(info)";
	if (!answer || answer.type === "info") return "(unanswered)";
	const attSuffix =
		answer.attachments && answer.attachments.length > 0
			? ` [${answer.attachments.length} image${answer.attachments.length === 1 ? "" : "s"}]`
			: "";

	if (answer.type === "single") {
		const parts: string[] = [];
		if (answer.selected !== null) {
			const label = answer.selectedLabels?.[0] ?? answer.selected;
			parts.push(label === answer.selected ? label : `${label} (${answer.selected})`);
		}
		if (answer.customText) {
			parts.push(`Custom: ${answer.customText}`);
		}
		return parts.length > 0 ? `${parts.join(" | ")}${attSuffix}` : `(unanswered)${attSuffix}`;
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
		return parts.length > 0 ? `${parts.join(" + ")}${attSuffix}` : `(none)${attSuffix}`;
	}
	if (answer.type === "text") {
		return answer.value ? `${answer.value}${attSuffix}` : attSuffix ? attSuffix.trim() : "(empty)";
	}
	const parts: string[] = [];
	if (answer.confirmed !== null && question.type === "confirm") {
		parts.push(answer.confirmed ? `${question.confirmLabel} (true)` : `${question.cancelLabel} (false)`);
	}
	if (answer.customText) {
		parts.push(`Custom: ${answer.customText}`);
	}
	return parts.length > 0 ? `${parts.join(" | ")}${attSuffix}` : `(unanswered)${attSuffix}`;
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
		if (q.type === "info") {
			const infoNote = outcome.answers[q.id]?.note;
			if (infoNote) lines.push(`- ${q.id} (${q.label} note): ${infoNote}`);
			continue;
		}
		const ans = outcome.answers[q.id];
		lines.push(`- ${q.id} (${q.label}): ${formatAnswerSummary(q, ans)}`);
		if (ans?.note) {
			lines.push(`  user note: ${ans.note}`);
		}
		if (ans && ans.type !== "info" && ans.attachments && ans.attachments.length > 0) {
			lines.push(
				`  attached images: ${ans.attachments.map((a) => `${a.name} (${a.mimeType}, ${Math.round(a.bytes / 1024)}KB)`).join(", ")}`,
			);
		}
	}
	if (outcome.globalNote) {
		lines.push(`- global note: ${outcome.globalNote}`);
	}
	return lines.join("\n");
}
