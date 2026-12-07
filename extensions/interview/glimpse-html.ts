import { randomBytes } from "node:crypto";
import {
	type InterviewQuestion,
	type InterviewRequest,
	MAX_TEXT_LENGTH,
	type QuestionDraft,
} from "./schema.ts";
import type { InterviewModel } from "./state.ts";

export interface GlimpseHostPayload {
	version: 1;
	request: InterviewRequest;
	activeTab: number;
	drafts: Record<string, QuestionDraft>;
	globalNote: string;
	validationErrors: Record<string, string>;
	revision: number;
}

export type GlimpseGuestMessage =
	| { v: 1; type: "ready" }
	| {
			v: 1;
			type: "sync";
			drafts: Record<string, Partial<QuestionDraft>>;
			globalNote?: string;
			activeTab?: number;
	  }
	| {
			v: 1;
			type: "submit";
			drafts: Record<string, Partial<QuestionDraft>>;
			globalNote?: string;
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

export function buildGlimpseCsp(nonce: string): string {
	return [
		"default-src 'none'",
		`style-src 'nonce-${nonce}'`,
		`script-src 'nonce-${nonce}'`,
		"img-src data:",
		"frame-src 'none'",
		"object-src 'none'",
		"base-uri 'none'",
		"form-action 'none'",
	].join("; ");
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

function sanitizeIncomingDraftForQuestion(
	question: InterviewQuestion,
	rawDraft: Record<string, unknown>,
): Partial<QuestionDraft> {
	const patch: Partial<QuestionDraft> = {};

	if (question.type === "single") {
		if (rawDraft.singleSelected === null) {
			patch.singleSelected = null;
		} else if (typeof rawDraft.singleSelected === "string") {
			if (question.options.some((o) => o.value === rawDraft.singleSelected)) {
				patch.singleSelected = rawDraft.singleSelected;
			}
		}
		if (question.allowCustom && typeof rawDraft.customText === "string") {
			const clamped = clampString(rawDraft.customText) ?? "";
			patch.customText = clamped;
			patch.customEnabled = typeof rawDraft.customEnabled === "boolean" ? rawDraft.customEnabled : clamped.trim().length > 0;
		}
	} else if (question.type === "multi") {
		if (Array.isArray(rawDraft.multiSelected)) {
			const valid = new Set(question.options.map((o) => o.value));
			const filtered = [
				...new Set(rawDraft.multiSelected.filter((v): v is string => typeof v === "string" && valid.has(v))),
			];
			patch.multiSelected =
				question.maxSelections !== undefined ? filtered.slice(0, question.maxSelections) : filtered;
		}
		if (question.allowCustom && typeof rawDraft.customText === "string") {
			const clamped = clampString(rawDraft.customText) ?? "";
			patch.customText = clamped;
			patch.customEnabled = typeof rawDraft.customEnabled === "boolean" ? rawDraft.customEnabled : clamped.trim().length > 0;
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
			patch.customEnabled = typeof rawDraft.customEnabled === "boolean" ? rawDraft.customEnabled : clamped.trim().length > 0;
		}
	}

	if (typeof rawDraft.note === "string") {
		patch.note = clampString(rawDraft.note) ?? "";
	}
	return patch;
}

function sanitizeIncomingDraftMap(
	rawDrafts: unknown,
	request: InterviewRequest,
): Record<string, Partial<QuestionDraft>> {
	const rec = asRecord(rawDrafts);
	const out: Record<string, Partial<QuestionDraft>> = {};
	if (!rec) return out;
	for (const q of request.questions) {
		const rawQ = asRecord(rec[q.id]);
		if (!rawQ) continue;
		out[q.id] = sanitizeIncomingDraftForQuestion(q, rawQ);
	}
	return out;
}

/**
 * Host-side validation of untrusted Glimpse guest JSON messages.
 * Drops unknown message types, strips forged option values, and clamps all string fields.
 */
export function parseGlimpseGuestMessage(raw: unknown, request: InterviewRequest): GlimpseGuestMessage | undefined {
	const rec = asRecord(raw);
	if (!rec || rec.v !== 1 || typeof rec.type !== "string") return undefined;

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
			return {
				v: 1,
				type: "sync",
				drafts,
				...(globalNote !== undefined ? { globalNote } : {}),
				...(activeTab !== undefined ? { activeTab } : {}),
			};
		}

		case "submit": {
			const drafts = sanitizeIncomingDraftMap(rec.drafts, request);
			const globalNote = request.allowGlobalNote ? clampString(rec.globalNote) : undefined;
			return {
				v: 1,
				type: "submit",
				drafts,
				...(globalNote !== undefined ? { globalNote } : {}),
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
	options: { appearance?: "dark" | "light"; nonce?: string } = {},
): { html: string; nonce: string } {
	const nonce = options.nonce ?? randomBytes(16).toString("base64");
	const csp = buildGlimpseCsp(nonce);
	const initialPayload = safeJsonForScript(buildGlimpseHostPayload(model));
	const appearance = options.appearance === "light" ? "light" : "dark";
	const safeTitle = escapeHtml(model.request.title);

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
  --amber: #f2cc60;
  --error: #ff7b72;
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
  --amber: #9a6700;
  --error: #cf222e;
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
}
.q-card.has-error { border-color: var(--error); }
.q-card.is-active { border-color: var(--accent); }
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
.note-toggle {
  align-self: flex-start;
  background: transparent;
  border: none;
  color: var(--dim);
  font-size: 12px;
  padding: 2px 0;
  cursor: pointer;
}
.note-toggle:hover { color: var(--muted); }
.decline-box {
  background: var(--surface);
  border: 1px solid var(--amber);
  border-radius: 10px;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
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
.btn-warn {
  border-color: var(--amber);
  color: var(--amber);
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
<div id="app">
  <header>
    <div class="title-wrap">
      <h1 class="title" id="hdr-title"></h1>
      <p class="desc" id="hdr-desc" hidden></p>
    </div>
    <span class="sync-pill">TUI synced</span>
  </header>
  <main id="questions-root"></main>
  <footer>
    <div class="foot-left">
      <button type="button" class="btn btn-dim" data-action="close_window">Back to TUI</button>
      <span class="hint">Cmd/Ctrl+Enter submit</span>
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
  let state = ${initialPayload};
  const noteOpen = Object.create(null);

  function sendToHost(msg) {
    if (window.glimpse && typeof window.glimpse.send === "function") {
      window.glimpse.send(msg);
    }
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
        note: ""
      };
    }
    return state.drafts[q.id];
  }

  function syncToHost() {
    sendToHost({
      v: 1,
      type: "sync",
      drafts: state.drafts,
      globalNote: state.globalNote,
      activeTab: state.activeTab
    });
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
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
      const head = el("div", "q-head");
      head.appendChild(el("span", "q-tag", (i + 1) + ". " + q.label));
      const metaParts = [q.type];
      if (!q.required) metaParts.push("optional");
      head.appendChild(el("span", "q-meta", metaParts.join(" · ")));
      card.appendChild(head);

      card.appendChild(el("p", "q-prompt", q.question));
      if (q.context) {
        card.appendChild(el("p", "q-context", q.context));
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

      const showNote = Boolean(noteOpen[q.id] || (draft.note && draft.note.length > 0));
      const toggleBtn = el("button", "note-toggle", showNote ? "- Hide note" : "+ Add note for this question");
      toggleBtn.type = "button";
      toggleBtn.dataset.action = "toggle_note";
      toggleBtn.dataset.qid = q.id;
      card.appendChild(toggleBtn);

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
    const target = ev.target && ev.target.closest ? ev.target.closest("[data-action]") : null;
    if (!target) return;
    const action = target.dataset.action;
    const qid = target.dataset.qid;
    const val = target.dataset.val;

    if (action === "pick_single" && qid) {
      const qIdx = state.request.questions.findIndex(function (x) { return x.id === qid; });
      if (qIdx < 0) return;
      const q = state.request.questions[qIdx];
      const d = ensureDraft(q);
      d.singleSelected = val;
      d.customEnabled = false;
      if (state.validationErrors) delete state.validationErrors[qid];
      state.activeTab = Math.min(state.request.questions.length, qIdx + 1);
      render();
      syncToHost();
      focusActiveQuestionCard(true);
      return;
    }

    if (action === "toggle_multi" && qid) {
      const qIdx = state.request.questions.findIndex(function (x) { return x.id === qid; });
      if (qIdx < 0) return;
      const q = state.request.questions[qIdx];
      const d = ensureDraft(q);
      const idx = d.multiSelected.indexOf(val);
      if (idx >= 0) d.multiSelected.splice(idx, 1);
      else d.multiSelected.push(val);
      if (state.validationErrors) delete state.validationErrors[qid];
      state.activeTab = qIdx;
      render();
      syncToHost();
      return;
    }

    if (action === "set_confirm" && qid) {
      const qIdx = state.request.questions.findIndex(function (x) { return x.id === qid; });
      if (qIdx < 0) return;
      const q = state.request.questions[qIdx];
      const d = ensureDraft(q);
      d.confirmed = val === "true";
      if (state.validationErrors) delete state.validationErrors[qid];
      state.activeTab = Math.min(state.request.questions.length, qIdx + 1);
      render();
      syncToHost();
      focusActiveQuestionCard(true);
      return;
    }

    if (action === "toggle_note" && qid) {
      noteOpen[qid] = !noteOpen[qid];
      render();
      return;
    }

    if (action === "close_window") {
      sendToHost({ v: 1, type: "close_window" });
      return;
    }

    if (action === "cancel") {
      sendToHost({ v: 1, type: "cancel", reason: "Cancelled in Glimpse window" });
      return;
    }

    if (action === "submit") {
      sendToHost({
        v: 1,
        type: "submit",
        drafts: state.drafts,
        globalNote: state.globalNote
      });
    }
  });

  document.addEventListener("input", function (ev) {
    const target = ev.target;
    if (!target || !target.dataset) return;
    const field = target.dataset.field;
    const qid = target.dataset.qid;

    if (field === "global_note") {
      state.globalNote = target.value;
      syncToHost();
      return;
    }
    if (!qid) return;
    const q = state.request.questions.find(function (x) { return x.id === qid; });
    if (!q) return;
    const d = ensureDraft(q);

    if (field === "text") {
      d.textValue = target.value;
    } else if (field === "custom") {
      d.customText = target.value;
      d.customEnabled = target.value.trim().length > 0;
      if (q.type === "single" && d.customEnabled) {
        d.singleSelected = null;
      }
    } else if (field === "note") {
      d.note = target.value;
    }
    if (state.validationErrors) delete state.validationErrors[qid];
    syncToHost();
  });

  document.addEventListener("keydown", function (ev) {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
      ev.preventDefault();
      sendToHost({
        v: 1,
        type: "submit",
        drafts: state.drafts,
        globalNote: state.globalNote
      });
    }
  });

  window.__piInterviewApplyState = function (nextPayload) {
    if (!nextPayload || nextPayload.version !== 1) return;
    const tabChanged = nextPayload.activeTab !== state.activeTab;
    state = nextPayload;
    render();
    if (tabChanged) {
      focusActiveQuestionCard(false);
    }
  };

  render();
  sendToHost({ v: 1, type: "ready" });
})();
</script>
</body>
</html>`;

	return { html, nonce };
}
