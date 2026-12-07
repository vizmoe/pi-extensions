import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	type GlimpseModuleLoader,
	type InterviewCapabilities,
	type InterviewConfig,
	probeInterviewCapabilities,
} from "./config.ts";
import { GlimpseSurface } from "./glimpse-surface.ts";
import type { InterviewOutcome, InterviewRequest } from "./schema.ts";
import {
	createInitialModel,
	extractAcceptedAnswers,
	hasAnyDraftContent,
	hydrateDraftSnapshot,
	type InterviewModel,
	type InterviewMsg,
	reduceInterview,
	type SerializableDraftSnapshot,
	serializeDraftSnapshot,
} from "./state.ts";
import { runNoninteractiveInterviewFallback, runRpcInterviewFallback } from "./rpc-fallback.ts";
import { InterviewTuiComponent } from "./tui-surface.ts";

/**
 * In-process FIFO serialization queue backing `executionMode: "sequential"`.
 * Guarantees only one interactive interview holds terminal focus or Glimpse at a time,
 * while allowing queued callers to cancel cleanly via `AbortSignal`.
 */
export class InterviewQueue {
	private active = false;
	private readonly waiters: Array<{
		resolve: (acquired: boolean) => void;
		signal?: AbortSignal;
		onAbort?: () => void;
	}> = [];

	acquire(signal?: AbortSignal): Promise<boolean> {
		if (signal?.aborted) return Promise.resolve(false);
		if (!this.active) {
			this.active = true;
			return Promise.resolve(true);
		}
		return new Promise<boolean>((resolve) => {
			const entry: {
				resolve: (acquired: boolean) => void;
				signal?: AbortSignal;
				onAbort?: () => void;
			} = { resolve, signal };

			if (signal) {
				const onAbort = () => {
					const idx = this.waiters.indexOf(entry);
					if (idx >= 0) this.waiters.splice(idx, 1);
					resolve(false);
				};
				entry.onAbort = onAbort;
				signal.addEventListener("abort", onAbort, { once: true });
			}
			this.waiters.push(entry);
		});
	}

	release(): void {
		while (this.waiters.length > 0) {
			const next = this.waiters.shift()!;
			if (next.signal && next.onAbort) {
				next.signal.removeEventListener("abort", next.onAbort);
			}
			if (next.signal?.aborted) {
				next.resolve(false);
				continue;
			}
			next.resolve(true);
			return;
		}
		this.active = false;
	}

	pendingCount(): number {
		return this.waiters.length;
	}
}

export interface RunInterviewOptions {
	config: InterviewConfig;
	cwd?: string;
	signal?: AbortSignal;
	queue?: InterviewQueue;
	initialDraft?: SerializableDraftSnapshot;
	onDraftSaved?: (request: InterviewRequest, snapshot: SerializableDraftSnapshot, hasContent: boolean) => void;
	onDraftCleared?: (request: InterviewRequest) => void;
	getOccludedRightCols?: () => number;
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	glimpseLoader?: GlimpseModuleLoader;
	pathExists?: (path: string) => boolean;
	emitBell?: (write: (seq: string) => void) => void;
	onCapabilitiesResolved?: (caps: InterviewCapabilities) => void;
}

function buildOutcomeFromModel(model: InterviewModel, startedAtMonoMs: number): InterviewOutcome {
	const elapsedMs = Math.max(0, Math.round(performance.now() - startedAtMonoMs));
	const settled = model.settled;
	if (!settled) {
		return { action: "cancel", surface: "tui", reason: "Interview closed without settlement", elapsedMs };
	}
	if (settled.action === "accept") {
		const globalNote = model.request.allowGlobalNote && model.globalNote.trim() ? model.globalNote.trim() : undefined;
		return {
			action: "accept",
			surface: settled.surface,
			answers: extractAcceptedAnswers(model),
			...(globalNote ? { globalNote } : {}),
			elapsedMs,
		};
	}
	if (settled.action === "decline") {
		return {
			action: "decline",
			surface: settled.surface,
			...(settled.reason ? { reason: settled.reason } : {}),
			elapsedMs,
		};
	}
	return {
		action: "cancel",
		surface: settled.surface,
		...(settled.reason ? { reason: settled.reason } : {}),
		elapsedMs,
	};
}

/**
 * Structured-Concurrency coordinator for a single `pi-interview` elicitation call.
 *
 * - Enforces FIFO prompt serialization via `InterviewQueue`
 * - Performs runtime Capability Negotiation (`tui+glimpse` -> `tui` -> `rpc` -> `noninteractive`)
 * - Owns both TUI and optional Glimpse surfaces inside one parent cancellation scope:
 *   whichever surface settles first (or external `AbortSignal`) atomically tears down the sibling surface.
 */
