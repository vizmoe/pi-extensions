import { randomBytes } from "node:crypto";
import {
	type InterviewAttachment,
	type InterviewQuestion,
	type InterviewRequest,
	isAllowedImageMime,
	MAX_ATTACHMENT_BYTES,
	MAX_ATTACHMENTS_PER_QUESTION,
	MAX_TEXT_LENGTH,
	MAX_TOTAL_ATTACHMENT_BYTES,
	type QuestionDraft,
} from "./schema.ts";
import { decodedBase64Bytes, type InterviewModel } from "./state.ts";

export type HtmlSurfaceTransport = "glimpse" | "web";

export interface GlimpseHostPayload {
	version: 1;
	request: InterviewRequest;
	activeTab: number;
	drafts: Record<string, QuestionDraft>;
	globalNote: string;
	validationErrors: Record<string, string>;
	revision: number;
	maxAttachmentBytes: number;
	maxAttachmentsPerQuestion: number;
	maxTotalAttachmentBytes: number;
}

export type GuestQuestionDraftPatch = Partial<QuestionDraft> & {
	attachmentIds?: string[];
};

export type GlimpseGuestMessage =
	| { v: 1; type: "ready" }
	| {
			v: 1;
			type: "sync";
			drafts: Record<string, GuestQuestionDraftPatch>;
			globalNote?: string;
			activeTab?: number;
			baseRevision?: number;
	  }
	| {
			v: 1;
			type: "submit";
			drafts: Record<string, GuestQuestionDraftPatch>;
			globalNote?: string;
			baseRevision?: number;
	  }
	| { v: 1; type: "decline"; reason?: string }
	| { v: 1; type: "cancel"; reason?: string }
	| { v: 1; type: "close_window" };

export function escapeHtml(raw: string): string {
	return raw
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

/**
 * Serialize JSON safely for embedding inside `<script>` or `evaluateJavaScript(...)`,
 * neutralizing `</script>`, HTML comment sequences, and JS line separators.
 */
export function safeJsonForScript(value: unknown): string {
	return JSON.stringify(value)
		.replace(/</g, "\\u003c")
		.replace(/>/g, "\\u003e")
		.replace(/&/g, "\\u0026")
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029");
}

export function buildGlimpseCsp(nonce: string, transport: HtmlSurfaceTransport = "glimpse"): string {
	const directives = [
		"default-src 'none'",
		`style-src 'nonce-${nonce}'`,
		`script-src 'nonce-${nonce}'`,
		"img-src data:",
		"object-src 'none'",
		"base-uri 'none'",
		"form-action 'none'",
	];
	if (transport === "web") {
		directives.push("connect-src 'self'");
		directives.push("frame-src 'self' about:");
	} else {
		directives.push("frame-src about:");
	}
	return directives.join("; ");
}

export function buildGlimpseHostPayload(model: InterviewModel): GlimpseHostPayload {
	return {
		version: 1,
		request: model.request,
		activeTab: model.activeTab,
		drafts: model.drafts,
		globalNote: model.globalNote,
		validationErrors: model.validationErrors,
		revision: model.revision,
		maxAttachmentBytes: MAX_ATTACHMENT_BYTES,
		maxAttachmentsPerQuestion: MAX_ATTACHMENTS_PER_QUESTION,
		maxTotalAttachmentBytes: MAX_TOTAL_ATTACHMENT_BYTES,
	};
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function clampString(value: unknown, maxLen = MAX_TEXT_LENGTH): string | undefined {
	if (typeof value !== "string") return undefined;
	return value.length > maxLen ? value.slice(0, maxLen) : value;
}

export type IncomingAttachmentValidationResult =
	| { ok: true; attachment: InterviewAttachment }
	| { ok: false; status: 400 | 413; error: string };

/**
 * Validate and sanitize an untrusted incoming image attachment payload (from Web upload or guest message).
 * Accepts either `data` or `dataBase64` for the raw base64 body and enforces allowed image MIME + per-file byte cap.
 */
export function validateIncomingAttachment(
	raw: unknown,
	options: { generateIdIfMissing?: boolean } = {},
): IncomingAttachmentValidationResult {
	const rec = asRecord(raw);
	if (!rec) return { ok: false, status: 400, error: "Invalid attachment payload" };

	let id: string;
	if (rec.id !== undefined) {
		if (typeof rec.id !== "string" || !rec.id.trim()) {
			return { ok: false, status: 400, error: "Invalid attachment id" };
		}
		id = rec.id.trim().slice(0, 64);
	} else if (options.generateIdIfMissing !== false) {
		id = `att-${randomBytes(6).toString("hex")}`;
	} else {
		return { ok: false, status: 400, error: "Missing attachment id" };
	}

	if (typeof rec.name !== "string" || !rec.name.trim()) {
		return { ok: false, status: 400, error: "Missing attachment name" };
	}
	if (!isAllowedImageMime(rec.mimeType)) {
		return { ok: false, status: 400, error: "Unsupported image MIME type" };
	}

	const rawData =
		typeof rec.dataBase64 === "string" && rec.dataBase64.length > 0
			? rec.dataBase64
			: typeof rec.data === "string" && rec.data.length > 0
				? rec.data
				: undefined;
	if (!rawData) {
		return { ok: false, status: 400, error: "Missing attachment base64 data" };
	}

	const cleanB64 = rawData.replace(/\s+/g, "");
	if (!/^[A-Za-z0-9+/=]+$/.test(cleanB64)) {
		return { ok: false, status: 400, error: "Invalid base64 image data" };
	}

	const rawBytes = decodedBase64Bytes(cleanB64);
	if (rawBytes <= 0) {
		return { ok: false, status: 400, error: "Empty attachment data" };
	}
	if (rawBytes > MAX_ATTACHMENT_BYTES) {
		const maxMiB = Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024));
		return { ok: false, status: 413, error: `Attachment exceeds ${maxMiB} MiB limit` };
	}

	return {
		ok: true,
		attachment: {
			id,
			name: rec.name.trim().slice(0, 120),
			mimeType: rec.mimeType,
			dataBase64: cleanB64,
			bytes: rawBytes,
		},
	};
}

export function sanitizeIncomingAttachment(
	raw: unknown,
	options: { generateIdIfMissing?: boolean } = {},
): InterviewAttachment | undefined {
	const validated = validateIncomingAttachment(raw, options);
	return validated.ok ? validated.attachment : undefined;
}

function sanitizeIncomingDraftForQuestion(
	question: InterviewQuestion,
	rawDraft: Record<string, unknown>,
): GuestQuestionDraftPatch {
	const patch: GuestQuestionDraftPatch = {};

	if (question.type === "single") {
		if (rawDraft.singleSelected === null) {
			patch.singleSelected = null;
		} else if (typeof rawDraft.singleSelected === "string") {
			if (question.options.some((o) => o.value === rawDraft.singleSelected)) {
				patch.singleSelected = rawDraft.singleSelected;
			}
		}
		if (typeof patch.singleSelected === "string" && rawDraft.customEnabled !== true) {
			if (question.allowCustom) {
				patch.customEnabled = false;
			}
		} else if (question.allowCustom) {
			if (rawDraft.customEnabled === false) {
				patch.customEnabled = false;
				patch.customText = "";
			} else if (typeof rawDraft.customText === "string") {
				const clamped = clampString(rawDraft.customText) ?? "";
				patch.customText = clamped;
				patch.customEnabled =
					typeof rawDraft.customEnabled === "boolean" ? rawDraft.customEnabled : clamped.trim().length > 0;
			}
		}
	} else if (question.type === "multi") {
		if (Array.isArray(rawDraft.multiSelected)) {
			const valid = new Set(question.options.map((o) => o.value));
			const filtered = [
				...new Set(rawDraft.multiSelected.filter((v): v is string => typeof v === "string" && valid.has(v))),
			];
			patch.multiSelected = filtered;
		}
		if (question.allowCustom && typeof rawDraft.customText === "string") {
			const clamped = clampString(rawDraft.customText) ?? "";
			patch.customText = clamped;
			patch.customEnabled =
				typeof rawDraft.customEnabled === "boolean" ? rawDraft.customEnabled : clamped.trim().length > 0;
		}
	} else if (question.type === "text") {
		if (typeof rawDraft.textValue === "string") {
			patch.textValue = clampString(rawDraft.textValue) ?? "";
		}
	} else if (question.type === "confirm") {
		if (rawDraft.confirmed === true || rawDraft.confirmed === false || rawDraft.confirmed === null) {
			patch.confirmed = rawDraft.confirmed;
		}
		if (question.allowCustom && typeof rawDraft.customText === "string") {
			const clamped = clampString(rawDraft.customText) ?? "";
			patch.customText = clamped;
			patch.customEnabled =
				typeof rawDraft.customEnabled === "boolean" ? rawDraft.customEnabled : clamped.trim().length > 0;
		}
	}

	if (question.allowAttachments && Array.isArray(rawDraft.attachments)) {
		const cleanAtts: InterviewAttachment[] = [];
		const seen = new Set<string>();
		for (const item of rawDraft.attachments) {
			if (cleanAtts.length >= MAX_ATTACHMENTS_PER_QUESTION) break;
			const clean = sanitizeIncomingAttachment(item, { generateIdIfMissing: false });
			if (clean && !seen.has(clean.id)) {
				seen.add(clean.id);
				cleanAtts.push(clean);
			}
		}
		patch.attachments = cleanAtts;
	}

	if (question.allowAttachments && Array.isArray(rawDraft.attachmentIds)) {
		const cleanIds: string[] = [];
		const seenIds = new Set<string>();
		for (const item of rawDraft.attachmentIds) {
			if (cleanIds.length >= MAX_ATTACHMENTS_PER_QUESTION) break;
			if (typeof item !== "string") continue;
			const trimmed = item.trim().slice(0, 64);
			if (trimmed && !seenIds.has(trimmed)) {
				seenIds.add(trimmed);
				cleanIds.push(trimmed);
			}
		}
		patch.attachmentIds = cleanIds;
	}

	if (typeof rawDraft.note === "string") {
		patch.note = clampString(rawDraft.note) ?? "";
	}
	return patch;
}

