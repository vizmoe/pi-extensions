import type { AgentToolResult, ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";
import { getPiRuntimeVersion, loadHostExtensionSettings } from "../shared/config.ts";
import { ICONS, iconGap, paintTone, renderSep } from "../shared/icons.ts";
import {
	DEFAULT_INTERVIEW_CONFIG,
	type GlimpseMode,
	type InterviewCapabilities,
	type InterviewConfig,
	loadInterviewConfigWithSources,
	probeInterviewCapabilities,
	type WebMode,
} from "./config.ts";
import { InterviewQueue, type RunInterviewOptions, runInterview } from "./controller.ts";
import {
	extractImageContentsFromOutcome,
	formatAnswerSummary,
	formatInterviewResultForModel,
	INTERVIEW_OUTPUT_SCHEMA,
	INTERVIEW_PARAMS_SCHEMA,
	type InterviewOutcome,
	type InterviewRequest,
	type InterviewToolParams,
	MAX_ATTACHMENT_BYTES,
	MAX_ATTACHMENTS_PER_QUESTION,
	MAX_TOTAL_ATTACHMENT_BYTES,
	normalizeInterviewRequest,
	outcomeToStructuredContent,
	prepareInterviewArguments,
} from "./schema.ts";
import { requestFingerprint, type SerializableDraftSnapshot } from "./state.ts";

export interface InterviewToolDetails {
	request: InterviewRequest;
	outcome: InterviewOutcome;
}

interface SavedCancelledInterview {
	request: InterviewRequest;
	snapshot: SerializableDraftSnapshot;
	hasContent: boolean;
	origin: "tool" | "demo";
	savedAtMs: number;
}

function truncateAscii(text: string, maxCols: number): string {
	if (maxCols <= 0) return "";
	if (visibleWidth(text) <= maxCols) return text;
	if (maxCols <= 3) return ".".repeat(maxCols);
	return `${sliceByColumn(text, 0, maxCols - 3, true)}...`;
}

function styledIcon(theme: Theme, icon: string, color: Parameters<typeof paintTone>[1]): string {
	return `${paintTone(theme, color, icon)}${iconGap(icon)}`;
}

function makeSimpleComponent(renderFn: (width: number) => string[]): Component {
	return {
		invalidate() {},
		render(width: number): string[] {
			const safeW = Math.max(16, width);
			return renderFn(safeW).map((line) => (visibleWidth(line) > safeW ? sliceByColumn(line, 0, safeW, true) : line));
		},
	};
}

export const INTERVIEW_TOOL_PROMPT_SNIPPET =
	"Ask the user a structured interactive questionnaire (single, multi, confirm, text, info + rich media) instead of listing questions in plain text.";

export const INTERVIEW_TOOL_PROMPT_GUIDELINES: readonly string[] = [
	"Whenever you need to ask the user clarifying questions, present architectural trade-offs, or get a decision among concrete options, call `interview` instead of writing numbered question/option lists in plain prose.",
	"Investigate the workspace first (read/grep/ls/bash); invoke `interview` only when the answer cannot be verified locally and materially changes the path (divergent preferences, missing external requirements, irreversible or high-rework choices, or explicit user request). Never use `interview` for routine tool-permission theater or low-cost reversible defaults—pick the best-supported default and state your assumption.",
	"Batch orthogonal decisions into one `interview` call (prefer 1-3 questions, max 4 unless a deep discovery interview is requested). Order the leading option first and pass its `value` in `recommended` (never append '(Recommended)' to `label`, and never add a manual 'Other' option—the UI provides custom text, notes, and image attachments automatically). Attach concise `media` (`table`, `diff`, `mermaid`, `chart`) instead of dumping tables or patches into plain `context`.",
	"Honor every field returned by `interview`: on `accept`, apply selected values, `customText`, per-question `note`, `globalNote`, and any returned image attachments; on `cancel` (or non-interactive `decline`), stop and let the user steer—do not guess silently or immediately re-open the same questionnaire.",
];

export const INTERVIEW_TOOL_DESCRIPTION = [
	"Pause and present a batched structured questionnaire (1-4 orthogonal questions) to clarify ambiguous requirements, decide between divergent approaches, or confirm high-impact changes.",
	"Authoring rules:",
	"- Pick the matching question type: `single` (2-4 mutually exclusive choices), `multi` (independent checkboxes), `confirm` (binary Yes/No—prefer over 2-option `single`), `text` (only for genuinely open-ended input), `info` (optional read-only context/media panel).",
	"- Keep each entry to one focused question ending with `?` (avoid compound 'A and also B?' questions) and a short abbreviated tab `label` (<= 16 chars, e.g. 'Auth', 'Cache', 'Scope').",
	"- For `single`/`multi`, write short labels (1-5 words) and one concise `description` sentence per option explaining concrete trade-offs or impact (no time estimates). Put the recommended option first and pass its `value` in `recommended` (do not write '(Recommended)' inside `label`). Never add an 'Other'/'Custom' choice—the UI provides custom input, notes, and image attachments automatically.",
	"- Ground non-trivial trade-offs with structured `media` blocks (`table`, `diff`, `mermaid`, `chart`, `code`, `markdown`, `image`) instead of long prose in `context`.",
	'Example: {"title":"Cache Strategy","questions":[{"id":"store","type":"single","label":"Store","question":"Which cache backend should the API client use?","media":[{"kind":"table","title":"Trade-offs","headers":["Option","P95","Persistence"],"rows":[["LRU","1ms","Process"],["Disk","8ms","Restarts"]]}],"options":[{"label":"In-memory LRU","value":"lru","description":"Fastest with zero disk I/O; clears on restart."},{"label":"Disk JSON","value":"disk","description":"Survives restarts; adds disk read/write latency."}],"recommended":["lru"]},{"id":"migrate","type":"confirm","label":"Migrate","question":"Update existing callers to use the cache wrapper now?","confirmLabel":"Update now","cancelLabel":"Wrap only","defaultConfirm":true}]}',
].join("\n");

export function shouldHideInterviewTool(config: InterviewConfig, hasUI: boolean): boolean {
	if (!config.enabled) return true;
	const hasPreseeded = Boolean(config.preseededAnswers && Object.keys(config.preseededAnswers).length > 0);
	return !hasUI && config.noninteractivePolicy === "unavailable" && !hasPreseeded;
}

export function buildDemoInterviewRequest(): InterviewRequest {
	return normalizeInterviewRequest({
		title: "Pi Interview Demo",
		description:
			"Verify single-select, multi-select, text, confirm, rich media (Mermaid, table, chart, diff), screenshot paste, and Glimpse/Web sync.",
		questions: [
			{
				id: "strategy",
				type: "single",
				label: "Strategy",
				question: "Which caching layer should we add to the API client?",
				media: [
					{
						kind: "mermaid",
						title: "Request flow",
						content: "graph LR\n  Client[Client] --> Cache[Cache Layer] --> Upstream[Upstream API]",
					},
					{
						kind: "table",
						title: "Trade-off matrix",
						headers: ["Option", "Latency", "Persistence", "Deps"],
						rows: [
							["In-memory LRU", "< 1 ms", "Per-process", "0"],
							["Disk JSON cache", "4-12 ms", "Across restarts", "0"],
						],
					},
					{
						kind: "chart",
						title: "P95 latency comparison",
						chartType: "bar",
						labels: ["No cache", "Disk JSON", "In-memory LRU"],
						series: [{ name: "P95", values: [180, 11, 1] }],
						unit: "ms",
					},
				],
				options: [
					{
						label: "In-memory LRU",
						value: "lru",
						description: "Zero external dependencies; fast per-process cache.",
						preview: "const cache = new Map<string, Entry>();\n// bounded LRU eviction",
					},
					{
						label: "Disk JSON cache",
						value: "disk",
						description: "Survives restarts; slightly higher read/write latency.",
					},
				],
				recommended: ["lru"],
				allowCustom: true,
			},
			{
				id: "checks",
				type: "multi",
				label: "Checks",
				question: "Which verification checks should run before shipping?",
				media: [
					{
						kind: "diff",
						title: "Proposed cache hook",
						content:
							'@@ -12,2 +12,5 @@\n export async function fetchUser(id: string) {\n+  const hit = cache.get(id);\n+  if (hit) return hit;\n   return await httpGet("/users/" + id);\n }',
					},
				],
				options: [
					{ label: "Unit tests", value: "unit" },
					{ label: "Integration tests", value: "integration" },
					{ label: "Visual audit", value: "visual" },
				],
				recommended: ["unit"],
				allowCustom: true,
			},
			{
				id: "notes",
				type: "text",
				label: "Constraint",
				question: "Any naming convention, hard constraint, or screenshot to attach?",
				placeholder: "e.g. keep zero-subprocess invariant (Cmd+V in Glimpse/Web to paste an image)",
				required: false,
			},
			{
				id: "proceed",
				type: "confirm",
				label: "Confirm",
				question: "Proceed with implementation after reviewing these choices?",
				confirmLabel: "Proceed",
				cancelLabel: "Hold",
				defaultConfirm: true,
				allowCustom: true,
			},
		],
	});
}

function safeNotify(
	ctx: Pick<ExtensionContext, "hasUI" | "ui">,
	message: string,
	type: "info" | "warning" | "error",
): void {
	if (!ctx.hasUI) return;
	try {
		ctx.ui.notify(message, type);
	} catch {
		// Ignore stale ExtensionContext errors after session shutdown/disposal
	}
}

function isSessionDisposedOutcome(outcome: InterviewOutcome, signal: AbortSignal): boolean {
	return signal.aborted || (outcome.action === "cancel" && outcome.reason === "Interview UI disposed");
}

function isTrustedProject(ctx: Partial<Pick<ExtensionContext, "isProjectTrusted">>): boolean {
	return typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() === true : false;
}

export default function interviewExtension(pi: ExtensionAPI): void {
	let config: InterviewConfig = { ...DEFAULT_INTERVIEW_CONFIG };
	let configSources: string[] = [];
	let lastError: string | undefined;
	let activeTransport: InterviewCapabilities["recommendedTransport"] | undefined;
	let activeWebPort: number | undefined;
	let activeRunToken = 0;
	const queue = new InterviewQueue();
	let sessionAbortController = new AbortController();
	let lastCancelled: SavedCancelledInterview | undefined;
	const draftsByFingerprint = new Map<string, SavedCancelledInterview>();

	const runTrackedInterview = async (
		request: InterviewRequest,
		ctx: Pick<ExtensionContext, "mode" | "hasUI" | "ui">,
		opts: Omit<RunInterviewOptions, "config" | "queue" | "onCapabilitiesResolved" | "onWebStarted" | "onError">,
	): Promise<InterviewOutcome> => {
		const token = ++activeRunToken;
		try {
			return await runInterview(request, ctx, {
				...opts,
				config,
				queue,
				onCapabilitiesResolved: (caps) => {
					if (activeRunToken === token) activeTransport = caps.recommendedTransport;
				},
				onWebStarted: (info) => {
					if (activeRunToken === token) activeWebPort = info.port;
				},
				onError: (errMsg) => {
					lastError = errMsg;
				},
			});
		} catch (err) {
			lastError = err instanceof Error ? err.message : String(err);
			throw err;
		} finally {
			if (activeRunToken === token) {
				activeTransport = undefined;
				activeWebPort = undefined;
			}
		}
	};

	const saveCancelledDraft = (
		request: InterviewRequest,
		snapshot: SerializableDraftSnapshot,
		hasContent: boolean,
		origin: "tool" | "demo",
	): void => {
		const entry: SavedCancelledInterview = {
			request,
			snapshot,
			hasContent,
			origin,
			savedAtMs: Date.now(),
		};
		lastCancelled = entry;
		draftsByFingerprint.set(requestFingerprint(request), entry);
	};

	const clearSavedDraft = (request: InterviewRequest): void => {
		const fp = requestFingerprint(request);
		draftsByFingerprint.delete(fp);
		if (lastCancelled && requestFingerprint(lastCancelled.request) === fp) {
			lastCancelled = undefined;
		}
	};

	pi.on("session_start", (_event, ctx) => {
		if (!sessionAbortController.signal.aborted) {
			sessionAbortController.abort();
		}
		sessionAbortController = new AbortController();
		const cwd = ctx.sessionManager.getCwd() || ctx.cwd;
		const loaded = loadInterviewConfigWithSources(cwd, isTrustedProject(ctx));
		config = loaded.config;
		configSources = loaded.sources;
		lastError = undefined;
	});

	pi.on("session_shutdown", () => {
		sessionAbortController.abort();
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (shouldHideInterviewTool(config, ctx.hasUI)) {
			event.systemPromptOptions.selectedTools = event.systemPromptOptions.selectedTools.filter(
				(name) => name !== "interview",
			);
		}
	});

	pi.registerTool<typeof INTERVIEW_PARAMS_SCHEMA, InterviewToolDetails>({
		name: "interview",
		label: "Interview",
		description: INTERVIEW_TOOL_DESCRIPTION,
		promptSnippet: INTERVIEW_TOOL_PROMPT_SNIPPET,
		promptGuidelines: [...INTERVIEW_TOOL_PROMPT_GUIDELINES],
		executionMode: "sequential",
		parameters: INTERVIEW_PARAMS_SCHEMA,
		outputSchema: INTERVIEW_OUTPUT_SCHEMA,
		prepareArguments: prepareInterviewArguments,

		async execute(
			_toolCallId: string,
			params: InterviewToolParams,
			signal: AbortSignal | undefined,
			_onUpdate,
			ctx,
		): Promise<AgentToolResult<InterviewToolDetails>> {
			const request = normalizeInterviewRequest(params);
			if (!config.enabled) {
				const outcome: InterviewOutcome = {
					action: "decline",
					surface: "noninteractive",
					reason: "pi-interview is disabled by configuration.",
					elapsedMs: 0,
				};
				return {
					content: [{ type: "text", text: formatInterviewResultForModel(request, outcome) }],
					details: { request, outcome },
					structuredContent: outcomeToStructuredContent(outcome),
				};
			}

			const cwd = ctx.sessionManager.getCwd() || ctx.cwd;
			const matchingSaved = draftsByFingerprint.get(requestFingerprint(request));
			const sessionSignal = sessionAbortController.signal;
			const runSignal = signal ? AbortSignal.any([signal, sessionSignal]) : sessionSignal;
			const outcome = await runTrackedInterview(request, ctx, {
				cwd,
				projectTrusted: isTrustedProject(ctx),
				signal: runSignal,
				initialDraft: matchingSaved?.snapshot,
				onDraftSaved: (req, snap, hasContent) => saveCancelledDraft(req, snap, hasContent, "tool"),
				onDraftCleared: (req) => clearSavedDraft(req),
			});

			if (outcome.action === "cancel" && !isSessionDisposedOutcome(outcome, runSignal)) {
				safeNotify(
					ctx,
					`Interview cancelled (${outcome.reason ?? "Esc"}). Run /interview resume to reopen${lastCancelled?.hasContent ? " with your saved answers" : ""}.`,
					"info",
				);
			}

			return {
				content: [
					{ type: "text", text: formatInterviewResultForModel(request, outcome) },
					...extractImageContentsFromOutcome(outcome),
				],
				details: { request, outcome },
				structuredContent: outcomeToStructuredContent(outcome),
			};
		},

		renderCall(args: InterviewToolParams, theme: Theme): Component {
			const request = normalizeInterviewRequest(args);
			return makeSimpleComponent((width) => {
				const sep = renderSep(theme);
				const lead = `${styledIcon(theme, ICONS.progress, "accent")}${theme.fg("text", "interview")}`;
				const count = theme.fg("dim", `${request.questions.length}q`);
				const labels = request.questions.map((q) => q.label).join(", ");
				const titleText = theme.fg("muted", truncateAscii(request.title, Math.max(8, Math.floor(width * 0.45))));
				const base = `${lead}${sep}${titleText}${sep}${count}`;
				const rem = width - visibleWidth(base) - visibleWidth(sep);
				if (rem >= 10) {
					return [`${base}${sep}${theme.fg("dim", truncateAscii(labels, rem))}`];
				}
				return [base];
			});
		},

		renderResult(result: AgentToolResult<InterviewToolDetails>, options, theme: Theme): Component {
			const details = result.details;
			if (!details?.request || !details?.outcome) {
				const fallback = result.content.find((c) => c.type === "text")?.text ?? "Interview finished.";
				return makeSimpleComponent((width) => [theme.fg("muted", truncateAscii(fallback, width))]);
			}

			const { request, outcome } = details;
			return makeSimpleComponent((width) => {
				const sep = renderSep(theme);
				const lines: string[] = [];

				if (outcome.action === "accept") {
					const head = `${styledIcon(theme, ICONS.clean, "success")}${theme.fg("success", "accepted")}${sep}${theme.fg("text", truncateAscii(request.title, Math.max(8, width - 28)))}${sep}${theme.fg("dim", outcome.surface)}`;
					lines.push(head);
					const answerable = request.questions.filter((q) => q.type !== "info");
					const maxVisible = options.expanded ? answerable.length : Math.min(4, answerable.length);
					for (let i = 0; i < maxVisible; i++) {
						const q = answerable[i]!;
						const ans = outcome.answers[q.id];
						const labelWithColon = `${q.label}:`;
						const prefix = `  ${theme.fg("muted", labelWithColon)} `;
						const summary = formatAnswerSummary(q, ans);
						lines.push(
							`${prefix}${theme.fg("text", truncateAscii(summary, Math.max(8, width - visibleWidth(prefix))))}`,
						);
						if (options.expanded && ans?.note) {
							const noteText = `note: ${truncateAscii(ans.note, Math.max(8, width - 10))}`;
							lines.push(`    ${theme.fg("dim", noteText)}`);
						}
					}
					if (!options.expanded && answerable.length > maxVisible) {
						lines.push(theme.fg("dim", `  +${answerable.length - maxVisible} more answer(s)`));
					}
					if (outcome.globalNote) {
						const globalNoteText = `global note: ${truncateAscii(outcome.globalNote, Math.max(8, width - 15))}`;
						lines.push(`  ${theme.fg("dim", globalNoteText)}`);
					}
				} else if (outcome.action === "decline") {
					const head = `${styledIcon(theme, ICONS.warning, "amber")}${paintTone(theme, "amber", "declined")}${sep}${theme.fg("muted", truncateAscii(request.title, Math.max(8, width - 28)))}${sep}${theme.fg("dim", outcome.surface)}`;
					lines.push(head);
					if (outcome.reason) {
						lines.push(`  ${theme.fg("muted", truncateAscii(outcome.reason, Math.max(8, width - 4)))}`);
					}
				} else {
					const head = `${styledIcon(theme, ICONS.failed, "dim")}${theme.fg("dim", "cancelled")}${sep}${theme.fg("muted", truncateAscii(request.title, Math.max(8, width - 28)))}${sep}${theme.fg("dim", outcome.surface)}`;
					lines.push(head);
					if (outcome.reason) {
						lines.push(`  ${theme.fg("dim", truncateAscii(outcome.reason, Math.max(8, width - 4)))}`);
					}
				}

				return lines;
			});
		},
	});

	pi.registerCommand("interview", {
		description:
			"Inspect status, resume cancelled interview, configure Glimpse/Web, or run demo (/interview [status|resume|glimpse <auto|on-demand|off>|float <on|off>|nodock <on|off>|web <on-demand|auto|always|off>|demo])",
		handler: async (args: string, ctx: ExtensionContext) => {
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			const sub = (tokens[0] ?? "status").toLowerCase();
			const cwd = ctx.sessionManager.getCwd() || ctx.cwd;

			if (sub === "glimpse") {
				const next = tokens[1]?.toLowerCase() as GlimpseMode | undefined;
				if (next !== "on-demand" && next !== "auto" && next !== "off") {
					ctx.ui.notify("Usage: /interview glimpse <auto|on-demand|off>", "warning");
					return;
				}
				config = { ...config, glimpse: next };
				ctx.ui.notify(`pi-interview glimpse mode -> ${next}`, "info");
				return;
			}

			if (sub === "float") {
				const flag = tokens[1]?.toLowerCase();
				if (flag !== "on" && flag !== "off") {
					ctx.ui.notify("Usage: /interview float <on|off>", "warning");
					return;
				}
				config = { ...config, glimpseFloating: flag === "on" };
				ctx.ui.notify(`pi-interview glimpse floating -> ${flag}`, "info");
				return;
			}

			if (sub === "nodock") {
				const flag = tokens[1]?.toLowerCase();
				if (flag !== "on" && flag !== "off") {
					ctx.ui.notify("Usage: /interview nodock <on|off>", "warning");
					return;
				}
				config = { ...config, glimpseNoDock: flag === "on" };
				ctx.ui.notify(`pi-interview glimpse noDock -> ${flag}`, "info");
				return;
			}

			if (sub === "web") {
				const next = tokens[1]?.toLowerCase() as WebMode | undefined;
				if (next !== "on-demand" && next !== "auto" && next !== "always" && next !== "off") {
					ctx.ui.notify("Usage: /interview web <on-demand|auto|always|off>", "warning");
					return;
				}
				config = { ...config, web: next };
				ctx.ui.notify(`pi-interview web mode -> ${next}`, "info");
				return;
			}

			if (sub === "resume") {
				const saved = lastCancelled;
				if (!saved) {
					safeNotify(ctx, "No cancelled interview to resume in this session.", "info");
					return;
				}
				const sessionSignal = sessionAbortController.signal;
				const outcome = await runTrackedInterview(saved.request, ctx, {
					cwd,
					projectTrusted: isTrustedProject(ctx),
					signal: sessionSignal,
					initialDraft: saved.snapshot,
					onDraftSaved: (req, snap, hasContent) => saveCancelledDraft(req, snap, hasContent, saved.origin),
					onDraftCleared: (req) => clearSavedDraft(req),
				});
				if (isSessionDisposedOutcome(outcome, sessionSignal)) {
					return;
				}
				const formatted = formatInterviewResultForModel(saved.request, outcome);
				if (outcome.action === "accept" && saved.origin === "tool") {
					const images = extractImageContentsFromOutcome(outcome);
					pi.sendUserMessage(
						images.length > 0 ? [{ type: "text", text: formatted }, ...images] : formatted,
						ctx.isIdle() ? undefined : { deliverAs: "followUp" },
					);
					safeNotify(ctx, `Resumed interview submitted and sent to agent: ${saved.request.title}`, "info");
					return;
				}
				if (outcome.action === "cancel") {
					safeNotify(
						ctx,
						`Interview cancelled again. Run /interview resume to reopen${lastCancelled?.hasContent ? " with saved draft" : ""}.`,
						"warning",
					);
					return;
				}
				safeNotify(ctx, formatted, "info");
				return;
			}

			if (sub === "demo") {
				const demoReq = buildDemoInterviewRequest();
				const matchingSaved = draftsByFingerprint.get(requestFingerprint(demoReq));
				const sessionSignal = sessionAbortController.signal;
				const outcome = await runTrackedInterview(demoReq, ctx, {
					cwd,
					projectTrusted: isTrustedProject(ctx),
					signal: sessionSignal,
					initialDraft: matchingSaved?.snapshot,
					onDraftSaved: (req, snap, hasContent) => saveCancelledDraft(req, snap, hasContent, "demo"),
					onDraftCleared: (req) => clearSavedDraft(req),
				});
				if (isSessionDisposedOutcome(outcome, sessionSignal)) {
					return;
				}
				if (outcome.action === "cancel") {
					safeNotify(
						ctx,
						`${formatInterviewResultForModel(demoReq, outcome)} Run /interview resume to recover.`,
						"warning",
					);
					return;
				}
				safeNotify(
					ctx,
					formatInterviewResultForModel(demoReq, outcome),
					outcome.action === "accept" ? "info" : "warning",
				);
				return;
			}

			const sessionSignal = sessionAbortController.signal;
			const projectTrusted = isTrustedProject(ctx);
			const loadedSettings = loadHostExtensionSettings({
				section: "interview",
				cwd,
				projectTrusted,
				standaloneFile: "pi-interview.json",
			});
			configSources = loadedSettings.sources;
			const caps = await probeInterviewCapabilities({
				mode: ctx.mode,
				hasUI: ctx.hasUI,
				config,
				cwd,
				projectTrusted,
			});
			if (sessionSignal.aborted) {
				return;
			}
			const totalMiB = Math.round(MAX_TOTAL_ATTACHMENT_BYTES / (1024 * 1024));
			const perFileMiB = Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024));
			const sourcesSummary =
				configSources.length > 0 ? `${configSources.length} (${configSources.join(", ")})` : "0 (defaults)";
			const activeNote = activeTransport ? ` active=${activeTransport}` : "";
			const webListeningNote = activeWebPort !== undefined ? ` listening=127.0.0.1:${activeWebPort}` : "";
			const summary = [
				`pi-interview status | pi=${getPiRuntimeVersion()} node=${process.version}`,
				`config: enabled=${config.enabled} trusted=${projectTrusted} configSources=${sourcesSummary}`,
				`transport: mode=${caps.mode} transport=${caps.recommendedTransport}${activeNote} glimpse=${config.glimpse} float=${config.glimpseFloating} noDock=${config.glimpseNoDock} avail=${caps.glimpseAvailable} (${caps.glimpseReason}) web=${config.web} port=${config.webPort}${webListeningNote}`,
				`limits: attachmentBudget=${totalMiB}MiB (${perFileMiB}MiB/file, ${MAX_ATTACHMENTS_PER_QUESTION}/q) queue=${queue.activeCount()}/${queue.pendingCount()} resumable=${lastCancelled ? `"${lastCancelled.request.title}"` : "none"} lastError=${lastError ?? "none"}`,
			].join("\n");
			safeNotify(ctx, summary, "info");
		},
	});
}