export async function runInterview(
	request: InterviewRequest,
	ctx: Pick<ExtensionContext, "mode" | "hasUI" | "ui">,
	options: RunInterviewOptions,
): Promise<InterviewOutcome> {
	const startedAtMonoMs = performance.now();
	const elapsedNow = () => Math.max(0, Math.round(performance.now() - startedAtMonoMs));

	if (options.signal?.aborted) {
		return { action: "cancel", surface: ctx.mode === "rpc" ? "rpc" : "tui", reason: "Aborted", elapsedMs: 0 };
	}

	const queue = options.queue;
	if (queue) {
		const acquired = await queue.acquire(options.signal);
		if (!acquired) {
			return {
				action: "cancel",
				surface: ctx.mode === "rpc" ? "rpc" : "tui",
				reason: "Aborted while queued",
				elapsedMs: elapsedNow(),
			};
		}
	}

	try {
		const caps = await probeInterviewCapabilities({
			mode: ctx.mode,
			hasUI: ctx.hasUI,
			config: options.config,
			cwd: options.cwd,
			env: options.env,
			platform: options.platform,
			glimpseLoader: options.glimpseLoader,
			pathExists: options.pathExists,
		});
		options.onCapabilitiesResolved?.(caps);

		if (options.signal?.aborted) {
			return { action: "cancel", surface: caps.rpcDialogSupported ? "rpc" : "tui", reason: "Aborted", elapsedMs: elapsedNow() };
		}

		if (!caps.hasUI) {
			return runNoninteractiveInterviewFallback(request, options.config, startedAtMonoMs);
		}

		if (caps.rpcDialogSupported) {
			return await runRpcInterviewFallback(request, ctx.ui, options.signal, startedAtMonoMs);
		}

		if (!caps.tuiSupported) {
			return runNoninteractiveInterviewFallback(request, options.config, startedAtMonoMs);
		}

		return await runTuiWithOptionalGlimpse(request, ctx, caps, options, startedAtMonoMs);
	} finally {
		queue?.release();
	}
}

