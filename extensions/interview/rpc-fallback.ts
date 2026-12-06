import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { InterviewConfig } from "./config.ts";
import {
	buildAnswersFromDrafts,
	createEmptyDraft,
	formatAnswerSummary,
	type InterviewOutcome,
	type InterviewQuestion,
	type InterviewRequest,
	type QuestionDraft,
	validateDraftForSubmit,
} from "./schema.ts";

const RPC_OTHER_OPTION = "Other (custom answer)...";
const RPC_DECLINE_OPTION = "Decline interview";
const RPC_DONE_OPTION = "Done (continue)";

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function hydratePreseededDraft(question: InterviewQuestion, raw: unknown): QuestionDraft {
	const draft = createEmptyDraft(question);
	if (raw === undefined || raw === null) return draft;

	const rec = asRecord(raw);
	if (question.type === "single") {
		if (typeof raw === "string") {
			const match = question.options.find((o) => o.value === raw || o.label === raw);
			if (match) draft.singleSelected = match.value;
			else if (question.allowCustom) {
				draft.customEnabled = true;
				draft.customText = raw;
			}
		} else if (rec) {
			if (typeof rec.selected === "string") {
				const match = question.options.find((o) => o.value === rec.selected || o.label === rec.selected);
				if (match) draft.singleSelected = match.value;
			}
			if (question.allowCustom && typeof rec.customText === "string" && rec.customText.trim()) {
				draft.customEnabled = true;
				draft.customText = rec.customText;
				if (!draft.singleSelected) draft.singleSelected = null;
			}
			if (typeof rec.note === "string") draft.note = rec.note;
		}
		return draft;
	}

	if (question.type === "multi") {
		if (Array.isArray(raw)) {
			const selected: string[] = [];
			const customs: string[] = [];
			for (const entry of raw) {
				if (typeof entry !== "string") continue;
				const match = question.options.find((o) => o.value === entry || o.label === entry);
				if (match) selected.push(match.value);
				else if (question.allowCustom && entry.trim()) customs.push(entry.trim());
			}
			draft.multiSelected = [...new Set(selected)];
			if (customs.length > 0) {
				draft.customEnabled = true;
				draft.customText = customs.join("; ");
			}
		} else if (rec) {
			if (Array.isArray(rec.selected)) {
				const valid = new Set(question.options.map((o) => o.value));
				draft.multiSelected = [
					...new Set(rec.selected.filter((v): v is string => typeof v === "string" && valid.has(v))),
				];
			}
			if (question.allowCustom && typeof rec.customText === "string" && rec.customText.trim()) {
				draft.customEnabled = true;
				draft.customText = rec.customText;
			}
			if (typeof rec.note === "string") draft.note = rec.note;
		}
		return draft;
	}

	if (question.type === "text") {
		if (typeof raw === "string") {
			draft.textValue = raw;
		} else if (rec) {
			if (typeof rec.value === "string") draft.textValue = rec.value;
			if (typeof rec.note === "string") draft.note = rec.note;
		}
		return draft;
	}

	// confirm
	if (typeof raw === "boolean") {
		draft.confirmed = raw;
	} else if (typeof raw === "string") {
		const lower = raw.trim().toLowerCase();
		if (lower === "true" || lower === "yes" || lower === question.confirmLabel.toLowerCase()) {
			draft.confirmed = true;
		} else if (lower === "false" || lower === "no" || lower === question.cancelLabel.toLowerCase()) {
			draft.confirmed = false;
		} else if (question.allowCustom && raw.trim()) {
			draft.customEnabled = true;
			draft.customText = raw.trim();
		}
	} else if (rec) {
		if (typeof rec.confirmed === "boolean") draft.confirmed = rec.confirmed;
		if (question.allowCustom && typeof rec.customText === "string" && rec.customText.trim()) {
			draft.customEnabled = true;
			draft.customText = rec.customText;
		}
		if (typeof rec.note === "string") draft.note = rec.note;
	}
	return draft;
}

/**
 * Noninteractive anti-frontend (Debconf-inspired):
 * Never hangs in headless / `print` / `json` / subagent sessions.
 * Resolves via preseeded answers, configured defaults, or explicit structured refusal.
 */
