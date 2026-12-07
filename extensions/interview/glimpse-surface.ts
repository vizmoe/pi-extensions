import type { GlimpseModuleLike, GlimpseWindowLike, InterviewConfig } from "./config.ts";
import {
	buildGlimpseHostPayload,
	buildGlimpseHtml,
	type GlimpseGuestMessage,
	parseGlimpseGuestMessage,
	safeJsonForScript,
} from "./glimpse-html.ts";
import type { InterviewModel } from "./state.ts";

export interface GlimpseSurfaceCallbacks {
	onGuestMessage: (msg: GlimpseGuestMessage) => void;
	onWindowClosed: () => void;
	onError: (errorMessage: string) => void;
}

/**
 * Progressive-enhancement native WebView projection backed by optional `glimpseui`.
 * Lifecycle is strictly scoped to a parent Structured Concurrency controller.
 */
export class GlimpseSurface {
	private readonly glimpseModule: GlimpseModuleLike;
	private readonly config: InterviewConfig;
	private readonly callbacks: GlimpseSurfaceCallbacks;
	private readonly appearance: "dark" | "light";
	private win: GlimpseWindowLike | undefined;
	private disposed = false;
	private guestReady = false;
	private pendingModel: InterviewModel | undefined;
	private lastPushedRevision = -1;

	private readonly onMessageRef: (raw: unknown) => void;
	private readonly onClosedRef: () => void;
	private readonly onErrorRef: (err: unknown) => void;
	private readonly onReadyRef: () => void;

	constructor(
		glimpseModule: GlimpseModuleLike,
		config: InterviewConfig,
		callbacks: GlimpseSurfaceCallbacks,
		appearance: "dark" | "light" = "dark",
	) {
		this.glimpseModule = glimpseModule;
		this.config = config;
		this.callbacks = callbacks;
		this.appearance = appearance;
		const handleReady = () => {
			if (this.disposed) return;
			const firstReady = !this.guestReady;
			this.guestReady = true;
			if (firstReady) {
				// `show` calls `window.makeFirstResponder(webView)` in glimpse.swift so Cmd+W/Cmd+Q/Cmd+Enter work immediately.
				this.win?.show?.();
			}
			if (this.pendingModel) {
				const pending = this.pendingModel;
				this.pendingModel = undefined;
				this.pushModel(pending);
			}
		};

		this.onReadyRef = handleReady;

		this.onMessageRef = (raw: unknown) => {
			if (this.disposed || !this.pendingOrInitialRequest) return;
			const parsed = parseGlimpseGuestMessage(raw, this.pendingOrInitialRequest);
			if (!parsed) return;
			if (parsed.type === "ready") {
				handleReady();
				return;
			}
			this.callbacks.onGuestMessage(parsed);
		};

		this.onClosedRef = () => {
			if (this.disposed) return;
			this.disposed = true;
			this.win = undefined;
			this.callbacks.onWindowClosed();
		};

		this.onErrorRef = (err: unknown) => {
			if (this.disposed) return;
			const message = err instanceof Error ? err.message : String(err);
			this.callbacks.onError(message);
		};
	}

	private pendingOrInitialRequest: InterviewModel["request"] | undefined;

	open(initialModel: InterviewModel): boolean {
		if (this.disposed) return false;
		if (this.win) {
			this.win.show?.({ title: initialModel.request.title });
			this.pushModel(initialModel);
			return true;
		}

		this.pendingOrInitialRequest = initialModel.request;
		this.lastPushedRevision = initialModel.revision;
		const { html } = buildGlimpseHtml(initialModel, { appearance: this.appearance });

		try {
			const win = this.glimpseModule.open(html, {
				width: this.config.glimpseWidth,
				height: this.config.glimpseHeight,
				title: initialModel.request.title,
				floating: this.config.glimpseFloating,
				noDock: this.config.glimpseNoDock,
				frameless: this.config.glimpseFrameless,
				openLinks: false,
				autoClose: false,
			});
			this.win = win;
			win.on("ready", this.onReadyRef);
			win.on("message", this.onMessageRef);
			win.on("closed", this.onClosedRef);
			win.on("error", this.onErrorRef);
			return true;
		} catch (err) {
			this.callbacks.onError(err instanceof Error ? err.message : String(err));
			return false;
		}
	}

	isOpen(): boolean {
		return Boolean(this.win) && !this.disposed;
	}

	/** Push host MVU snapshot into Glimpse when edits originated outside Glimpse (or on validation errors). */
	pushModel(model: InterviewModel, force = false): void {
		if (this.disposed || !this.win) return;
		if (!force && model.revision === this.lastPushedRevision) return;

		if (!this.guestReady) {
			this.pendingModel = model;
			return;
		}

		this.lastPushedRevision = model.revision;
		const payloadJson = safeJsonForScript(buildGlimpseHostPayload(model));
		try {
			this.win.send(`window.__piInterviewApplyState && window.__piInterviewApplyState(${payloadJson})`);
		} catch {
			// Window may have closed mid-send; closed event will settle state
		}
	}

	markExternalRevision(revision: number): void {
		this.lastPushedRevision = revision;
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		const win = this.win;
		this.win = undefined;
		this.pendingModel = undefined;
		if (!win) return;

		const detach = (event: "ready" | "message" | "closed" | "error", fn: (...args: unknown[]) => void) => {
			if (typeof win.off === "function") win.off(event, fn);
			else if (typeof win.removeListener === "function") win.removeListener(event, fn);
		};
		detach("ready", this.onReadyRef);
		detach("message", this.onMessageRef);
		detach("closed", this.onClosedRef);
		detach("error", this.onErrorRef);

		try {
			win.close();
		} catch {
			// Ignore close errors during teardown
		}
	}
}