async function runTuiWithOptionalGlimpse(
	request: InterviewRequest,
	ctx: Pick<ExtensionContext, "ui">,
	caps: InterviewCapabilities,
	options: RunInterviewOptions,
	startedAtMonoMs: number,
): Promise<InterviewOutcome> {
	let model = createInitialModel(request, {
		preselectRecommended: options.config.preselectRecommended,
		glimpseAvailable: caps.glimpseAvailable,
	});
	if (options.initialDraft) {
		model = hydrateDraftSnapshot(model, options.initialDraft);
		if (hasAnyDraftContent(model)) {
			model = reduceInterview(model, {
				type: "set_status_note",
				note: "Restored previous draft from cancelled interview.",
			});
		}
	}

	let activeTui: InterviewTuiComponent | undefined;
	let activeGlimpse: GlimpseSurface | undefined;
	let doneFn: ((result: InterviewOutcome) => void) | undefined;
	let settled = false;

	const teardownChildren = (): void => {
		const g = activeGlimpse;
		activeGlimpse = undefined;
		g?.dispose();
	};

	const settle = (outcome: InterviewOutcome): void => {
		if (settled) return;
		settled = true;
		if (outcome.action === "accept") {
			options.onDraftCleared?.(request);
		} else if (outcome.action === "cancel") {
			options.onDraftSaved?.(request, serializeDraftSnapshot(model), hasAnyDraftContent(model));
		}
		teardownChildren();
		const done = doneFn;
		doneFn = undefined;
		done?.(outcome);
	};

	const dispatch = (msg: InterviewMsg, source: "tui" | "glimpse" | "host" = "tui"): void => {
		if (settled) return;
		const next = reduceInterview(model, msg);
		model = next;
		activeTui?.setModel(model);

		if (model.settled) {
			settle(buildOutcomeFromModel(model, startedAtMonoMs));
			return;
		}

		if (activeGlimpse?.isOpen()) {
			const hasErrors = Object.keys(model.validationErrors).length > 0;
			if (source === "glimpse" && !hasErrors) {
				activeGlimpse.markExternalRevision(model.revision);
			} else {
				activeGlimpse.pushModel(model, hasErrors);
			}
		}
	};

	const appearance: "dark" | "light" =
		ctx.ui.theme?.appearance === "light" ? "light" : "dark";

	const openGlimpse = (): void => {
		if (settled) return;
		if (!caps.glimpseAvailable || !caps.glimpseModule) {
			dispatch({ type: "set_status_note", note: caps.glimpseReason }, "host");
			return;
		}
		if (activeGlimpse?.isOpen()) {
			activeGlimpse.open(model);
			return;
		}

		const surface = new GlimpseSurface(
			caps.glimpseModule,
			options.config,
			{
				onGuestMessage: (gMsg) => {
					if (settled) return;
					switch (gMsg.type) {
						case "sync":
							dispatch(
								{
									type: "apply_external_draft",
									drafts: gMsg.drafts,
									globalNote: gMsg.globalNote,
									activeTab: gMsg.activeTab,
								},
								"glimpse",
							);
							break;
						case "submit":
							dispatch(
								{
									type: "apply_external_draft",
									drafts: gMsg.drafts,
									globalNote: gMsg.globalNote,
								},
								"glimpse",
							);
							dispatch({ type: "submit", surface: "glimpse" }, "glimpse");
							break;
						case "decline":
							dispatch({ type: "decline", surface: "glimpse", reason: gMsg.reason }, "glimpse");
							break;
						case "cancel":
							dispatch({ type: "cancel", surface: "glimpse", reason: gMsg.reason ?? "Cancelled in Glimpse" }, "glimpse");
							break;
						case "close_window":
							// Explicit handoff back to TUI — closes Glimpse ONLY, preserving all drafts!
							if (activeGlimpse === surface) activeGlimpse = undefined;
							surface.dispose();
							dispatch({ type: "glimpse_status", state: "closed" }, "host");
							break;
					}
				},
				onWindowClosed: () => {
					if (activeGlimpse === surface) activeGlimpse = undefined;
					if (!settled) {
						dispatch({ type: "glimpse_status", state: "closed" }, "host");
					}
				},
				onError: (errMsg) => {
					if (activeGlimpse === surface) activeGlimpse = undefined;
					surface.dispose();
					if (!settled) {
						dispatch({ type: "glimpse_status", state: "error", error: errMsg }, "host");
					}
				},
			},
			appearance,
		);

		const opened = surface.open(model);
		if (opened) {
			activeGlimpse = surface;
			dispatch({ type: "glimpse_status", state: "open" }, "host");
		}
	};

	const onExternalAbort = (): void => {
		if (settled) return;
		dispatch({ type: "cancel", surface: "tui", reason: "Aborted" }, "host");
	};
	options.signal?.addEventListener("abort", onExternalAbort, { once: true });

	try {
		const result = await ctx.ui.custom<InterviewOutcome>(
			(tui, theme, _keybindings, done) => {
				doneFn = done;

				if (options.config.emitBell) {
					if (options.emitBell) {
						options.emitBell((seq) => tui.terminal.write(seq));
					} else if (process.stdout.isTTY) {
						tui.terminal.write("\x07");
					}
				}

				const comp = new InterviewTuiComponent({
					tui,
					theme,
					initialModel: model,
					callbacks: {
						dispatch: (m) => dispatch(m, "tui"),
						onOpenGlimpse: () => openGlimpse(),
					},
					getOccludedRightCols: options.getOccludedRightCols,
				});
				activeTui = comp;

				const shouldAutoOpenGlimpse =
					caps.glimpseAvailable &&
					(options.config.glimpse === "auto" || request.surface === "glimpse");
				if (shouldAutoOpenGlimpse) {
					queueMicrotask(() => {
						if (!settled) openGlimpse();
					});
				}

				if (options.signal?.aborted) {
					queueMicrotask(() => onExternalAbort());
				}

				return {
					get focused(): boolean {
						return comp.focused;
					},
					set focused(v: boolean) {
						comp.focused = v;
					},
					capturesViewportInput: comp.capturesViewportInput,
					render: (w: number) => comp.render(w),
					handleInput: (d: string) => comp.handleInput(d),
					handleMouse: (ev) => comp.handleMouse(ev),
					invalidate: () => comp.invalidate(),
					dispose: () => {
						teardownChildren();
					},
				};
			},
			{
				blocked: {
					kind: "question",
					message: request.title,
				},
			},
		);

		if (result) {
			return result;
		}

		// Defensive fallback if a host returns undefined from custom()
		return {
			action: "cancel",
			surface: "tui",
			reason: "TUI custom component returned without result",
			elapsedMs: Math.max(0, Math.round(performance.now() - startedAtMonoMs)),
		};
	} finally {
		options.signal?.removeEventListener("abort", onExternalAbort);
		teardownChildren();
		activeTui = undefined;
		doneFn = undefined;
	}
}
