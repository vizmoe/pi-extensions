import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	type GlimpseModuleLoader,
	type InterviewCapabilities,
	type InterviewConfig,
	probeInterviewCapabilities,
} from "./config.ts";
import type { GlimpseGuestMessage } from "./glimpse-html.ts";
import { GlimpseSurface } from "./glimpse-surface.ts";
import { resolveRequestMedia } from "./media.ts";
import { runNoninteractiveInterviewFallback, runRpcInterviewFallback } from "./rpc-fallback.ts";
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
import { InterviewTuiComponent } from "./tui-surface.ts";
import { LoopbackWebSurface, type WebSurfaceStartInfo } from "./web-surface.ts";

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

	activeCount(): number {
		return this.active ? 1 : 0;
	}

	pendingCount(): number {
		return this.waiters.length;
	}
}

export interface RunInterviewOptions {
	config: InterviewConfig;
	cwd?: string;
	projectTrusted?: boolean;
	signal?: AbortSignal;
	queue?: InterviewQueue;
	initialDraft?: SerializableDraftSnapshot;
	onDraftSaved?: (request: InterviewRequest, snapshot: SerializableDraftSnapshot, hasContent: boolean) => void;
	onDraftCleared?: (request: InterviewRequest) => void;
	onWebStarted?: (info: WebSurfaceStartInfo) => void;
	onError?: (errorMessage: string) => void;
	getOccludedRightCols?: () => number;
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	glimpseLoader?: GlimpseModuleLoader;
	pathExists?: (path: string) => boolean;
	emitBell?: (write: (seq: string) => void) => void;
	onCapabilitiesResolved?: (caps: InterviewCapabilities) => void;
}

function attachOriginClientId(msg: InterviewMsg, clientId: string | undefined): InterviewMsg {
	if (!clientId) return msg;
	switch (msg.type) {
		case "select_single":
		case "toggle_multi":
		case "set_confirm":
		case "set_text":
		case "set_custom_text":
		case "set_question_note":
		case "add_attachment":
		case "remove_attachment":
		case "apply_external_draft":
			return msg.clientId !== undefined ? msg : { ...msg, clientId };
		default:
			return msg;
	}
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
 * - Resolves offline media (local images -> base64 data URIs, Mermaid -> ASCII lines)
 * - Performs runtime Capability Negotiation (`tui+glimpse` / `tui+web` -> `tui` -> `rpc` -> `noninteractive`)
 * - Owns TUI, optional Glimpse native WebView, and optional loopback HTTP/SSE browser surfaces inside
 *   one parent cancellation scope: whichever settles first (or external `AbortSignal`) tears down all siblings.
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
			projectTrusted: options.projectTrusted === true,
			env: options.env,
			platform: options.platform,
			glimpseLoader: options.glimpseLoader,
			pathExists: options.pathExists,
		});
		options.onCapabilitiesResolved?.(caps);

		if (options.signal?.aborted) {
			return {
				action: "cancel",
				surface: caps.rpcDialogSupported ? "rpc" : "tui",
				reason: "Aborted",
				elapsedMs: elapsedNow(),
			};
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

		const enrichedRequest = await resolveRequestMedia(request, options.cwd ?? process.cwd());
		return await runTuiWithOptionalSurfaces(enrichedRequest, ctx, caps, options, startedAtMonoMs);
	} finally {
		queue?.release();
	}
}