function sanitizeIncomingDraftMap(
	rawDrafts: unknown,
	request: InterviewRequest,
): Record<string, GuestQuestionDraftPatch> {
	const rec = asRecord(rawDrafts);
	const out: Record<string, GuestQuestionDraftPatch> = {};
	if (!rec) return out;
	for (const q of request.questions) {
		const rawQ = asRecord(rec[q.id]);
		if (!rawQ) continue;
		out[q.id] = sanitizeIncomingDraftForQuestion(q, rawQ);
	}
	return out;
}

function parseOptionalBaseRevision(raw: unknown): number | undefined {
	return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : undefined;
}

/**
 * Host-side validation of untrusted Glimpse / Web guest JSON messages.
 * Drops unknown message types, strips forged option values, validates image attachments, and clamps strings.
 */
export function parseGlimpseGuestMessage(raw: unknown, request: InterviewRequest): GlimpseGuestMessage | undefined {
	const rec = asRecord(raw);
	if (rec?.v !== 1 || typeof rec.type !== "string") return undefined;

	switch (rec.type) {
		case "ready":
			return { v: 1, type: "ready" };

		case "close_window":
			return { v: 1, type: "close_window" };

		case "sync": {
			const drafts = sanitizeIncomingDraftMap(rec.drafts, request);
			const globalNote = request.allowGlobalNote ? clampString(rec.globalNote) : undefined;
			const activeTab =
				typeof rec.activeTab === "number" && Number.isFinite(rec.activeTab)
					? Math.max(0, Math.min(request.questions.length, Math.floor(rec.activeTab)))
					: undefined;
			const baseRevision = parseOptionalBaseRevision(rec.baseRevision);
			return {
				v: 1,
				type: "sync",
				drafts,
				...(globalNote !== undefined ? { globalNote } : {}),
				...(activeTab !== undefined ? { activeTab } : {}),
				...(baseRevision !== undefined ? { baseRevision } : {}),
			};
		}

		case "submit": {
			const drafts = sanitizeIncomingDraftMap(rec.drafts, request);
			const globalNote = request.allowGlobalNote ? clampString(rec.globalNote) : undefined;
			const baseRevision = parseOptionalBaseRevision(rec.baseRevision);
			return {
				v: 1,
				type: "submit",
				drafts,
				...(globalNote !== undefined ? { globalNote } : {}),
				...(baseRevision !== undefined ? { baseRevision } : {}),
			};
		}

		case "decline": {
			const reason = clampString(rec.reason, 2_000)?.trim();
			return {
				v: 1,
				type: "decline",
				...(reason ? { reason } : {}),
			};
		}

		case "cancel": {
			const reason = clampString(rec.reason, 500)?.trim();
			return {
				v: 1,
				type: "cancel",
				...(reason ? { reason } : {}),
			};
		}

		default:
			return undefined;
	}
}

