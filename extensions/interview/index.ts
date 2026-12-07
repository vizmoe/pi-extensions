import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { AgentToolResult, ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";
import {
	BTW_VIEWPORT_EVENT,
	BTW_VIEWPORT_REQUEST_EVENT,
	type BtwViewportPayload,
} from "../shared/btw-protocol.ts";
import { ICONS, iconGap, paintTone, renderSep } from "../shared/icons.ts";
import {
	DEFAULT_INTERVIEW_CONFIG,
	type GlimpseMode,
	type InterviewConfig,
	loadInterviewConfig,
	probeInterviewCapabilities,
	resolvePiAgentDir,
	type WebMode,
} from "./config.ts";
import { InterviewQueue, runInterview } from "./controller.ts";
import { buildStandaloneSnapshotHtml } from "./media.ts";
import {
	extractImageContentsFromOutcome,
	formatAnswerSummary,
	formatInterviewResultForModel,
	INTERVIEW_OUTPUT_SCHEMA,
	INTERVIEW_PARAMS_SCHEMA,
	type InterviewOutcome,
	type InterviewRequest,
	type InterviewToolParams,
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

interface LastInterviewRecord {
	request: InterviewRequest;
	outcome: InterviewOutcome;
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
			return renderFn(safeW).map((line) =>
				visibleWidth(line) > safeW ? sliceByColumn(line, 0, safeW, true) : line,
			);
		},
	};
}

export function saveInterviewSnapshotFile(
	request: InterviewRequest,
	outcome: InterviewOutcome,
	options: { targetPath?: string; snapshotDir?: string; cwd?: string } = {},
): string {
	const html = buildStandaloneSnapshotHtml(request, outcome);
	let outPath: string;
	if (options.targetPath?.trim()) {
		const raw = options.targetPath.trim();
		outPath = isAbsolute(raw) ? raw : resolve(options.cwd ?? process.cwd(), raw);
	} else {
		const dir = options.snapshotDir ?? join(resolvePiAgentDir(), "interview-snapshots");
		const slug =
			request.title
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, "-")
				.replace(/^-|-$/g, "") || "interview";
		const stamp = new Date().toISOString().replace(/[:.]/g, "-");
		outPath = join(dir, `${stamp}-${slug}.html`);
	}
	mkdirSync(dirname(outPath), { recursive: true });
	writeFileSync(outPath, html, "utf8");
	return outPath;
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
						content: "@@ -12,2 +12,5 @@\n export async function fetchUser(id: string) {\n+  const hit = cache.get(id);\n+  if (hit) return hit;\n   return await httpGet(`/users/${id}`);\n }",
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