export function runNoninteractiveInterviewFallback(
	request: InterviewRequest,
	config: InterviewConfig,
	startedAtMonoMs: number,
): InterviewOutcome {
	const elapsedMs = () => Math.max(0, Math.round(performance.now() - startedAtMonoMs));

	if (config.preseededAnswers) {
		const drafts: Record<string, QuestionDraft> = {};
		for (const q of request.questions) {
			drafts[q.id] = hydratePreseededDraft(q, config.preseededAnswers[q.id]);
		}
		const errors = validateDraftForSubmit(request, drafts);
		if (Object.keys(errors).length === 0) {
			const globalNoteRaw = config.preseededAnswers.globalNote;
			const globalNote =
				request.allowGlobalNote && typeof globalNoteRaw === "string" && globalNoteRaw.trim()
					? globalNoteRaw.trim()
					: undefined;
			return {
				action: "accept",
				surface: "noninteractive",
				answers: buildAnswersFromDrafts(request, drafts),
				...(globalNote ? { globalNote } : {}),
				elapsedMs: elapsedMs(),
			};
		}
		return {
			action: "decline",
			surface: "noninteractive",
			reason: `Preseeded answers failed validation: ${Object.entries(errors)
				.map(([id, msg]) => `${id}: ${msg}`)
				.join("; ")}`,
			elapsedMs: elapsedMs(),
		};
	}

	if (config.noninteractivePolicy === "defaults") {
		const drafts: Record<string, QuestionDraft> = {};
		for (const q of request.questions) {
			drafts[q.id] = createEmptyDraft(q, true);
		}
		const errors = validateDraftForSubmit(request, drafts);
		if (Object.keys(errors).length === 0) {
			return {
				action: "accept",
				surface: "noninteractive",
				answers: buildAnswersFromDrafts(request, drafts),
				elapsedMs: elapsedMs(),
			};
		}
	}

	return {
		action: "decline",
		surface: "noninteractive",
		reason:
			"Interactive UI is unavailable in non-interactive mode. Proceed with explicit stated assumptions or re-run interactively.",
		elapsedMs: elapsedMs(),
	};
}

/**
 * RPC dialog fallback when `ctx.mode === "rpc"` and `ctx.hasUI === true`
 * (where `ctx.ui.custom()` returns `undefined`, so we compose `select`, `confirm`, and `input`).
 */