export function buildGlimpseHtml(
	model: InterviewModel,
	options: {
		appearance?: "dark" | "light";
		nonce?: string;
		transport?: HtmlSurfaceTransport;
		webToken?: string;
	} = {},
): { html: string; nonce: string; csp: string } {
	const nonce = options.nonce ?? randomBytes(16).toString("base64");
	const transport: HtmlSurfaceTransport = options.transport ?? "glimpse";
	const csp = buildGlimpseCsp(nonce, transport);
	const initialPayload = safeJsonForScript(buildGlimpseHostPayload(model));
	const runtimeConfig = safeJsonForScript({
		transport,
		webToken: transport === "web" ? (options.webToken ?? "") : "",
	});
	const appearance = options.appearance === "light" ? "light" : "dark";
	const safeTitle = escapeHtml(model.request.title);
	const syncPillLabel = transport === "web" ? "Web · TUI synced" : "Glimpse · TUI synced";
	const footerHint =
		transport === "web"
			? "Cmd/Ctrl+Enter submit · Cmd+V paste image"
			: "Cmd+Enter submit · Cmd+W close · Cmd+V paste image";

	const html = `<!DOCTYPE html>
<html lang="en" data-theme="${appearance}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="Content-Security-Policy" content="${escapeHtml(csp)}">
<title>${safeTitle}</title>
<style nonce="${nonce}">
:root {
  color-scheme: dark;
  --bg: #14161a;
  --surface: #1b1f26;
  --surface-hover: #232833;
  --border: #2e3440;
  --border-strong: #434c5e;
  --text: #e6eaf0;
  --muted: #98a2b3;
  --dim: #667085;
  --accent: #6cb6ff;
  --accent-bg: rgba(108, 182, 255, 0.12);
  --success: #7ee787;
  --success-bg: rgba(126, 231, 135, 0.12);
  --amber: #f2cc60;
  --error: #ff7b72;
  --error-bg: rgba(255, 123, 114, 0.12);
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  --sans: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif;
}
html[data-theme="light"] {
  color-scheme: light;
  --bg: #f6f8fa;
  --surface: #ffffff;
  --surface-hover: #f0f3f6;
  --border: #d0d7de;
  --border-strong: #afb8c1;
  --text: #1f2328;
  --muted: #59636e;
  --dim: #8c959f;
  --accent: #0969da;
  --accent-bg: rgba(9, 105, 218, 0.08);
  --success: #1a7f37;
  --success-bg: rgba(26, 127, 55, 0.10);
  --amber: #9a6700;
  --error: #cf222e;
  --error-bg: rgba(207, 34, 46, 0.10);
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  height: 100%;
  background: var(--bg);
  color: var(--text);
  font-family: var(--sans);
  font-size: 13.5px;
  line-height: 1.5;
}
#app {
  display: flex;
  flex-direction: column;
  height: 100vh;
}
#app:focus { outline: none; }
header {
  padding: 14px 18px 10px;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}
.title-wrap { min-width: 0; }
.title {
  margin: 0;
  font-size: 15px;
  font-weight: 500;
  color: var(--text);
}
.desc {
  margin: 4px 0 0;
  font-size: 12.5px;
  color: var(--muted);
}
.sync-pill {
  flex-shrink: 0;
  font-family: var(--mono);
  font-size: 11px;
  color: var(--accent);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 3px 8px;
  background: var(--accent-bg);
}
main {
  flex: 1;
  overflow-y: auto;
  padding: 16px 18px 24px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.q-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  transition: border-color 120ms ease;
}
.q-card.has-error { border-color: var(--error); }
.q-card.is-active { border-color: var(--accent); }
.q-card.drag-over { border-color: var(--success); background: var(--accent-bg); }
.q-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}
.q-tag {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--accent);
}
.q-meta {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--dim);
}
.q-prompt {
  margin: 0;
  font-size: 14px;
  font-weight: 500;
}
.q-context {
  margin: 0;
  font-size: 12.5px;
  color: var(--muted);
}
.q-error {
  font-size: 12px;
  color: var(--error);
  padding: 6px 10px;
  border-radius: 6px;
  border: 1px solid var(--error);
}
.media-stack {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.media-block {
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg);
  overflow: hidden;
}
.media-head {
  padding: 6px 10px;
  border-bottom: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-family: var(--mono);
  font-size: 11px;
  color: var(--muted);
}
.media-body {
  padding: 10px 12px;
  overflow-x: auto;
}
.media-caption {
  padding: 6px 10px;
  border-top: 1px solid var(--border);
  font-size: 11.5px;
  color: var(--dim);
}
.media-code {
  margin: 0;
  font-family: var(--mono);
  font-size: 12px;
  white-space: pre-wrap;
  color: var(--text);
}
.diff-line {
  font-family: var(--mono);
  font-size: 12px;
  white-space: pre-wrap;
  padding: 1px 6px;
  border-radius: 3px;
}
.diff-add { background: var(--success-bg); color: var(--success); }
.diff-del { background: var(--error-bg); color: var(--error); }
.diff-hunk { color: var(--accent); }
.diff-ctx { color: var(--muted); }
.md-body h3, .md-body h4 { margin: 6px 0 4px; font-weight: 500; color: var(--accent); }
.md-body p { margin: 4px 0; }
.md-body ul { margin: 4px 0; padding-left: 18px; }
.md-body blockquote {
  margin: 6px 0;
  padding: 4px 10px;
  border-left: 2px solid var(--border-strong);
  color: var(--muted);
}
.md-body code {
  font-family: var(--mono);
  font-size: 12px;
  background: var(--surface);
  padding: 1px 4px;
  border-radius: 4px;
}
.media-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}
.media-table th, .media-table td {
  border: 1px solid var(--border);
  padding: 6px 9px;
  text-align: left;
}
.media-table th {
  background: var(--surface);
  color: var(--accent);
  font-weight: 500;
}
.media-img {
  max-width: 100%;
  max-height: 360px;
  border-radius: 6px;
  display: block;
  cursor: zoom-in;
}
.media-img.zoomed { max-height: none; cursor: zoom-out; }
.html-sandbox {
  width: 100%;
  min-height: 150px;
  border: none;
  border-radius: 6px;
  background: #ffffff;
}
.svg-wrap {
  width: 100%;
  overflow-x: auto;
}
.svg-wrap svg {
  max-width: 100%;
  height: auto;
  display: block;
}
.options {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.opt-row {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 9px 12px;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 4px;
  background: transparent;
  text-align: left;
  color: var(--text);
  font-family: inherit;
  font-size: inherit;
  width: 100%;
}
.opt-row:hover { background: var(--surface-hover); }
.opt-row.selected {
  border-color: var(--accent);
  background: var(--accent-bg);
}
.opt-top {
  display: flex;
  align-items: center;
  gap: 8px;
}
.opt-mark {
  font-family: var(--mono);
  color: var(--accent);
  flex-shrink: 0;
}
.opt-label { flex: 1; }
.rec-badge {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--success);
}
.opt-desc {
  padding-left: 22px;
  font-size: 12px;
  color: var(--muted);
}
.opt-preview {
  margin: 4px 0 0 22px;
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg);
  font-family: var(--mono);
  font-size: 11.5px;
  white-space: pre-wrap;
  overflow-x: auto;
  color: var(--muted);
}
.confirm-row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}
.field-label {
  font-size: 11.5px;
  color: var(--muted);
  margin-bottom: 4px;
  display: block;
}
input[type="text"], textarea {
  width: 100%;
  background: var(--bg);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 7px;
  padding: 8px 10px;
  font-family: inherit;
  font-size: 13px;
  resize: vertical;
}
input[type="text"]:focus, textarea:focus {
  outline: none;
  border-color: var(--accent);
}
.card-tools {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.note-toggle {
  background: transparent;
  border: none;
  color: var(--dim);
  font-size: 12px;
  padding: 2px 0;
  cursor: pointer;
}
.note-toggle:hover { color: var(--muted); }
.att-strip {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
}
.att-item {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 6px;
  background: var(--bg);
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-width: 160px;
}
.att-thumb {
  width: 146px;
  height: 92px;
  object-fit: cover;
  border-radius: 5px;
}
.att-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 11px;
  color: var(--muted);
}
.att-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.att-del {
  background: transparent;
  border: none;
  color: var(--error);
  cursor: pointer;
  font-size: 11px;
  padding: 0 2px;
}
.banner {
  padding: 8px 14px;
  font-size: 12px;
  color: var(--success);
  background: var(--success-bg);
  border-bottom: 1px solid var(--border);
}
.banner-error {
  color: var(--error);
  background: var(--error-bg);
}
footer {
  padding: 12px 18px;
  border-top: 1px solid var(--border);
  background: var(--surface);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.foot-left, .foot-right {
  display: flex;
  align-items: center;
  gap: 8px;
}
.btn {
  border: 1px solid var(--border-strong);
  border-radius: 7px;
  background: transparent;
  color: var(--text);
  padding: 6px 12px;
  font-size: 12.5px;
  font-family: inherit;
  cursor: pointer;
}
.btn:hover { background: var(--surface-hover); }
.btn-primary {
  border-color: var(--accent);
  background: var(--accent-bg);
  color: var(--accent);
}
.btn-dim {
  color: var(--muted);
  border-color: var(--border);
}
.hint {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--dim);
}
</style>
</head>
<body>
<div id="app" tabindex="-1">
  <header>
    <div class="title-wrap">
      <h1 class="title" id="hdr-title"></h1>
      <p class="desc" id="hdr-desc" hidden></p>
    </div>
    <span class="sync-pill">${escapeHtml(syncPillLabel)}</span>
  </header>
  <div id="settled-banner" class="banner" hidden></div>
  <div id="sync-error-banner" class="banner banner-error" hidden></div>
  <main id="questions-root"></main>
  <footer>
    <div class="foot-left">
      <span class="hint">${escapeHtml(footerHint)}</span>
    </div>
    <div class="foot-right">
      <button type="button" class="btn btn-dim" data-action="cancel">Cancel</button>
      <button type="button" class="btn btn-primary" data-action="submit">Submit</button>
    </div>
  </footer>
</div>
<script nonce="${nonce}">
(function () {
  "use strict";
  const RUNTIME = ${runtimeConfig};
  const CLIENT_ID = (typeof crypto !== "undefined" && crypto && typeof crypto.randomUUID === "function")
    ? crypto.randomUUID()
    : ("tab-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10));
  let state = ${initialPayload};
  const MAX_ATTACHMENT_BYTES = typeof state.maxAttachmentBytes === "number" ? state.maxAttachmentBytes : ${MAX_ATTACHMENT_BYTES};
  const MAX_ATTACHMENTS_PER_QUESTION = typeof state.maxAttachmentsPerQuestion === "number" ? state.maxAttachmentsPerQuestion : ${MAX_ATTACHMENTS_PER_QUESTION};
  const MAX_TOTAL_ATTACHMENT_BYTES = typeof state.maxTotalAttachmentBytes === "number" ? state.maxTotalAttachmentBytes : ${MAX_TOTAL_ATTACHMENT_BYTES};
  const WEB_RETRY_DELAYS_MS = [250, 600];
  let lastHostRevision = typeof state.revision === "number" ? state.revision : 0;
  const noteOpen = Object.create(null);
  const mermaidSourceOpen = Object.create(null);
  const pendingInputTimers = Object.create(null);
  const pendingBaseRevisionByQid = Object.create(null);
  const syncedAttachmentIds = new Set();
  const syncedAttachmentListKey = Object.create(null);
  let lastInteractedQid = null;
  let isSettled = false;
  let webPostChain = Promise.resolve();

  function setSyncError(msg) {
    if (isSettled) return;
    const banner = document.getElementById("sync-error-banner");
    if (!banner) return;
    banner.textContent = msg || "";
    banner.hidden = !msg;
  }

  function getMaxTotalAttachmentBytes() {
    return (state && typeof state.maxTotalAttachmentBytes === "number")
      ? state.maxTotalAttachmentBytes
      : MAX_TOTAL_ATTACHMENT_BYTES;
  }

  function getTotalAttachmentBytes() {
    let total = 0;
    if (!state || !state.drafts || !state.request || !Array.isArray(state.request.questions)) return 0;
    for (let i = 0; i < state.request.questions.length; i++) {
      const q = state.request.questions[i];
      const d = state.drafts[q.id];
      const atts = d && Array.isArray(d.attachments) ? d.attachments : [];
      for (let j = 0; j < atts.length; j++) {
        const a = atts[j];
        if (!a) continue;
        const approx = typeof a.dataBase64 === "string" ? Math.floor((a.dataBase64.length * 3) / 4) : 0;
        total += Math.max(typeof a.bytes === "number" ? a.bytes : 0, approx);
      }
    }
    return total;
  }

  function formatBytesLabel(bytes) {
    if (bytes >= 1024 * 1024) {
      const mib = bytes / (1024 * 1024);
      return (Math.abs(mib - Math.round(mib)) < 0.05 ? String(Math.round(mib)) : mib.toFixed(1)) + " MiB";
    }
    if (bytes >= 1024) {
      return Math.max(1, Math.round(bytes / 1024)) + " KiB";
    }
    return bytes + " B";
  }

  function recordSyncedAttachmentsFromState(srcState) {
    if (!srcState || !srcState.drafts || !srcState.request || !Array.isArray(srcState.request.questions)) return;
    for (let i = 0; i < srcState.request.questions.length; i++) {
      const q = srcState.request.questions[i];
      const d = srcState.drafts[q.id];
      const atts = d && Array.isArray(d.attachments) ? d.attachments : [];
      const ids = [];
      for (let j = 0; j < atts.length; j++) {
        if (atts[j] && atts[j].id) {
          syncedAttachmentIds.add(atts[j].id);
          ids.push(atts[j].id);
        }
      }
      syncedAttachmentListKey[q.id] = ids.join(",");
    }
  }
  recordSyncedAttachmentsFromState(state);

  function refreshSyncedKeyForQuestion(qid) {
    const q = state.request.questions.find(function (x) { return x.id === qid; });
    if (!q) return;
    const d = ensureDraft(q);
    const ids = [];
    for (let i = 0; i < d.attachments.length; i++) {
      if (syncedAttachmentIds.has(d.attachments[i].id)) {
        ids.push(d.attachments[i].id);
      }
    }
    syncedAttachmentListKey[qid] = ids.join(",");
  }

  function clearPendingInputTimers() {
    const keys = Object.keys(pendingInputTimers);
    for (let i = 0; i < keys.length; i++) {
      const entry = pendingInputTimers[keys[i]];
      if (entry && typeof clearTimeout === "function") clearTimeout(entry.timerId);
      delete pendingInputTimers[keys[i]];
    }
  }

  function flushPendingSyncs(skipKey) {
    const keys = Object.keys(pendingInputTimers);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const entry = pendingInputTimers[k];
      if (!entry) continue;
      if (typeof clearTimeout === "function") clearTimeout(entry.timerId);
      delete pendingInputTimers[k];
      if (k !== skipKey && typeof entry.flush === "function") {
        entry.flush();
      }
    }
  }

  function scheduleDebouncedSync(key, flushFn) {
    if (pendingInputTimers[key] && typeof clearTimeout === "function") {
      clearTimeout(pendingInputTimers[key].timerId);
      delete pendingInputTimers[key];
    }
    if (typeof setTimeout !== "function") {
      flushFn();
      return;
    }
    pendingInputTimers[key] = {
      flush: flushFn,
      timerId: setTimeout(function () {
        delete pendingInputTimers[key];
        flushFn();
      }, 120)
    };
  }

  function sleepMs(ms) {
    if (typeof setTimeout !== "function") return Promise.resolve();
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function readJsonSafe(res) {
    if (!res || typeof res.json !== "function") return Promise.resolve(null);
    return res.json().catch(function () { return null; });
  }

  function adoptConflictResponse(body) {
    const conflictIds = Array.isArray(body && body.conflictQuestionIds) ? body.conflictQuestionIds : [];
    for (let i = 0; i < conflictIds.length; i++) {
      const key = "q:" + conflictIds[i];
      if (pendingInputTimers[key]) {
        if (typeof clearTimeout === "function") clearTimeout(pendingInputTimers[key].timerId);
        delete pendingInputTimers[key];
      }
      delete pendingBaseRevisionByQid[conflictIds[i]];
    }
    if (body && body.state && body.state.version === 1) {
      if (typeof body.state.revision === "number") {
        lastHostRevision = body.state.revision;
      }
      recordSyncedAttachmentsFromState(body.state);
      state = body.state;
      render();
    }
    const names = conflictIds.map(function (cid) {
      const q = state && state.request && Array.isArray(state.request.questions)
        ? state.request.questions.find(function (item) { return item.id === cid; })
        : null;
      return q && q.label ? (q.label + " (" + cid + ")") : cid;
    });
    const notice = names.length > 0
      ? "Conflict on " + names.join(", ") + ": updated from another tab; synced latest state. Review and re-edit if needed."
      : ((body && typeof body.error === "string" && body.error) || "Concurrent edit conflict; synced latest state.");
    setSyncError(notice);
  }

  function webFetchWithRetry(url, init) {
    function attempt(retryIndex) {
      if (isSettled) return Promise.resolve({ ok: false, aborted: true, status: 0, body: null, error: "", exhausted: false });
      return fetch(url, init).then(function (res) {
        if (isSettled) return { ok: false, aborted: true, status: 0, body: null, error: "", exhausted: false };
        if (res && res.ok) {
          return readJsonSafe(res).then(function (body) {
            if (isSettled) return { ok: false, aborted: true, status: 0, body: null, error: "", exhausted: false };
            if (body && typeof body.revision === "number") {
              lastHostRevision = Math.max(lastHostRevision, body.revision);
            }
            setSyncError("");
            return { ok: true, aborted: false, status: res.status || 200, body: body, error: "", exhausted: false };
          });
        }
        const status = res && typeof res.status === "number" ? res.status : 0;
        const fallbackStatusText = status ? ("HTTP " + status) : "Sync failed";
        return readJsonSafe(res).then(function (body) {
          if (isSettled) return { ok: false, aborted: true, status: 0, body: null, error: "", exhausted: false };
          const detail = (body && typeof body.error === "string" && body.error) ? body.error : fallbackStatusText;
          const isTransient5xx = status >= 500 && status <= 599;
          if (isTransient5xx && retryIndex < WEB_RETRY_DELAYS_MS.length) {
            setSyncError(
              "Sync failed, retrying (" + (retryIndex + 1) + "/" + WEB_RETRY_DELAYS_MS.length + ")... (" + detail + ")"
            );
            return sleepMs(WEB_RETRY_DELAYS_MS[retryIndex]).then(function () {
              return attempt(retryIndex + 1);
            });
          }
          if (isTransient5xx) {
            setSyncError("Sync failed after " + WEB_RETRY_DELAYS_MS.length + " retries: " + detail);
          }
          return { ok: false, aborted: false, status: status, body: body, error: detail, exhausted: isTransient5xx };
        });
      }).catch(function (err) {
        if (isSettled) return { ok: false, aborted: true, status: 0, body: null, error: "", exhausted: false };
        const detail = err && err.message ? err.message : "network error";
        if (retryIndex < WEB_RETRY_DELAYS_MS.length) {
          setSyncError(
            "Sync failed, retrying (" + (retryIndex + 1) + "/" + WEB_RETRY_DELAYS_MS.length + ")... (" + detail + ")"
          );
          return sleepMs(WEB_RETRY_DELAYS_MS[retryIndex]).then(function () {
            return attempt(retryIndex + 1);
          });
        }
        setSyncError("Sync failed after " + WEB_RETRY_DELAYS_MS.length + " retries: " + detail);
        return { ok: false, aborted: false, status: 0, body: null, error: detail, exhausted: true };
      });
    }
    return attempt(0);
  }

  function sendToHost(msgOrBuilder, onOk) {
    if (RUNTIME.transport === "web") {
      const run = function () {
        if (isSettled) return Promise.resolve();
        const msg = typeof msgOrBuilder === "function" ? msgOrBuilder() : msgOrBuilder;
        if (!msg) return Promise.resolve();
        return webFetchWithRetry("/api/message?token=" + encodeURIComponent(RUNTIME.webToken), {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Interview-Token": RUNTIME.webToken,
            "X-Interview-Client-Id": CLIENT_ID
          },
          body: JSON.stringify(msg)
        }).then(function (result) {
          if (isSettled || result.aborted) return;
          if (result.ok) {
            if (typeof onOk === "function") onOk(msg, result.body);
            return;
          }
          if (result.status === 409) {
            adoptConflictResponse(result.body);
            return;
          }
          if (!result.exhausted) {
            setSyncError("Sync failed: " + (result.error || ("HTTP " + result.status)));
          }
        });
      };
      webPostChain = webPostChain.then(run, run);
      return;
    }
    const msg = typeof msgOrBuilder === "function" ? msgOrBuilder() : msgOrBuilder;
    if (!msg) return;
    if (window.glimpse && typeof window.glimpse.send === "function") {
      window.glimpse.send(msg);
      if (typeof onOk === "function") onOk(msg);
    }
  }

  function uploadAttachmentToHost(qid, att) {
    const run = function () {
      if (isSettled) return Promise.resolve();
      const q = state.request.questions.find(function (x) { return x.id === qid; });
      const d = q ? ensureDraft(q) : null;
      if (!d || !d.attachments.some(function (a) { return a.id === att.id; })) {
        return Promise.resolve();
      }
      return webFetchWithRetry("/api/attachments?token=" + encodeURIComponent(RUNTIME.webToken), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Interview-Token": RUNTIME.webToken,
          "X-Interview-Client-Id": CLIENT_ID
        },
        body: JSON.stringify({
          questionId: qid,
          attachment: {
            id: att.id,
            name: att.name,
            mimeType: att.mimeType,
            data: att.dataBase64
          }
        })
      }).then(function (result) {
        if (isSettled || result.aborted) return;
        if (result.ok) {
          const finalId = (result.body && typeof result.body.id === "string" && result.body.id) ? result.body.id : att.id;
          if (finalId !== att.id) att.id = finalId;
          syncedAttachmentIds.add(finalId);
          refreshSyncedKeyForQuestion(qid);
          return;
        }
        if (result.status >= 400 && result.status < 500) {
          d.attachments = d.attachments.filter(function (a) { return a.id !== att.id; });
          render();
          setSyncError("Attachment upload failed: " + (result.error || ("HTTP " + result.status)));
        }
      });
    };
    webPostChain = webPostChain.then(run, run);
  }

  function deleteAttachmentFromHost(qid, attId) {
    const run = function () {
      if (isSettled) return Promise.resolve();
      return webFetchWithRetry(
        "/api/attachments/" + encodeURIComponent(attId) + "?token=" + encodeURIComponent(RUNTIME.webToken),
        {
          method: "DELETE",
          headers: {
            "X-Interview-Token": RUNTIME.webToken,
            "X-Interview-Client-Id": CLIENT_ID
          }
        }
      ).then(function (result) {
        if (isSettled || result.aborted) return;
        if (result.ok) {
          syncedAttachmentIds.delete(attId);
          refreshSyncedKeyForQuestion(qid);
          return;
        }
        if (!result.exhausted) {
          setSyncError("Attachment delete failed: " + (result.error || ("HTTP " + result.status)));
        }
      });
    };
    webPostChain = webPostChain.then(run, run);
  }

  function ensureDraft(q) {
    if (!state.drafts[q.id]) {
      state.drafts[q.id] = {
        singleSelected: null,
        multiSelected: [],
        textValue: "",
        confirmed: null,
        customEnabled: false,
        customText: "",
        note: "",
        attachments: []
      };
    }
    if (!Array.isArray(state.drafts[q.id].attachments)) {
      state.drafts[q.id].attachments = [];
    }
    return state.drafts[q.id];
  }

  function pickNonAttachmentDraft(q, d) {
    const patch = { note: d.note || "" };
    if (q.type === "single") {
      patch.singleSelected = d.singleSelected;
      if (q.allowCustom) {
        patch.customEnabled = Boolean(d.customEnabled);
        patch.customText = d.customText || "";
      }
    } else if (q.type === "multi") {
      patch.multiSelected = Array.isArray(d.multiSelected) ? d.multiSelected.slice() : [];
      if (q.allowCustom) {
        patch.customEnabled = Boolean(d.customEnabled);
        patch.customText = d.customText || "";
      }
    } else if (q.type === "text") {
      patch.textValue = d.textValue || "";
    } else if (q.type === "confirm") {
      patch.confirmed = d.confirmed;
      if (q.allowCustom) {
        patch.customEnabled = Boolean(d.customEnabled);
        patch.customText = d.customText || "";
      }
    }
    return patch;
  }

  function syncQuestionToHost(qid, includeActiveTab) {
    const q = state.request.questions.find(function (x) { return x.id === qid; });
    if (!q) return;
    const d = ensureDraft(q);
    const capturedBase = pickNonAttachmentDraft(q, d);
    const capturedAttIds = d.attachments.map(function (a) { return a.id; });
    const capturedTab = state.activeTab;
    const capturedBaseRev = pendingBaseRevisionByQid[qid] !== undefined
      ? pendingBaseRevisionByQid[qid]
      : lastHostRevision;
    delete pendingBaseRevisionByQid[qid];
    sendToHost(function () {
      const patch = Object.assign({}, capturedBase);
      if (RUNTIME.transport === "web" && q.allowAttachments && capturedAttIds.length > 0) {
        const uploadedIds = capturedAttIds.filter(function (id) { return syncedAttachmentIds.has(id); });
        if (uploadedIds.length > 0) {
          patch.attachmentIds = uploadedIds;
        }
      }
      const drafts = {};
      drafts[qid] = patch;
      const msg = { v: 1, type: "sync", drafts: drafts };
      if (RUNTIME.transport === "web") {
        msg.baseRevision = capturedBaseRev;
      }
      if (includeActiveTab) msg.activeTab = capturedTab;
      return msg;
    });
  }

  function syncGlobalNoteToHost() {
    const capturedNote = state.globalNote;
    const capturedBaseRev = lastHostRevision;
    const msg = {
      v: 1,
      type: "sync",
      drafts: {},
      globalNote: capturedNote
    };
    if (RUNTIME.transport === "web") {
      msg.baseRevision = capturedBaseRev;
    }
    sendToHost(msg);
  }

  function syncAttachmentsToHost(qid) {
    const q = state.request.questions.find(function (x) { return x.id === qid; });
    if (!q) return;
    const d = ensureDraft(q);
    const snapshotAtts = d.attachments.map(function (a) { return Object.assign({}, a); });
    const sentIds = snapshotAtts.map(function (a) { return a.id; });
    const drafts = {};
    drafts[qid] = { attachments: snapshotAtts };
    sendToHost(
      { v: 1, type: "sync", drafts: drafts },
      function () {
        for (let i = 0; i < sentIds.length; i++) {
          syncedAttachmentIds.add(sentIds[i]);
        }
        syncedAttachmentListKey[qid] = sentIds.join(",");
      }
    );
  }

  function sendSubmitToHost() {
    flushPendingSyncs();
    const capturedGlobalNote = state.globalNote;
    const capturedByQid = Object.create(null);
    for (let i = 0; i < state.request.questions.length; i++) {
      const q = state.request.questions[i];
      const d = ensureDraft(q);
      capturedByQid[q.id] = {
        base: pickNonAttachmentDraft(q, d),
        attachments: d.attachments.map(function (a) { return Object.assign({}, a); })
      };
    }
    sendToHost(function () {
      const drafts = {};
      for (let i = 0; i < state.request.questions.length; i++) {
        const q = state.request.questions[i];
        const entry = capturedByQid[q.id];
        if (!entry) continue;
        const patch = Object.assign({}, entry.base);
        if (q.allowAttachments) {
          if (RUNTIME.transport === "web") {
            const uploadedIds = [];
            const fallbackInline = [];
            for (let a = 0; a < entry.attachments.length; a++) {
              const att = entry.attachments[a];
              if (syncedAttachmentIds.has(att.id)) {
                uploadedIds.push(att.id);
              } else {
                fallbackInline.push(att);
              }
            }
            if (uploadedIds.length > 0) {
              patch.attachmentIds = uploadedIds;
            } else if (entry.attachments.length === 0 && syncedAttachmentListKey[q.id]) {
              patch.attachmentIds = [];
            }
            if (fallbackInline.length > 0) {
              patch.attachments = fallbackInline;
            }
          } else {
            const ids = entry.attachments.map(function (a) { return a.id; });
            const allSynced =
              syncedAttachmentListKey[q.id] === ids.join(",") &&
              ids.every(function (id) { return syncedAttachmentIds.has(id); });
            if (!allSynced) {
              patch.attachments = entry.attachments;
            }
          }
        }
        drafts[q.id] = patch;
      }
      const msg = { v: 1, type: "submit", drafts: drafts };
      if (state.request.allowGlobalNote) msg.globalNote = capturedGlobalNote;
      return msg;
    });
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function svgEl(tag, attrs, text) {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    if (attrs) {
      const keys = Object.keys(attrs);
      for (let i = 0; i < keys.length; i++) {
        node.setAttribute(keys[i], String(attrs[keys[i]]));
      }
    }
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function appendInlineMarkdown(parent, text) {
    const parts = text.split(/(\`[^\`]+\`|\\*\\*[^*]+\\*\\*)/g);
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (!part) continue;
      if (part.startsWith("\`") && part.endsWith("\`") && part.length >= 2) {
        parent.appendChild(el("code", "", part.slice(1, -1)));
      } else if (part.startsWith("**") && part.endsWith("**") && part.length >= 4) {
        parent.appendChild(el("strong", "", part.slice(2, -2)));
      } else {
        parent.appendChild(document.createTextNode(part));
      }
    }
  }

  function renderSafeMarkdown(content) {
    const wrap = el("div", "md-body");
    const lines = String(content || "").split(/\\r?\\n/);
    let inCode = false;
    let codeBuf = [];
    let ul = null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim().startsWith("\`\`\`")) {
        if (ul) { wrap.appendChild(ul); ul = null; }
        if (!inCode) {
          inCode = true;
          codeBuf = [];
        } else {
          inCode = false;
          wrap.appendChild(el("pre", "media-code", codeBuf.join("\\n")));
        }
        continue;
      }
      if (inCode) {
        codeBuf.push(line);
        continue;
      }
      const trimmed = line.trim();
      if (!trimmed) {
        if (ul) { wrap.appendChild(ul); ul = null; }
        continue;
      }
      if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
        if (!ul) ul = el("ul");
        const li = el("li");
        appendInlineMarkdown(li, trimmed.slice(2));
        ul.appendChild(li);
        continue;
      }
      if (ul) { wrap.appendChild(ul); ul = null; }
      if (trimmed.startsWith("### ")) {
        wrap.appendChild(el("h4", "", trimmed.slice(4)));
      } else if (trimmed.startsWith("## ") || trimmed.startsWith("# ")) {
        wrap.appendChild(el("h3", "", trimmed.replace(/^#+\\s*/, "")));
      } else if (trimmed.startsWith("> ")) {
        const bq = el("blockquote");
        appendInlineMarkdown(bq, trimmed.slice(2));
        wrap.appendChild(bq);
      } else {
        const p = el("p");
        appendInlineMarkdown(p, line);
        wrap.appendChild(p);
      }
    }
    if (ul) wrap.appendChild(ul);
    if (inCode && codeBuf.length) wrap.appendChild(el("pre", "media-code", codeBuf.join("\\n")));
    return wrap;
  }

  function renderChartSvg(block) {
    const labels = Array.isArray(block.labels) ? block.labels : [];
    const series = Array.isArray(block.series) ? block.series : [];
    const colors = ["#6cb6ff", "#7ee787", "#f2cc60", "#ff7b72", "#d2a8ff", "#79c0ff"];
    const w = Math.max(420, labels.length * 90 + 80);
    const h = 210;
    const padL = 44, padR = 16, padT = 26, padB = 34;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    let maxVal = 1;
    for (let s = 0; s < series.length; s++) {
      for (let i = 0; i < series[s].values.length; i++) {
        const v = Math.abs(Number(series[s].values[i]) || 0);
        if (v > maxVal) maxVal = v;
      }
    }
    const svg = svgEl("svg", { viewBox: "0 0 " + w + " " + h, width: w, height: h });
    for (let g = 0; g <= 4; g++) {
      const y = padT + (plotH * g) / 4;
      svg.appendChild(svgEl("line", { x1: padL, y1: y, x2: w - padR, y2: y, stroke: "var(--border)", "stroke-width": 1 }));
      const tickVal = Math.round(maxVal * (1 - g / 4));
      svg.appendChild(svgEl("text", { x: padL - 6, y: y + 4, "text-anchor": "end", fill: "var(--dim)", "font-size": 10, "font-family": "var(--mono)" }, String(tickVal)));
    }
    const groupW = labels.length > 0 ? plotW / labels.length : plotW;
    const unit = block.unit ? block.unit : "";
    if (block.chartType === "line") {
      for (let s = 0; s < series.length; s++) {
        const color = colors[s % colors.length];
        const pts = [];
        for (let i = 0; i < labels.length; i++) {
          const val = Number(series[s].values[i]) || 0;
          const x = padL + groupW * i + groupW / 2;
          const y = padT + plotH - (val / maxVal) * plotH;
          pts.push(x + "," + y);
          svg.appendChild(svgEl("circle", { cx: x, cy: y, r: 3.5, fill: color }));
        }
        svg.appendChild(svgEl("polyline", { points: pts.join(" "), fill: "none", stroke: color, "stroke-width": 2 }));
      }
    } else {
      const barPad = 8;
      const barW = Math.max(10, Math.min(34, (groupW - barPad * 2) / Math.max(1, series.length) - 3));
      for (let i = 0; i < labels.length; i++) {
        const groupStart = padL + i * groupW + (groupW - barW * series.length - (series.length - 1) * 3) / 2;
        for (let s = 0; s < series.length; s++) {
          const val = Math.max(0, Number(series[s].values[i]) || 0);
          const bh = (val / maxVal) * plotH;
          const x = groupStart + s * (barW + 3);
          const y = padT + plotH - bh;
          svg.appendChild(svgEl("rect", { x: x, y: y, width: barW, height: bh, rx: 3, fill: colors[s % colors.length] }));
          svg.appendChild(svgEl("text", { x: x + barW / 2, y: Math.max(padT + 10, y - 4), "text-anchor": "middle", fill: "var(--muted)", "font-size": 10, "font-family": "var(--mono)" }, val + unit));
        }
      }
    }
    for (let i = 0; i < labels.length; i++) {
      const cx = padL + groupW * i + groupW / 2;
      svg.appendChild(svgEl("text", { x: cx, y: h - 10, "text-anchor": "middle", fill: "var(--muted)", "font-size": 11 }, labels[i]));
    }
    let lx = padL;
    for (let s = 0; s < series.length; s++) {
      const color = colors[s % colors.length];
      svg.appendChild(svgEl("rect", { x: lx, y: 6, width: 10, height: 10, rx: 2, fill: color }));
      svg.appendChild(svgEl("text", { x: lx + 14, y: 15, fill: "var(--muted)", "font-size": 11 }, series[s].name));
      lx += 24 + series[s].name.length * 7;
    }
    const wrap = el("div", "svg-wrap");
    wrap.appendChild(svg);
    return wrap;
  }

  function tryRenderMermaidFlowSvg(source) {
    const lines = String(source || "").split(/\\r?\\n/).map(function (l) { return l.trim(); }).filter(Boolean);
    if (lines.length < 2) return null;
    const head = lines[0].match(/^(?:graph|flowchart)\\s+(LR|RL|TD|TB)/i);
    if (!head) return null;
    const dir = head[1].toUpperCase();
    const horizontal = dir === "LR" || dir === "RL";
    const nodes = Object.create(null);
    const order = [];
    const edges = [];
    function ensureNode(id, label) {
      if (!nodes[id]) {
        nodes[id] = { id: id, label: label || id };
        order.push(id);
      } else if (label) {
        nodes[id].label = label;
      }
    }
    function parseNodeToken(tok) {
      const m = tok.trim().match(/^([A-Za-z0-9_]+)(?:\\[([^\\]]+)\\]|\\(([^)]+)\\)|\\{([^}]+)\\})?$/);
      if (!m) return null;
      const lbl = m[2] || m[3] || m[4] || m[1];
      ensureNode(m[1], lbl);
      return m[1];
    }
    for (let i = 1; i < lines.length; i++) {
      const ln = lines[i];
      if (ln.startsWith("%%")) continue;
      const parts = ln.split(/\\s*--+>|\\s*-\\.->|\\s*==+>/);
      if (parts.length < 2) continue;
      let prevId = null;
      for (let p = 0; p < parts.length; p++) {
        const cleaned = parts[p].replace(/^\\|[^|]*\\|\\s*/, "").trim();
        const id = parseNodeToken(cleaned);
        if (!id) { prevId = null; continue; }
        if (prevId) edges.push([prevId, id]);
        prevId = id;
      }
    }
    if (order.length === 0 || edges.length === 0) return null;
    const boxW = 128, boxH = 36, gap = 46;
    const w = horizontal ? order.length * (boxW + gap) : boxW + 60;
    const h = horizontal ? boxH + 56 : order.length * (boxH + gap);
    const pos = Object.create(null);
    for (let i = 0; i < order.length; i++) {
      const x = horizontal ? 20 + i * (boxW + gap) : 30;
      const y = horizontal ? 24 : 20 + i * (boxH + gap);
      pos[order[i]] = { x: x, y: y };
    }
    const svg = svgEl("svg", { viewBox: "0 0 " + w + " " + h, width: w, height: h });
    const defs = svgEl("defs");
    const marker = svgEl("marker", { id: "pi-arrow", markerWidth: 8, markerHeight: 8, refX: 7, refY: 4, orient: "auto" });
    marker.appendChild(svgEl("path", { d: "M0,1 L8,4 L0,7 Z", fill: "var(--accent)" }));
    defs.appendChild(marker);
    svg.appendChild(defs);
    for (let e = 0; e < edges.length; e++) {
      const a = pos[edges[e][0]];
      const b = pos[edges[e][1]];
      if (!a || !b) continue;
      const x1 = horizontal ? a.x + boxW : a.x + boxW / 2;
      const y1 = horizontal ? a.y + boxH / 2 : a.y + boxH;
      const x2 = horizontal ? b.x : b.x + boxW / 2;
      const y2 = horizontal ? b.y + boxH / 2 : b.y;
      svg.appendChild(svgEl("line", { x1: x1, y1: y1, x2: x2, y2: y2, stroke: "var(--accent)", "stroke-width": 1.6, "marker-end": "url(#pi-arrow)" }));
    }
    for (let i = 0; i < order.length; i++) {
      const n = nodes[order[i]];
      const p = pos[order[i]];
      svg.appendChild(svgEl("rect", { x: p.x, y: p.y, width: boxW, height: boxH, rx: 7, fill: "var(--surface)", stroke: "var(--accent)", "stroke-width": 1.2 }));
      svg.appendChild(svgEl("text", { x: p.x + boxW / 2, y: p.y + boxH / 2 + 4, "text-anchor": "middle", fill: "var(--text)", "font-size": 12 }, n.label.slice(0, 18)));
    }
    const wrap = el("div", "svg-wrap");
    wrap.appendChild(svg);
    return wrap;
  }

  function renderMediaBlock(block, key) {
    const wrap = el("div", "media-block");
    const head = el("div", "media-head");
    const label = block.title ? block.title + " (" + block.kind + ")" : block.kind;
    head.appendChild(el("span", "", block.language ? label + " · " + block.language : label));
    if (block.kind === "mermaid") {
      const toggle = el("button", "note-toggle", mermaidSourceOpen[key] ? "Diagram" : "Source");
      toggle.type = "button";
      toggle.dataset.action = "toggle_mermaid";
      toggle.dataset.mkey = key;
      head.appendChild(toggle);
    }
    wrap.appendChild(head);

    const body = el("div", "media-body");
    if (block.kind === "markdown") {
      body.appendChild(renderSafeMarkdown(block.content));
    } else if (block.kind === "code") {
      body.appendChild(el("pre", "media-code", block.content));
    } else if (block.kind === "diff") {
      const lines = String(block.content || "").split(/\\r?\\n/);
      for (let i = 0; i < lines.length; i++) {
        const ln = lines[i];
        let cls = "diff-ctx";
        if (ln.startsWith("@@")) cls = "diff-hunk";
        else if (ln.startsWith("+") && !ln.startsWith("+++")) cls = "diff-add";
        else if (ln.startsWith("-") && !ln.startsWith("---")) cls = "diff-del";
        body.appendChild(el("div", "diff-line " + cls, ln));
      }
    } else if (block.kind === "table") {
      const tbl = el("table", "media-table");
      const thead = el("thead");
      const hr = el("tr");
      for (let c = 0; c < block.headers.length; c++) hr.appendChild(el("th", "", block.headers[c]));
      thead.appendChild(hr);
      tbl.appendChild(thead);
      const tbody = el("tbody");
      for (let r = 0; r < block.rows.length; r++) {
        const tr = el("tr");
        for (let c = 0; c < block.rows[r].length; c++) tr.appendChild(el("td", "", block.rows[r][c]));
        tbody.appendChild(tr);
      }
      tbl.appendChild(tbody);
      body.appendChild(tbl);
    } else if (block.kind === "image") {
      if (block.resolvedDataUri) {
        const img = document.createElement("img");
        img.className = "media-img";
        img.src = block.resolvedDataUri;
        img.alt = block.alt || "image";
        img.dataset.action = "zoom_img";
        body.appendChild(img);
      } else {
        body.appendChild(el("div", "q-error", block.error || "Image could not be loaded."));
      }
    } else if (block.kind === "mermaid") {
      if (mermaidSourceOpen[key]) {
        body.appendChild(el("pre", "media-code", block.content));
      } else {
        const svgDiagram = tryRenderMermaidFlowSvg(block.content);
        if (svgDiagram) {
          body.appendChild(svgDiagram);
        } else if (Array.isArray(block.asciiLines) && block.asciiLines.length > 0) {
          body.appendChild(el("pre", "media-code", block.asciiLines.join("\\n")));
        } else {
          body.appendChild(el("pre", "media-code", block.content));
        }
      }
    } else if (block.kind === "chart") {
      body.appendChild(renderChartSvg(block));
    } else if (block.kind === "html") {
      const iframe = document.createElement("iframe");
      iframe.className = "html-sandbox";
      iframe.setAttribute("sandbox", "");
      iframe.srcdoc = block.content;
      body.appendChild(iframe);
    }

    wrap.appendChild(body);
    if (block.caption) {
      wrap.appendChild(el("div", "media-caption", block.caption));
    }
    return wrap;
  }

  function attachImageFile(qid, file) {
    if (!file) return;
    if (!/^image\\/(png|jpeg|webp|gif)$/.test(file.type)) {
      setSyncError("Unsupported image format (use PNG, JPEG, WebP, or GIF).");
      return;
    }
    if (file.size > MAX_ATTACHMENT_BYTES) {
      setSyncError("Image too large (max " + formatBytesLabel(MAX_ATTACHMENT_BYTES) + " per image).");
      return;
    }
    const q = state.request.questions.find(function (x) { return x.id === qid; });
    if (!q || !q.allowAttachments) return;
    const d = ensureDraft(q);
    if (d.attachments.length >= MAX_ATTACHMENTS_PER_QUESTION) {
      setSyncError("At most " + MAX_ATTACHMENTS_PER_QUESTION + " images per question.");
      return;
    }
    const maxTotal = getMaxTotalAttachmentBytes();
    const usedTotal = getTotalAttachmentBytes();
    if (usedTotal + file.size > maxTotal) {
      const rem = Math.max(0, maxTotal - usedTotal);
      setSyncError(
        "Attachment budget exceeded (" + formatBytesLabel(usedTotal) + " / " + formatBytesLabel(maxTotal) + " used, " + formatBytesLabel(rem) + " remaining)."
      );
      return;
    }
    const reader = new FileReader();
    reader.onload = function () {
      const dataUrl = String(reader.result || "");
      const comma = dataUrl.indexOf(",");
      if (comma < 0) return;
      const b64 = dataUrl.slice(comma + 1);
      const rawBytes = file.size || Math.floor((b64.length * 3) / 4);
      if (d.attachments.length >= MAX_ATTACHMENTS_PER_QUESTION) {
        setSyncError("At most " + MAX_ATTACHMENTS_PER_QUESTION + " images per question.");
        return;
      }
      const curTotal = getTotalAttachmentBytes();
      const curMax = getMaxTotalAttachmentBytes();
      if (curTotal + rawBytes > curMax) {
        const rem = Math.max(0, curMax - curTotal);
        setSyncError(
          "Attachment budget exceeded (" + formatBytesLabel(curTotal) + " / " + formatBytesLabel(curMax) + " used, " + formatBytesLabel(rem) + " remaining)."
        );
        return;
      }
      const att = {
        id: "att-" + Date.now() + "-" + Math.random().toString(36).slice(2, 7),
        name: file.name || ("pasted-" + file.type.replace("image/", "") + "." + file.type.replace("image/", "")),
        mimeType: file.type,
        dataBase64: b64,
        bytes: rawBytes
      };
      d.attachments.push(att);
      if (state.validationErrors) delete state.validationErrors[qid];
      setSyncError("");
      render();
      flushPendingSyncs();
      if (RUNTIME.transport === "web") {
        uploadAttachmentToHost(qid, att);
      } else {
        syncAttachmentsToHost(qid);
      }
    };
    reader.readAsDataURL(file);
  }

  function handleFiles(qid, files) {
    if (!qid || !files) return;
    for (let i = 0; i < files.length; i++) {
      attachImageFile(qid, files[i]);
    }
  }

  function render() {
    const activeEl = document.activeElement;
    const focusKey = activeEl && activeEl.dataset ? activeEl.dataset.focusKey : null;
    const selStart = activeEl && typeof activeEl.selectionStart === "number" ? activeEl.selectionStart : null;
    const selEnd = activeEl && typeof activeEl.selectionEnd === "number" ? activeEl.selectionEnd : null;

    document.getElementById("hdr-title").textContent = state.request.title || "Interview";
    const descEl = document.getElementById("hdr-desc");
    if (state.request.description) {
      descEl.textContent = state.request.description;
      descEl.hidden = false;
    } else {
      descEl.hidden = true;
    }

    const root = document.getElementById("questions-root");
    root.textContent = "";

    for (let i = 0; i < state.request.questions.length; i++) {
      const q = state.request.questions[i];
      const draft = ensureDraft(q);
      const errMsg = state.validationErrors ? state.validationErrors[q.id] : undefined;

      const isActiveCard = state.activeTab === i;
      const card = el("section", "q-card" + (errMsg ? " has-error" : isActiveCard ? " is-active" : ""));
      card.dataset.qindex = String(i);
      card.dataset.qid = q.id;
      const head = el("div", "q-head");
      head.appendChild(el("span", "q-tag", (i + 1) + ". " + q.label));
      const metaParts = [q.type];
      if (!q.required && q.type !== "info") metaParts.push("optional");
      head.appendChild(el("span", "q-meta", metaParts.join(" · ")));
      card.appendChild(head);

      card.appendChild(el("p", "q-prompt", q.question));
      if (q.context) {
        card.appendChild(el("p", "q-context", q.context));
      }
      if (Array.isArray(q.media) && q.media.length > 0) {
        const stack = el("div", "media-stack");
        for (let m = 0; m < q.media.length; m++) {
          stack.appendChild(renderMediaBlock(q.media[m], q.id + ":" + m));
        }
        card.appendChild(stack);
      }
      if (errMsg) {
        card.appendChild(el("div", "q-error", errMsg));
      }

      if (q.type === "single" || q.type === "multi") {
        const list = el("div", "options");
        for (let j = 0; j < q.options.length; j++) {
          const opt = q.options[j];
          const isSelected = q.type === "single"
            ? draft.singleSelected === opt.value
            : Array.isArray(draft.multiSelected) && draft.multiSelected.indexOf(opt.value) !== -1;
          const isRec = q.type === "single"
            ? q.recommended === opt.value
            : Array.isArray(q.recommended) && q.recommended.indexOf(opt.value) !== -1;

          const btn = el("button", "opt-row" + (isSelected ? " selected" : ""));
          btn.type = "button";
          btn.dataset.action = q.type === "single" ? "pick_single" : "toggle_multi";
          btn.dataset.qid = q.id;
          btn.dataset.val = opt.value;

          const top = el("div", "opt-top");
          const mark = q.type === "single" ? (isSelected ? "(o)" : "( )") : (isSelected ? "[x]" : "[ ]");
          top.appendChild(el("span", "opt-mark", mark));
          top.appendChild(el("span", "opt-label", opt.label));
          if (isRec) {
            top.appendChild(el("span", "rec-badge", "(Recommended)"));
          }
          btn.appendChild(top);
          if (opt.description) {
            btn.appendChild(el("div", "opt-desc", opt.description));
          }
          if (opt.preview) {
            btn.appendChild(el("pre", "opt-preview", opt.preview));
          }
          list.appendChild(btn);
        }
        card.appendChild(list);

        if (q.allowCustom) {
          const customWrap = el("div");
          const labelText = q.type === "multi"
            ? "Custom answer (combined with checked options)"
            : "Other / custom answer (overrides option choice)";
          customWrap.appendChild(el("label", "field-label", labelText));
          const input = document.createElement("input");
          input.type = "text";
          input.value = draft.customText || "";
          input.placeholder = q.customPlaceholder || "Type a custom answer...";
          input.dataset.field = "custom";
          input.dataset.qid = q.id;
          input.dataset.focusKey = "custom:" + q.id;
          customWrap.appendChild(input);
          card.appendChild(customWrap);
        }
      } else if (q.type === "confirm") {
        const row = el("div", "confirm-row");
        const yesBtn = el("button", "opt-row" + (draft.confirmed === true ? " selected" : ""));
        yesBtn.type = "button";
        yesBtn.dataset.action = "set_confirm";
        yesBtn.dataset.qid = q.id;
        yesBtn.dataset.val = "true";
        const yesTop = el("div", "opt-top");
        yesTop.appendChild(el("span", "opt-mark", draft.confirmed === true ? "(o)" : "( )"));
        yesTop.appendChild(el("span", "opt-label", q.confirmLabel || "Yes"));
        if (q.defaultValue === true) yesTop.appendChild(el("span", "rec-badge", "(Default)"));
        yesBtn.appendChild(yesTop);

        const noBtn = el("button", "opt-row" + (draft.confirmed === false ? " selected" : ""));
        noBtn.type = "button";
        noBtn.dataset.action = "set_confirm";
        noBtn.dataset.qid = q.id;
        noBtn.dataset.val = "false";
        const noTop = el("div", "opt-top");
        noTop.appendChild(el("span", "opt-mark", draft.confirmed === false ? "(o)" : "( )"));
        noTop.appendChild(el("span", "opt-label", q.cancelLabel || "No"));
        if (q.defaultValue === false) noTop.appendChild(el("span", "rec-badge", "(Default)"));
        noBtn.appendChild(noTop);

        row.appendChild(yesBtn);
        row.appendChild(noBtn);
        card.appendChild(row);

        if (q.allowCustom) {
          const customWrap = el("div");
          customWrap.appendChild(el("label", "field-label", "Or explain / qualify your answer"));
          const input = document.createElement("input");
          input.type = "text";
          input.value = draft.customText || "";
          input.placeholder = q.customPlaceholder || "Optional custom qualification...";
          input.dataset.field = "custom";
          input.dataset.qid = q.id;
          input.dataset.focusKey = "custom:" + q.id;
          customWrap.appendChild(input);
          card.appendChild(customWrap);
        }
      } else if (q.type === "text") {
        const input = q.multiline ? document.createElement("textarea") : document.createElement("input");
        if (!q.multiline) input.type = "text";
        else input.rows = 3;
        input.value = draft.textValue || "";
        input.placeholder = q.placeholder || "Type your answer...";
        input.dataset.field = "text";
        input.dataset.qid = q.id;
        input.dataset.focusKey = "text:" + q.id;
        card.appendChild(input);
      }

      if (draft.attachments.length > 0) {
        const strip = el("div", "att-strip");
        for (let a = 0; a < draft.attachments.length; a++) {
          const att = draft.attachments[a];
          const item = el("div", "att-item");
          const img = document.createElement("img");
          img.className = "att-thumb";
          img.src = "data:" + att.mimeType + ";base64," + att.dataBase64;
          img.alt = att.name;
          item.appendChild(img);
          const meta = el("div", "att-meta");
          meta.appendChild(el("span", "att-name", att.name));
          const del = el("button", "att-del", "[x]");
          del.type = "button";
          del.dataset.action = "remove_att";
          del.dataset.qid = q.id;
          del.dataset.attid = att.id;
          meta.appendChild(del);
          item.appendChild(meta);
          strip.appendChild(item);
        }
        card.appendChild(strip);
      }

      const toolsRow = el("div", "card-tools");
      const showNote = Boolean(noteOpen[q.id] || (draft.note && draft.note.length > 0));
      const toggleBtn = el("button", "note-toggle", showNote ? "- Hide note" : "+ Add note");
      toggleBtn.type = "button";
      toggleBtn.dataset.action = "toggle_note";
      toggleBtn.dataset.qid = q.id;
      toolsRow.appendChild(toggleBtn);

      if (q.allowAttachments) {
        const attBtn = el("button", "note-toggle", "+ Attach image (or drop / paste)");
        attBtn.type = "button";
        attBtn.dataset.action = "pick_att";
        attBtn.dataset.qid = q.id;
        toolsRow.appendChild(attBtn);

        const usedTotal = getTotalAttachmentBytes();
        const maxTotal = getMaxTotalAttachmentBytes();
        const remTotal = Math.max(0, maxTotal - usedTotal);
        const budgetText = usedTotal > 0
          ? formatBytesLabel(usedTotal) + " / " + formatBytesLabel(maxTotal) + " (" + formatBytesLabel(remTotal) + " left)"
          : "max " + MAX_ATTACHMENTS_PER_QUESTION + "/q · " + formatBytesLabel(maxTotal) + " total";
        const budgetHint = el("span", "hint att-budget-hint", budgetText);
        budgetHint.dataset.attBudget = q.id;
        toolsRow.appendChild(budgetHint);

        const fileInput = document.createElement("input");
        fileInput.type = "file";
        fileInput.accept = "image/png,image/jpeg,image/webp,image/gif";
        fileInput.hidden = true;
        fileInput.dataset.fileFor = q.id;
        toolsRow.appendChild(fileInput);
      }
      card.appendChild(toolsRow);

      if (showNote) {
        const noteInput = document.createElement("input");
        noteInput.type = "text";
        noteInput.value = draft.note || "";
        noteInput.placeholder = "Optional note attached to this answer...";
        noteInput.dataset.field = "note";
        noteInput.dataset.qid = q.id;
        noteInput.dataset.focusKey = "note:" + q.id;
        card.appendChild(noteInput);
      }

      root.appendChild(card);
    }

    if (state.request.allowGlobalNote) {
      const gCard = el("section", "q-card");
      gCard.appendChild(el("label", "field-label", "Global note (optional context or redirection for the agent)"));
      const gArea = document.createElement("textarea");
      gArea.rows = 2;
      gArea.value = state.globalNote || "";
      gArea.placeholder = "Add overall context or override an assumption...";
      gArea.dataset.field = "global_note";
      gArea.dataset.focusKey = "global_note";
      gCard.appendChild(gArea);
      root.appendChild(gCard);
    }

    if (focusKey) {
      const nextEl = root.querySelector('[data-focus-key="' + focusKey.replace(/"/g, "") + '"]');
      if (nextEl) {
        nextEl.focus();
        if (selStart !== null && typeof nextEl.setSelectionRange === "function") {
          try { nextEl.setSelectionRange(selStart, selEnd ?? selStart); } catch (_) {}
        }
      }
    }
  }

  function focusActiveQuestionCard(shouldFocusInput) {
    const root = document.getElementById("questions-root");
    if (!root) return;
    const targetCard = root.querySelector('[data-qindex="' + state.activeTab + '"]');
    if (targetCard && typeof targetCard.scrollIntoView === "function") {
      targetCard.scrollIntoView({ behavior: "smooth", block: "nearest" });
      if (shouldFocusInput) {
        const textField = targetCard.querySelector('[data-field="text"]');
        if (textField && typeof textField.focus === "function") {
          textField.focus();
        }
      }
    }
  }

  document.addEventListener("click", function (ev) {
    const card = ev.target && ev.target.closest ? ev.target.closest(".q-card[data-qid]") : null;
    if (card && card.dataset.qid) lastInteractedQid = card.dataset.qid;

    const target = ev.target && ev.target.closest ? ev.target.closest("[data-action]") : null;
    if (!target) return;
    const action = target.dataset.action;
    const qid = target.dataset.qid;
    const val = target.dataset.val;

    if (action === "zoom_img") {
      target.classList.toggle("zoomed");
      return;
    }

    if (action === "toggle_mermaid" && target.dataset.mkey) {
      mermaidSourceOpen[target.dataset.mkey] = !mermaidSourceOpen[target.dataset.mkey];
      render();
      return;
    }

    if (action === "pick_att" && qid) {
      const fi = document.querySelector('input[type="file"][data-file-for="' + qid.replace(/"/g, "") + '"]');
      if (fi) fi.click();
      return;
    }

    if (action === "remove_att" && qid && target.dataset.attid) {
      const attId = target.dataset.attid;
      const q = state.request.questions.find(function (x) { return x.id === qid; });
      if (!q) return;
      const d = ensureDraft(q);
      d.attachments = d.attachments.filter(function (a) { return a.id !== attId; });
      render();
      flushPendingSyncs();
      if (RUNTIME.transport === "web") {
        syncedAttachmentIds.delete(attId);
        deleteAttachmentFromHost(qid, attId);
      } else {
        syncAttachmentsToHost(qid);
      }
      return;
    }

    if (action === "pick_single" && qid) {
      const qIdx = state.request.questions.findIndex(function (x) { return x.id === qid; });
      if (qIdx < 0) return;
      const q = state.request.questions[qIdx];
      const d = ensureDraft(q);
      flushPendingSyncs("q:" + qid);
      d.singleSelected = val;
      d.customEnabled = false;
      d.customText = "";
      if (state.validationErrors) delete state.validationErrors[qid];
      state.activeTab = Math.min(state.request.questions.length, qIdx + 1);
      render();
      syncQuestionToHost(qid, true);
      focusActiveQuestionCard(true);
      return;
    }

    if (action === "toggle_multi" && qid) {
      const qIdx = state.request.questions.findIndex(function (x) { return x.id === qid; });
      if (qIdx < 0) return;
      const q = state.request.questions[qIdx];
      const d = ensureDraft(q);
      const idx = d.multiSelected.indexOf(val);
      if (idx >= 0) {
        d.multiSelected.splice(idx, 1);
        if (state.validationErrors) delete state.validationErrors[qid];
      } else {
        const customCount = q.allowCustom && String(d.customText || "").trim().length > 0 ? 1 : 0;
        if (typeof q.maxSelections === "number" && d.multiSelected.length + customCount >= q.maxSelections) {
          if (!state.validationErrors) state.validationErrors = {};
          state.validationErrors[qid] = "Select at most " + q.maxSelections + " option(s).";
          state.activeTab = qIdx;
          render();
          return;
        }
        d.multiSelected.push(val);
        if (state.validationErrors) delete state.validationErrors[qid];
      }
      flushPendingSyncs("q:" + qid);
      state.activeTab = qIdx;
      render();
      syncQuestionToHost(qid, true);
      return;
    }

    if (action === "set_confirm" && qid) {
      const qIdx = state.request.questions.findIndex(function (x) { return x.id === qid; });
      if (qIdx < 0) return;
      const q = state.request.questions[qIdx];
      const d = ensureDraft(q);
      flushPendingSyncs("q:" + qid);
      d.confirmed = val === "true";
      if (state.validationErrors) delete state.validationErrors[qid];
      state.activeTab = Math.min(state.request.questions.length, qIdx + 1);
      render();
      syncQuestionToHost(qid, true);
      focusActiveQuestionCard(true);
      return;
    }

    if (action === "toggle_note" && qid) {
      noteOpen[qid] = !noteOpen[qid];
      render();
      return;
    }

    if (action === "cancel") {
      flushPendingSyncs();
      sendToHost({ v: 1, type: "cancel", reason: RUNTIME.transport === "web" ? "Cancelled in Web UI" : "Cancelled in Glimpse window" });
      return;
    }

    if (action === "submit") {
      sendSubmitToHost();
    }
  });

  document.addEventListener("change", function (ev) {
    const target = ev.target;
    if (!target || target.type !== "file" || !target.dataset || !target.dataset.fileFor) return;
    const qid = target.dataset.fileFor;
    handleFiles(qid, target.files);
    target.value = "";
  });

  document.addEventListener("dragover", function (ev) {
    const card = ev.target && ev.target.closest ? ev.target.closest(".q-card[data-qid]") : null;
    if (!card) return;
    ev.preventDefault();
    card.classList.add("drag-over");
  });

  document.addEventListener("dragleave", function (ev) {
    const card = ev.target && ev.target.closest ? ev.target.closest(".q-card[data-qid]") : null;
    if (card) card.classList.remove("drag-over");
  });

  document.addEventListener("drop", function (ev) {
    const card = ev.target && ev.target.closest ? ev.target.closest(".q-card[data-qid]") : null;
    if (!card) return;
    ev.preventDefault();
    card.classList.remove("drag-over");
    const qid = card.dataset.qid;
    const files = ev.dataTransfer && ev.dataTransfer.files ? ev.dataTransfer.files : null;
    handleFiles(qid, files);
  });

  document.addEventListener("paste", function (ev) {
    const items = ev.clipboardData && ev.clipboardData.items ? ev.clipboardData.items : null;
    if (!items) return;
    const activeCard = document.activeElement && document.activeElement.closest ? document.activeElement.closest(".q-card[data-qid]") : null;
    const fallbackQ = state.request.questions[state.activeTab] || state.request.questions.find(function (q) { return q.allowAttachments; });
    const targetQid = (activeCard && activeCard.dataset.qid) || lastInteractedQid || (fallbackQ && fallbackQ.id);
    if (!targetQid) return;
    for (let i = 0; i < items.length; i++) {
      if (items[i].type && items[i].type.startsWith("image/")) {
        const file = items[i].getAsFile();
        if (file) {
          ev.preventDefault();
          attachImageFile(targetQid, file);
        }
      }
    }
  });

  document.addEventListener("input", function (ev) {
    const target = ev.target;
    if (!target || !target.dataset) return;
    const field = target.dataset.field;
    const qid = target.dataset.qid;
    if (qid) lastInteractedQid = qid;

    if (field === "global_note") {
      state.globalNote = target.value;
      scheduleDebouncedSync("__global_note__", syncGlobalNoteToHost);
      return;
    }
    if (!qid) return;
    const q = state.request.questions.find(function (x) { return x.id === qid; });
    if (!q) return;
    const d = ensureDraft(q);

    if (field === "text") {
      d.textValue = target.value;
    } else if (field === "custom") {
      const prevSelected = d.singleSelected;
      d.customText = target.value;
      d.customEnabled = target.value.trim().length > 0;
      if (q.type === "single" && d.customEnabled) {
        d.singleSelected = null;
      }
      if (q.type === "single" && prevSelected !== d.singleSelected) {
        render();
      }
    } else if (field === "note") {
      d.note = target.value;
    }
    if (state.validationErrors) delete state.validationErrors[qid];
    if (pendingBaseRevisionByQid[qid] === undefined) {
      pendingBaseRevisionByQid[qid] = lastHostRevision;
    }
    scheduleDebouncedSync("q:" + qid, function () {
      syncQuestionToHost(qid, false);
    });
  });

  document.addEventListener("keydown", function (ev) {
    if (RUNTIME.transport === "glimpse" && ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.shiftKey) {
      const k = String(ev.key || "").toLowerCase();
      if (k === "w" || k === "q" || ev.code === "KeyW" || ev.code === "KeyQ") {
        ev.preventDefault();
        sendToHost({ v: 1, type: "close_window" });
        return;
      }
    }
    if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
      ev.preventDefault();
      sendSubmitToHost();
    }
  }, true);

  window.__piInterviewApplyState = function (nextPayload) {
    if (!nextPayload || nextPayload.version !== 1) return;
    const prevState = state;
    const tabChanged = nextPayload.activeTab !== state.activeTab;
    if (typeof nextPayload.revision === "number") {
      lastHostRevision = Math.max(lastHostRevision, nextPayload.revision);
    }
    recordSyncedAttachmentsFromState(nextPayload);
    if (prevState && prevState.drafts && nextPayload.drafts) {
      const pendingKeys = Object.keys(pendingInputTimers);
      for (let i = 0; i < pendingKeys.length; i++) {
        const key = pendingKeys[i];
        if (key === "__global_note__") {
          nextPayload.globalNote = prevState.globalNote;
        } else if (key.startsWith("q:")) {
          const qid = key.slice(2);
          const localDraft = prevState.drafts[qid];
          const hostDraft = nextPayload.drafts[qid];
          if (localDraft && hostDraft) {
            nextPayload.drafts[qid] = Object.assign({}, hostDraft, {
              singleSelected: localDraft.singleSelected,
              multiSelected: localDraft.multiSelected,
              textValue: localDraft.textValue,
              confirmed: localDraft.confirmed,
              customEnabled: localDraft.customEnabled,
              customText: localDraft.customText,
              note: localDraft.note
            });
          }
        }
      }
    }
    state = nextPayload;
    render();
    if (tabChanged) {
      focusActiveQuestionCard(false);
    }
  };

  if (RUNTIME.transport === "web" && typeof EventSource === "function") {
    const es = new EventSource(
      "/api/events?token=" + encodeURIComponent(RUNTIME.webToken) + "&clientId=" + encodeURIComponent(CLIENT_ID)
    );
    es.addEventListener("state", function (ev) {
      try {
        window.__piInterviewApplyState(JSON.parse(ev.data));
      } catch (_) {}
    });
    es.addEventListener("settled", function (ev) {
      isSettled = true;
      clearPendingInputTimers();
      const errBanner = document.getElementById("sync-error-banner");
      if (errBanner) {
        errBanner.textContent = "";
        errBanner.hidden = true;
      }
      const b = document.getElementById("settled-banner");
      if (b) {
        b.textContent = "Interview completed (" + ev.data + "). You may close this tab.";
        b.hidden = false;
      }
      es.close();
    });
  }

  render();
  const appRoot = document.getElementById("app");
  if (appRoot && typeof appRoot.focus === "function") {
    try { appRoot.focus(); } catch (_) {}
  }
  sendToHost({ v: 1, type: "ready" });
})();
</script>
</body>
</html>`;

	return { html, nonce, csp };
}