export default function interviewExtension(pi: ExtensionAPI): void {
	let config: InterviewConfig = { ...DEFAULT_INTERVIEW_CONFIG };
	const queue = new InterviewQueue();
	let btwOccludedRightCols = 0;
	let lastCancelled: SavedCancelledInterview | undefined;
	let lastRecord: LastInterviewRecord | undefined;
	const draftsByFingerprint = new Map<string, SavedCancelledInterview>();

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

	pi.events.on(BTW_VIEWPORT_EVENT, (payload) => {
		const vp = payload as Partial<BtwViewportPayload> | undefined;
		if (!vp || vp.version !== 1) return;
		btwOccludedRightCols =
			vp.open && vp.mode === "split" && typeof vp.occludedRightCols === "number" && vp.occludedRightCols > 0
				? Math.floor(vp.occludedRightCols)
				: 0;
	});

	pi.on("session_start", (_event, ctx) => {
		const cwd = ctx.sessionManager.getCwd() || ctx.cwd;
		config = loadInterviewConfig(cwd, ctx.isProjectTrusted());
		pi.events.emit(BTW_VIEWPORT_REQUEST_EVENT, { version: 1 });
	});

	pi.registerTool<typeof INTERVIEW_PARAMS_SCHEMA, InterviewToolDetails>({
		name: "interview",
		label: "Interview",
		description:
			"Ask the user a structured questionnaire (single-select, multi-select, text, confirm, info panels, rich media blocks like diff/table/chart/mermaid/image/markdown/html, custom answers, notes, and image attachments) in a Terminal-first TUI with optional Glimpse floating native WebView and loopback Web UI. Returns a Three-Action outcome: accept (with validated answers + attached ImageContent), decline, or cancel.",
		promptSnippet:
			"interview — Ask the user a batched structured questionnaire (single, multi, text, confirm, info, rich media, custom answers) when requirements are genuinely ambiguous.",
		promptGuidelines: [
			"Use `interview` only for material ambiguity, divergent architectural trade-offs, or irreversible choices — never ask what you can verify by reading project files.",
			"Batch related questions into a single `interview` call (typically 1-4 questions) with concise labels, concrete trade-off descriptions, optional `media` blocks (diff/table/mermaid/chart/image), and a recommended choice when one clearly leads.",
			"Always respect the three-action response: on `accept`, honor selected options, `customText`, notes, `globalNote`, and any attached images; on `decline`, do not guess silently; on `cancel`, stop and let the user steer.",
		],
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
			const outcome = await runInterview(request, ctx, {
				config,
				cwd,
				signal,
				queue,
				initialDraft: matchingSaved?.snapshot,
				onDraftSaved: (req, snap, hasContent) => saveCancelledDraft(req, snap, hasContent, "tool"),
				onDraftCleared: (req) => clearSavedDraft(req),
				onSaveSnapshot: (req, preview) =>
					saveInterviewSnapshotFile(req, preview, { snapshotDir: config.snapshotDir, cwd }),
				getOccludedRightCols: () => btwOccludedRightCols,
			});

			lastRecord = { request, outcome };

			if (outcome.action === "cancel" && ctx.hasUI) {
				ctx.ui.notify(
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
						const prefix = `  ${theme.fg("muted", `${q.label}:`)} `;
						const summary = formatAnswerSummary(q, ans);
						lines.push(`${prefix}${theme.fg("text", truncateAscii(summary, Math.max(8, width - visibleWidth(prefix))))}`);
						if (options.expanded && ans?.note) {
							lines.push(`    ${theme.fg("dim", `note: ${truncateAscii(ans.note, Math.max(8, width - 10))}`)}`);
						}
					}
					if (!options.expanded && answerable.length > maxVisible) {
						lines.push(theme.fg("dim", `  +${answerable.length - maxVisible} more answer(s)`));
					}
					if (outcome.globalNote) {
						lines.push(`  ${theme.fg("dim", `global note: ${truncateAscii(outcome.globalNote, Math.max(8, width - 15))}`)}`);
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
			"Inspect status, resume cancelled interview, export HTML snapshot, configure Glimpse/Web, or run demo (/interview [status|resume|snapshot [path]|glimpse <auto|on-demand|off>|float <on|off>|nodock <on|off>|web <on-demand|auto|always|off>|demo])",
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

			if (sub === "snapshot") {
				const rec = lastRecord;
				if (!rec) {
					ctx.ui.notify("No interview recorded in this session yet.", "info");
					return;
				}
				const targetPath = tokens.slice(1).join(" ").trim() || undefined;
				const saved = saveInterviewSnapshotFile(rec.request, rec.outcome, {
					targetPath,
					snapshotDir: config.snapshotDir,
					cwd,
				});
				ctx.ui.notify(`Saved offline HTML snapshot -> ${saved}`, "info");
				return;
			}

			if (sub === "resume") {
				const saved = lastCancelled;
				if (!saved) {
					ctx.ui.notify("No cancelled interview to resume in this session.", "info");
					return;
				}
				const outcome = await runInterview(saved.request, ctx, {
					config,
					cwd,
					queue,
					initialDraft: saved.snapshot,
					onDraftSaved: (req, snap, hasContent) => saveCancelledDraft(req, snap, hasContent, saved.origin),
					onDraftCleared: (req) => clearSavedDraft(req),
					onSaveSnapshot: (req, preview) =>
						saveInterviewSnapshotFile(req, preview, { snapshotDir: config.snapshotDir, cwd }),
					getOccludedRightCols: () => btwOccludedRightCols,
				});
				lastRecord = { request: saved.request, outcome };
				const formatted = formatInterviewResultForModel(saved.request, outcome);
				if (outcome.action === "accept" && saved.origin === "tool") {
					const images = extractImageContentsFromOutcome(outcome);
					pi.sendUserMessage(
						images.length > 0 ? [{ type: "text", text: formatted }, ...images] : formatted,
						ctx.isIdle() ? undefined : { deliverAs: "followUp" },
					);
					ctx.ui.notify(`Resumed interview submitted and sent to agent: ${saved.request.title}`, "info");
					return;
				}
				if (outcome.action === "cancel") {
					ctx.ui.notify(
						`Interview cancelled again. Run /interview resume to reopen${lastCancelled?.hasContent ? " with saved draft" : ""}.`,
						"warning",
					);
					return;
				}
				ctx.ui.notify(formatted, "info");
				return;
			}

			if (sub === "demo") {
				const demoReq = buildDemoInterviewRequest();
				const matchingSaved = draftsByFingerprint.get(requestFingerprint(demoReq));
				const outcome = await runInterview(demoReq, ctx, {
					config,
					cwd,
					queue,
					initialDraft: matchingSaved?.snapshot,
					onDraftSaved: (req, snap, hasContent) => saveCancelledDraft(req, snap, hasContent, "demo"),
					onDraftCleared: (req) => clearSavedDraft(req),
					onSaveSnapshot: (req, preview) =>
						saveInterviewSnapshotFile(req, preview, { snapshotDir: config.snapshotDir, cwd }),
					getOccludedRightCols: () => btwOccludedRightCols,
				});
				lastRecord = { request: demoReq, outcome };
				if (outcome.action === "cancel") {
					ctx.ui.notify(
						`${formatInterviewResultForModel(demoReq, outcome)} Run /interview resume to recover.`,
						"warning",
					);
					return;
				}
				ctx.ui.notify(formatInterviewResultForModel(demoReq, outcome), outcome.action === "accept" ? "info" : "warning");
				return;
			}

			const caps = await probeInterviewCapabilities({
				mode: ctx.mode,
				hasUI: ctx.hasUI,
				config,
				cwd,
			});
			const summary = [
				`pi-interview (${config.enabled ? "enabled" : "disabled"})`,
				`mode=${caps.mode} transport=${caps.recommendedTransport}`,
				`glimpse=${config.glimpse} float=${config.glimpseFloating} noDock=${config.glimpseNoDock} avail=${caps.glimpseAvailable} (${caps.glimpseReason})`,
				`web=${config.web} port=${config.webPort}`,
				`resumable=${lastCancelled ? `"${lastCancelled.request.title}"` : "none"}`,
				`safeAreaRightCols=${btwOccludedRightCols}`,
			].join(" | ");
			ctx.ui.notify(summary, "info");
		},
	});
}