export async function runRpcInterviewFallback(
	request: InterviewRequest,
	ui: Pick<ExtensionUIContext, "select" | "confirm" | "input">,
	signal: AbortSignal | undefined,
	startedAtMonoMs: number,
): Promise<InterviewOutcome> {
	const elapsedMs = () => Math.max(0, Math.round(performance.now() - startedAtMonoMs));
	const dialogOpts = { signal, blockedKind: "question" as const };
	const drafts: Record<string, QuestionDraft> = {};

	for (let i = 0; i < request.questions.length; i++) {
		if (signal?.aborted) {
			return { action: "cancel", surface: "rpc", reason: "Aborted", elapsedMs: elapsedMs() };
		}
		const q = request.questions[i]!;
		const draft = createEmptyDraft(q);
		const header = `[${i + 1}/${request.questions.length}] ${q.label}: ${q.question}`;

		if (q.type === "single") {
			const labelToValue = new Map<string, string>();
			const choices: string[] = [];
			for (const opt of q.options) {
				const rec = q.recommended === opt.value ? " (Recommended)" : "";
				const desc = opt.description ? ` - ${opt.description}` : "";
				const rendered = `${opt.label}${rec}${desc}`;
				labelToValue.set(rendered, opt.value);
				choices.push(rendered);
			}
			if (q.allowCustom) choices.push(RPC_OTHER_OPTION);
			choices.push(RPC_DECLINE_OPTION);

			const picked = await ui.select(header, choices, dialogOpts);
			if (picked === undefined) {
				return { action: "cancel", surface: "rpc", reason: "Cancelled in RPC dialog", elapsedMs: elapsedMs() };
			}
			if (picked === RPC_DECLINE_OPTION) {
				const reason = await ui.input("Optional reason for declining:", "Leave blank to skip", dialogOpts);
				return {
					action: "decline",
					surface: "rpc",
					...(reason?.trim() ? { reason: reason.trim() } : {}),
					elapsedMs: elapsedMs(),
				};
			}
			if (picked === RPC_OTHER_OPTION) {
				const custom = await ui.input(
					`${q.label} (custom answer):`,
					q.customPlaceholder ?? "Type your answer...",
					dialogOpts,
				);
				if (custom === undefined) {
					return { action: "cancel", surface: "rpc", reason: "Cancelled in RPC dialog", elapsedMs: elapsedMs() };
				}
				draft.customEnabled = true;
				draft.customText = custom;
			} else {
				draft.singleSelected = labelToValue.get(picked) ?? null;
			}
			drafts[q.id] = draft;
			continue;
		}

		if (q.type === "multi") {
			const selected = new Set<string>();
			let customText = "";
			while (true) {
				if (signal?.aborted) {
					return { action: "cancel", surface: "rpc", reason: "Aborted", elapsedMs: elapsedMs() };
				}
				const optionMap = new Map<string, string>();
				const choices: string[] = [];
				for (const opt of q.options) {
					const mark = selected.has(opt.value) ? "[x]" : "[ ]";
					const rec = q.recommended.includes(opt.value) ? " (Recommended)" : "";
					const rendered = `${mark} ${opt.label}${rec}`;
					optionMap.set(rendered, opt.value);
					choices.push(rendered);
				}
				if (q.allowCustom) {
					const customLabel = customText ? `[x] Other: ${customText}` : RPC_OTHER_OPTION;
					choices.push(customLabel);
				}
				choices.push(RPC_DONE_OPTION);
				choices.push(RPC_DECLINE_OPTION);

				const picked = await ui.select(header, choices, dialogOpts);
				if (picked === undefined) {
					return { action: "cancel", surface: "rpc", reason: "Cancelled in RPC dialog", elapsedMs: elapsedMs() };
				}
				if (picked === RPC_DECLINE_OPTION) {
					const reason = await ui.input("Optional reason for declining:", "Leave blank to skip", dialogOpts);
					return {
						action: "decline",
						surface: "rpc",
						...(reason?.trim() ? { reason: reason.trim() } : {}),
						elapsedMs: elapsedMs(),
					};
				}
				if (picked === RPC_DONE_OPTION) {
					const total = selected.size + (customText.trim() ? 1 : 0);
					const minReq = q.minSelections ?? (q.required ? 1 : 0);
					if (total < minReq) continue;
					break;
				}
				if (picked === RPC_OTHER_OPTION || picked.startsWith("[x] Other: ")) {
					const custom = await ui.input(
						`${q.label} (custom answer):`,
						q.customPlaceholder ?? "Type custom answer...",
						dialogOpts,
					);
					if (custom !== undefined) customText = custom;
					continue;
				}
				const val = optionMap.get(picked);
				if (val) {
					if (selected.has(val)) selected.delete(val);
					else if (q.maxSelections === undefined || selected.size + (customText.trim() ? 1 : 0) < q.maxSelections) {
						selected.add(val);
					}
				}
			}
			draft.multiSelected = [...selected];
			if (customText.trim()) {
				draft.customEnabled = true;
				draft.customText = customText;
			}
			drafts[q.id] = draft;
			continue;
		}

		if (q.type === "confirm") {
			if (!q.allowCustom) {
				const ok = await ui.confirm(q.label, q.question, dialogOpts);
				if (signal?.aborted) {
					return { action: "cancel", surface: "rpc", reason: "Aborted", elapsedMs: elapsedMs() };
				}
				draft.confirmed = ok;
			} else {
				const choices = [q.confirmLabel, q.cancelLabel, RPC_OTHER_OPTION, RPC_DECLINE_OPTION];
				const picked = await ui.select(header, choices, dialogOpts);
				if (picked === undefined) {
					return { action: "cancel", surface: "rpc", reason: "Cancelled in RPC dialog", elapsedMs: elapsedMs() };
				}
				if (picked === RPC_DECLINE_OPTION) {
					const reason = await ui.input("Optional reason for declining:", "Leave blank to skip", dialogOpts);
					return {
						action: "decline",
						surface: "rpc",
						...(reason?.trim() ? { reason: reason.trim() } : {}),
						elapsedMs: elapsedMs(),
					};
				}
				if (picked === RPC_OTHER_OPTION) {
					const custom = await ui.input(
						`${q.label} (custom qualification):`,
						q.customPlaceholder ?? "Type your explanation...",
						dialogOpts,
					);
					if (custom === undefined) {
						return { action: "cancel", surface: "rpc", reason: "Cancelled in RPC dialog", elapsedMs: elapsedMs() };
					}
					draft.customEnabled = true;
					draft.customText = custom;
				} else {
					draft.confirmed = picked === q.confirmLabel;
				}
			}
			drafts[q.id] = draft;
			continue;
		}

		// text
		const textVal = await ui.input(header, q.placeholder ?? "Type your response...", dialogOpts);
		if (textVal === undefined) {
			return { action: "cancel", surface: "rpc", reason: "Cancelled in RPC dialog", elapsedMs: elapsedMs() };
		}
		draft.textValue = textVal;
		drafts[q.id] = draft;
	}

	const errors = validateDraftForSubmit(request, drafts);
	if (Object.keys(errors).length > 0) {
		return {
			action: "decline",
			surface: "rpc",
			reason: `Incomplete answers: ${Object.values(errors).join("; ")}`,
			elapsedMs: elapsedMs(),
		};
	}

	const answers = buildAnswersFromDrafts(request, drafts);
	if (request.questions.length > 1) {
		const summary = request.questions
			.map((q) => `- ${q.label}: ${formatAnswerSummary(q, answers[q.id])}`)
			.join("\n");
		const confirmed = await ui.confirm(`Submit "${request.title}"?`, summary, dialogOpts);
		if (!confirmed) {
			return { action: "cancel", surface: "rpc", reason: "Submission cancelled at review step", elapsedMs: elapsedMs() };
		}
	}

	return {
		action: "accept",
		surface: "rpc",
		answers,
		elapsedMs: elapsedMs(),
	};
}