async function runTuiWithOptionalSurfaces(
	request: InterviewRequest,
	ctx: Pick<ExtensionContext, "ui">,
	caps: InterviewCapabilities,
	options: RunInterviewOptions,
	startedAtMonoMs: number,
): Promise<InterviewOutcome> {
	let model = createInitialModel(request, {
		preselectRecommended: options.config.preselectRecommended,
		glimpseAvailable: caps.glimpseAvailable,
		webAvailable: caps.webAvailable,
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
	let activeWeb: LoopbackWebSurface | undefined;
	let doneFn: ((result: InterviewOutcome) => void) | undefined;
	let settled = false;
	let disposedWon = false;
	let resolveDisposed!: (outcome: InterviewOutcome) => void;
	const disposedPromise = new Promise<InterviewOutcome>((resolve) => {
		resolveDisposed = resolve;
	});

	const teardownChildren = (settledAction?: string): void => {
		const g = activeGlimpse;
		activeGlimpse = undefined;
		g?.dispose();

		const w = activeWeb;
		activeWeb = undefined;
		if (w) {
			if (settledAction) w.notifySettled(settledAction);
			w.dispose();
		}
	};

	const settle = (outcome: InterviewOutcome): void => {
		if (settled) return;
		settled = true;
		if (outcome.action === "accept") {
			options.onDraftCleared?.(request);
		} else if (outcome.action === "cancel") {
			options.onDraftSaved?.(request, serializeDraftSnapshot(model), hasAnyDraftContent(model));
		}
		teardownChildren(outcome.action);
		const done = doneFn;
		doneFn = undefined;
		if (done) {
			done(outcome);
		} else {
			disposedWon = true;
			resolveDisposed(outcome);
		}
	};

	const dispatch = (
		msg: InterviewMsg,
		source: "tui" | "glimpse" | "web" | "host" = "tui",
		originClientId?: string,
	): void => {
		if (settled) return;
		const effectiveClientId =
			source === "web" ? originClientId : source === "tui" || source === "glimpse" ? source : undefined;
		const next = reduceInterview(model, attachOriginClientId(msg, effectiveClientId));
		model = next;
		activeTui?.setModel(model);

		if (model.settled) {
			settle(buildOutcomeFromModel(model, startedAtMonoMs));
			return;
		}

		const hasErrors = Object.keys(model.validationErrors).length > 0;
		if (activeGlimpse?.isOpen()) {
			if (source === "glimpse" && !hasErrors) {
				activeGlimpse.markExternalRevision(model.revision);
			} else {
				activeGlimpse.pushModel(model, hasErrors);
			}
		}
		if (activeWeb?.isListening()) {
			if (source === "web" && !hasErrors) {
				activeWeb.pushModel(model, false, originClientId);
			} else {
				activeWeb.pushModel(model, hasErrors);
			}
		}
	};

	const appearance: "dark" | "light" = ctx.ui.theme?.appearance === "light" ? "light" : "dark";

	const handleExternalGuestMessage = (
		gMsg: GlimpseGuestMessage,
		surfaceKind: "glimpse" | "web",
		originClientId?: string,
	): void => {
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
					surfaceKind,
					originClientId,
				);
				break;
			case "submit":
				dispatch(
					{
						type: "apply_external_draft",
						drafts: gMsg.drafts,
						globalNote: gMsg.globalNote,
					},
					surfaceKind,
					originClientId,
				);
				dispatch({ type: "submit", surface: surfaceKind }, surfaceKind, originClientId);
				break;
			case "decline":
				dispatch({ type: "decline", surface: surfaceKind, reason: gMsg.reason }, surfaceKind, originClientId);
				break;
			case "cancel":
				dispatch(
					{
						type: "cancel",
						surface: surfaceKind,
						reason: gMsg.reason ?? (surfaceKind === "web" ? "Cancelled in Web UI" : "Cancelled in Glimpse"),
					},
					surfaceKind,
					originClientId,
				);
				break;
			case "close_window":
				if (surfaceKind === "glimpse" && activeGlimpse) {
					const g = activeGlimpse;
					activeGlimpse = undefined;
					g.dispose();
					dispatch({ type: "glimpse_status", state: "closed" }, "host");
				}
				break;
		}
	};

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
				onGuestMessage: (gMsg) => handleExternalGuestMessage(gMsg, "glimpse"),
				onWindowClosed: () => {
					if (activeGlimpse === surface) activeGlimpse = undefined;
					if (!settled) {
						dispatch({ type: "glimpse_status", state: "closed" }, "host");
					}
				},
				onError: (errMsg) => {
					if (activeGlimpse === surface) activeGlimpse = undefined;
					surface.dispose();
					options.onError?.(`glimpse: ${errMsg}`);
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

	const openWeb = (): void => {
		if (settled) return;
		if (!caps.webAvailable) {
			dispatch({ type: "set_status_note", note: "Web UI disabled by config (web=off)." }, "host");
			return;
		}
		if (activeWeb?.isListening()) {
			const info = activeWeb.getInfo();
			if (info) {
				dispatch({ type: "web_status", state: "listening", url: info.url, sshHint: info.sshHint }, "host");
			}
			return;
		}

		const web = new LoopbackWebSurface({
			appearance,
			preferredPort: options.config.webPort,
			isRemote: caps.isRemote,
			env: options.env,
			callbacks: {
				onGuestMessage: (gMsg, clientId) => handleExternalGuestMessage(gMsg, "web", clientId),
				onAttachmentAdd: (questionId, attachment, clientId) =>
					dispatch({ type: "add_attachment", questionId, attachment, clientId }, "web", clientId),
				onAttachmentRemove: (questionId, attachmentId, clientId) =>
					dispatch({ type: "remove_attachment", questionId, attachmentId, clientId }, "web", clientId),
				onError: (errMsg) => {
					options.onError?.(`web: ${errMsg}`);
					if (!settled) {
						dispatch({ type: "web_status", state: "error", error: errMsg }, "host");
					}
				},
			},
		});
		activeWeb = web;

		void web
			.start(model)
			.then((info) => {
				if (settled || activeWeb !== web) {
					web.dispose();
					return;
				}
				options.onWebStarted?.(info);
				dispatch({ type: "web_status", state: "listening", url: info.url, sshHint: info.sshHint }, "host");
			})
			.catch((err) => {
				if (activeWeb === web) activeWeb = undefined;
				web.dispose();
				const errMsg = err instanceof Error ? err.message : String(err);
				options.onError?.(`web: ${errMsg}`);
				if (!settled) {
					dispatch(
						{
							type: "web_status",
							state: "error",
							error: errMsg,
						},
						"host",
					);
				}
			});
	};

	const onExternalAbort = (): void => {
		if (settled) return;
		dispatch({ type: "cancel", surface: "tui", reason: "Aborted" }, "host");
	};
	options.signal?.addEventListener("abort", onExternalAbort, { once: true });

	try {
		const customPromise = ctx.ui.custom<InterviewOutcome>(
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
						onOpenWeb: () => openWeb(),
					},
					getOccludedRightCols: options.getOccludedRightCols,
				});
				activeTui = comp;

				const shouldAutoOpenGlimpse =
					caps.glimpseAvailable && (options.config.glimpse === "auto" || request.surface === "glimpse");
				const shouldAutoOpenWeb = caps.webAvailable && (caps.shouldAutoStartWeb || request.surface === "web");

				if (shouldAutoOpenGlimpse || shouldAutoOpenWeb) {
					queueMicrotask(() => {
						if (settled) return;
						if (shouldAutoOpenGlimpse) openGlimpse();
						if (shouldAutoOpenWeb) openWeb();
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
						if (!settled) {
							settled = true;
							disposedWon = true;
							options.onDraftSaved?.(request, serializeDraftSnapshot(model), hasAnyDraftContent(model));
							doneFn = undefined;
							teardownChildren("cancel");
							resolveDisposed({
								action: "cancel",
								surface: "tui",
								reason: "Interview UI disposed",
								elapsedMs: Math.max(0, Math.round(performance.now() - startedAtMonoMs)),
							});
							return;
						}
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

		const safeCustomPromise = Promise.resolve(customPromise).catch((err) => {
			if (disposedWon) return undefined;
			throw err;
		});
		const result = await Promise.race([safeCustomPromise, disposedPromise]);

		if (result) {
			return result;
		}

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
