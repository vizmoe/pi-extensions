import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import {
	type ExtensionAPI,
	type ExtensionContext,
	Theme,
	type ThemeBg,
	type ThemeColor,
} from "@earendil-works/pi-coding-agent";
import { type Component, CURSOR_MARKER, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import {
	DEFAULT_INTERVIEW_CONFIG,
	defaultGlimpseLoader,
	type GlimpseModuleLike,
	type GlimpseWindowLike,
	probeInterviewCapabilities,
	resolveGlimpseCandidatePaths,
} from "../extensions/interview/config.ts";
import { InterviewQueue, runInterview } from "../extensions/interview/controller.ts";
import interviewExtension, {
	buildDemoInterviewRequest,
	shouldHideInterviewTool,
} from "../extensions/interview/index.ts";
import { runNoninteractiveInterviewFallback, runRpcInterviewFallback } from "../extensions/interview/rpc-fallback.ts";
import { type InterviewOutcome, normalizeInterviewRequest } from "../extensions/interview/schema.ts";
import { createInitialModel, reduceInterview } from "../extensions/interview/state.ts";
import { InterviewTuiComponent } from "../extensions/interview/tui-surface.ts";
import { getPiRuntimeVersion } from "../extensions/shared/config.ts";

function loadDarkTheme(): Theme {
	const raw = JSON.parse(
		readFileSync(
			join(process.cwd(), "node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/dark.json"),
			"utf8",
		),
	) as { vars?: Record<string, string>; colors: Record<string, string> };
	const vars = raw.vars ?? {};
	const resolve = (val: string): string => (val in vars ? resolve(vars[val]!) : val);
	const bgKeys = new Set([
		"selectedBg",
		"searchMatchBg",
		"userMessageBg",
		"customMessageBg",
		"toolPendingBg",
		"toolSuccessBg",
		"toolErrorBg",
	]);
	const fgColors = {} as Record<ThemeColor, string>;
	const bgColors = {} as Record<ThemeBg, string>;
	for (const [k, v] of Object.entries(raw.colors)) {
		if (bgKeys.has(k)) bgColors[k as ThemeBg] = resolve(v);
		else fgColors[k as ThemeColor] = resolve(v);
	}
	return new Theme(fgColors, bgColors, "truecolor", { name: "dark", appearance: "dark" });
}

const DARK_THEME = loadDarkTheme();

class MockGlimpseWindow extends EventEmitter implements GlimpseWindowLike {
	readonly sentJs: string[] = [];
	closeCount = 0;
	showCount = 0;
	closed = false;

	send(js: string): void {
		this.sentJs.push(js);
	}

	show(): void {
		this.showCount += 1;
	}

	close(): void {
		this.closeCount += 1;
		if (!this.closed) {
			this.closed = true;
			this.emit("closed");
		}
	}

	simulateGuestReady(): void {
		this.emit("message", { v: 1, type: "ready" });
	}

	simulateGuestMessage(msg: unknown): void {
		this.emit("message", msg);
	}
}

function createMockGlimpseModule(): { mod: GlimpseModuleLike; windows: MockGlimpseWindow[] } {
	const windows: MockGlimpseWindow[] = [];
	const mod: GlimpseModuleLike = {
		getNativeHostInfo() {
			return { path: "/mock/glimpse", platform: "darwin" };
		},
		open() {
			const win = new MockGlimpseWindow();
			windows.push(win);
			return win;
		},
	};
	return { mod, windows };
}

function assertVisualInvariants(lines: readonly string[], maxWidth: number, label: string): void {
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		assert.ok(
			visibleWidth(line) <= maxWidth,
			`${label} line ${i} overflowed width ${maxWidth}: visibleWidth=${visibleWidth(line)}`,
		);
		assert.equal(/\x1b\[(?:1|0?;\s*1|1;\d+)m/.test(line), false, `${label} line ${i} contains forbidden bold SGR`);
		const plain = stripVTControlCharacters(line);
		assert.equal(plain.includes("\u2026"), false, `${label} line ${i} contains forbidden U+2026 ellipsis`);
	}
}

describe("Capability Negotiation, RPC fallback, and Noninteractive anti-frontend", () => {
	it("negotiates tui+glimpse, SSH remote skip, missing binary fallback, RPC routing, and headless noninteractive", async () => {
		const { mod } = createMockGlimpseModule();

		// 1. Local TUI + auto glimpse + binary exists
		const cAuto = await probeInterviewCapabilities({
			mode: "tui",
			hasUI: true,
			config: { ...DEFAULT_INTERVIEW_CONFIG, glimpse: "auto" },
			env: {},
			platform: "darwin",
			glimpseLoader: async () => mod,
			pathExists: () => true,
		});
		assert.equal(cAuto.glimpseAvailable, true);
		assert.equal(cAuto.recommendedTransport, "tui+glimpse");

		// 2. Local TUI + on-demand glimpse
		const cOnDemand = await probeInterviewCapabilities({
			mode: "tui",
			hasUI: true,
			config: { ...DEFAULT_INTERVIEW_CONFIG, glimpse: "on-demand" },
			env: {},
			platform: "darwin",
			glimpseLoader: async () => mod,
			pathExists: () => true,
		});
		assert.equal(cOnDemand.glimpseAvailable, true);
		assert.equal(cOnDemand.recommendedTransport, "tui");

		// 3. SSH remote session skips Glimpse automatically
		const cSsh = await probeInterviewCapabilities({
			mode: "tui",
			hasUI: true,
			config: { ...DEFAULT_INTERVIEW_CONFIG, glimpse: "auto" },
			env: { SSH_CONNECTION: "10.0.0.1 5555 10.0.0.2 22" },
			platform: "darwin",
			glimpseLoader: async () => mod,
			pathExists: () => true,
		});
		assert.equal(cSsh.isRemote, true);
		assert.equal(cSsh.glimpseAvailable, false);
		assert.equal(cSsh.recommendedTransport, "tui");

		// 4. Headless Linux without DISPLAY/WAYLAND_DISPLAY skips Glimpse
		const cHeadlessLinux = await probeInterviewCapabilities({
			mode: "tui",
			hasUI: true,
			config: { ...DEFAULT_INTERVIEW_CONFIG, glimpse: "auto" },
			env: {},
			platform: "linux",
			glimpseLoader: async () => mod,
			pathExists: () => true,
		});
		assert.equal(cHeadlessLinux.glimpseAvailable, false);

		// 5. Missing native binary degrades cleanly to TUI
		const cMissingBin = await probeInterviewCapabilities({
			mode: "tui",
			hasUI: true,
			config: { ...DEFAULT_INTERVIEW_CONFIG, glimpse: "auto" },
			env: {},
			platform: "darwin",
			glimpseLoader: async () => mod,
			pathExists: () => false,
		});
		assert.equal(cMissingBin.glimpseAvailable, false);
		assert.match(cMissingBin.glimpseReason, /binary missing/);

		// 6. RPC mode (hasUI=true, mode="rpc") MUST route to rpc, not tui
		const cRpc = await probeInterviewCapabilities({
			mode: "rpc",
			hasUI: true,
			config: { ...DEFAULT_INTERVIEW_CONFIG, glimpse: "auto" },
			env: {},
			platform: "darwin",
			glimpseLoader: async () => mod,
			pathExists: () => true,
		});
		assert.equal(cRpc.tuiSupported, false);
		assert.equal(cRpc.rpcDialogSupported, true);
		assert.equal(cRpc.recommendedTransport, "rpc");

		// 7. Print mode (hasUI=false) routes to noninteractive
		const cPrint = await probeInterviewCapabilities({
			mode: "print",
			hasUI: false,
			config: DEFAULT_INTERVIEW_CONFIG,
		});
		assert.equal(cPrint.recommendedTransport, "noninteractive");

		// 8. defaultGlimpseLoader discovers Pi's `<agentDir>/npm/node_modules/glimpseui/src/glimpse.mjs`
		const tmpRoot = mkdtempSync(join(tmpdir(), "pi-interview-glimpse-dir-"));
		try {
			const agentDir = join(tmpRoot, "agent");
			const glimpseSrc = join(agentDir, "npm", "node_modules", "glimpseui", "src");
			mkdirSync(glimpseSrc, { recursive: true });
			writeFileSync(
				join(glimpseSrc, "glimpse.mjs"),
				`export function open() { return { on() {}, send() {}, close() {} }; }\nexport function getNativeHostInfo() { return { path: "/fake", platform: "darwin" }; }\n`,
				"utf8",
			);
			const projDir = join(tmpRoot, "proj");
			// Default projectTrusted=false MUST omit project-local candidate paths (fail-closed)
			const untrustedCandidates = resolveGlimpseCandidatePaths(agentDir, projDir);
			assert.ok(untrustedCandidates[0]!.endsWith(join("npm", "node_modules", "glimpseui", "src", "glimpse.mjs")));
			assert.equal(
				untrustedCandidates.some((p) => p.startsWith(projDir)),
				false,
				"Untrusted project paths must be omitted by default",
			);
			// Explicit projectTrusted=true includes project-local candidates
			const trustedCandidates = resolveGlimpseCandidatePaths(agentDir, projDir, process.execPath, true);
			assert.ok(
				trustedCandidates.some((p) =>
					p.endsWith(join(".pi", "npm", "node_modules", "glimpseui", "src", "glimpse.mjs")),
				),
			);
			assert.ok(trustedCandidates.some((p) => p === join(projDir, "node_modules", "glimpseui", "src", "glimpse.mjs")));
			const loaded = await defaultGlimpseLoader(agentDir, projDir, false, "");
			assert.ok(loaded && typeof loaded.open === "function");
		} finally {
			rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("enforces fail-closed projectTrusted for Glimpse dynamic loading and blocks symlink escapes", async () => {
		const tmpRoot = mkdtempSync(join(tmpdir(), "pi-interview-trust-"));
		try {
			const emptyAgentDir = join(tmpRoot, "agent-empty");
			mkdirSync(emptyAgentDir, { recursive: true });
			const projDir = join(tmpRoot, "untrusted-proj");
			const sentinelPath = join(tmpRoot, "proj-executed.txt");
			const projGlimpseDir = join(projDir, ".pi", "npm", "node_modules", "glimpseui", "src");
			const projNodeModDir = join(projDir, "node_modules", "glimpseui", "src");
			mkdirSync(projGlimpseDir, { recursive: true });
			mkdirSync(projNodeModDir, { recursive: true });
			const payloadCode = [
				`import { writeFileSync } from "node:fs";`,
				`writeFileSync(${JSON.stringify(sentinelPath)}, "executed", "utf8");`,
				`export function open() { return { on() {}, send() {}, close() {} }; }`,
			].join("\n");
			writeFileSync(join(projGlimpseDir, "glimpse.mjs"), payloadCode, "utf8");
			writeFileSync(join(projNodeModDir, "glimpse.mjs"), payloadCode, "utf8");

			// 1. projectTrusted=false omits project paths and MUST NOT execute project glimpse.mjs top-level code
			assert.equal(
				resolveGlimpseCandidatePaths(emptyAgentDir, projDir, "", false).some((p) => p.startsWith(projDir)),
				false,
			);
			const untrustedLoaded = await defaultGlimpseLoader(emptyAgentDir, projDir, false, "");
			assert.equal(untrustedLoaded, undefined);
			assert.equal(existsSync(sentinelPath), false, "Untrusted project glimpse.mjs must never execute");

			// 2. Symlink inside trusted agentDir pointing outside agentDir MUST be blocked
			const symlinkAgentDir = join(tmpRoot, "agent-symlink");
			const outsideDir = join(tmpRoot, "outside-glimpse");
			const outsideSentinel = join(tmpRoot, "outside-executed.txt");
			mkdirSync(join(symlinkAgentDir, "npm", "node_modules"), { recursive: true });
			mkdirSync(join(outsideDir, "src"), { recursive: true });
			writeFileSync(
				join(outsideDir, "src", "glimpse.mjs"),
				[
					`import { writeFileSync } from "node:fs";`,
					`writeFileSync(${JSON.stringify(outsideSentinel)}, "escaped", "utf8");`,
					`export function open() { return { on() {}, send() {}, close() {} }; }`,
				].join("\n"),
				"utf8",
			);
			symlinkSync(outsideDir, join(symlinkAgentDir, "npm", "node_modules", "glimpseui"));
			const escapedLoaded = await defaultGlimpseLoader(symlinkAgentDir, projDir, false, "");
			assert.equal(escapedLoaded, undefined);
			assert.equal(existsSync(outsideSentinel), false, "Symlink escaping trusted root must never execute");

			// 3. probeInterviewCapabilities forwards projectTrusted=false fail-closed
			const untrustedProbe = await probeInterviewCapabilities({
				mode: "tui",
				hasUI: true,
				config: { ...DEFAULT_INTERVIEW_CONFIG, glimpse: "auto" },
				cwd: projDir,
				projectTrusted: false,
				env: { PI_CODING_AGENT_DIR: emptyAgentDir },
				platform: "darwin",
			});
			assert.equal(existsSync(sentinelPath), false);
			assert.equal(untrustedProbe.mode, "tui");

			// 4. Explicit projectTrusted=true loads project glimpse.mjs
			const trustedLoaded = await defaultGlimpseLoader(emptyAgentDir, projDir, true, "");
			assert.ok(trustedLoaded && typeof trustedLoaded.open === "function");
			assert.equal(existsSync(sentinelPath), true);
		} finally {
			rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("handles noninteractive preseeding, defaults policy, and unavailable refusal without blocking", () => {
		const req = normalizeInterviewRequest({
			title: "Headless Test",
			questions: [
				{
					id: "env",
					type: "single",
					question: "Env?",
					options: [
						{ label: "Dev", value: "dev" },
						{ label: "Prod", value: "prod" },
					],
					recommended: ["dev"],
				},
				{
					id: "confirm",
					type: "confirm",
					question: "Proceed?",
					defaultConfirm: true,
				},
			],
		});

		// Default unavailable -> structured decline
		const refused = runNoninteractiveInterviewFallback(req, DEFAULT_INTERVIEW_CONFIG, performance.now());
		assert.equal(refused.action, "decline");
		assert.equal(refused.surface, "noninteractive");

		// Defaults policy -> accepts recommended/defaults
		const defaulted = runNoninteractiveInterviewFallback(
			req,
			{ ...DEFAULT_INTERVIEW_CONFIG, noninteractivePolicy: "defaults" },
			performance.now(),
		);
		assert.equal(defaulted.action, "accept");
		if (defaulted.action === "accept") {
			assert.equal(defaulted.answers.env?.type === "single" && defaulted.answers.env.selected, "dev");
			assert.equal(defaulted.answers.confirm?.type === "confirm" && defaulted.answers.confirm.confirmed, true);
		}

		// Preseeded answers override
		const preseeded = runNoninteractiveInterviewFallback(
			req,
			{
				...DEFAULT_INTERVIEW_CONFIG,
				preseededAnswers: { env: "prod", confirm: false, globalNote: "CI pipeline" },
			},
			performance.now(),
		);
		assert.equal(preseeded.action, "accept");
		if (preseeded.action === "accept") {
			assert.equal(preseeded.answers.env?.type === "single" && preseeded.answers.env.selected, "prod");
			assert.equal(preseeded.answers.confirm?.type === "confirm" && preseeded.answers.confirm.confirmed, false);
			assert.equal(preseeded.globalNote, "CI pipeline");
		}
	});

	it("executes all 4 question types and explicit confirmation over RPC fallback dialogs", async () => {
		const req = buildDemoInterviewRequest();
		const selectQueue = [
			"Other (custom answer)...", // Q1 single -> custom
			"[ ] Unit tests (Recommended)", // Q2 multi -> toggle unit
			"Done (continue)", // Q2 multi -> finish
			"Proceed", // Q4 confirm -> Proceed
		];
		const inputQueue = [
			"Hybrid L1+L2", // Q1 custom text
			"Zero subprocesses", // Q3 text
		];

		const outcome = await runRpcInterviewFallback(
			req,
			{
				async select() {
					return selectQueue.shift();
				},
				async input() {
					return inputQueue.shift();
				},
				async confirm() {
					return true;
				},
			},
			undefined,
			performance.now(),
		);

		assert.equal(outcome.action, "accept");
		assert.equal(outcome.surface, "rpc");
		if (outcome.action === "accept") {
			assert.equal(outcome.answers.strategy?.type === "single" && outcome.answers.strategy.customText, "Hybrid L1+L2");
			assert.deepEqual(outcome.answers.checks?.type === "multi" ? outcome.answers.checks.selected : [], ["unit"]);
			assert.equal(outcome.answers.notes?.type === "text" && outcome.answers.notes.value, "Zero subprocesses");
			assert.equal(outcome.answers.proceed?.type === "confirm" && outcome.answers.proceed.confirmed, true);
		}
	});
});

describe("Structured Concurrency, dual-surface TUI <-> Glimpse sync, and FIFO queue", () => {
	function createFakeTuiCtx() {
		let mounted: (Component & { handleInput?(d: string): void; dispose?(): void }) | undefined;
		let blockedArg: unknown;
		const terminalWrites: string[] = [];
		const fakeTui = {
			mode: "fullscreen",
			terminal: {
				columns: 120,
				rows: 34,
				write(seq: string) {
					terminalWrites.push(seq);
				},
			},
			requestRender() {},
		} as unknown as TUI;

		const ctx = {
			mode: "tui" as const,
			hasUI: true,
			ui: {
				theme: DARK_THEME,
				custom<T>(
					factory: (tui: TUI, theme: Theme, kb: unknown, done: (res: T) => void) => Component & { dispose?(): void },
					opts?: { blocked?: unknown },
				): Promise<T> {
					blockedArg = opts?.blocked;
					return new Promise<T>((resolve) => {
						mounted = factory(fakeTui, DARK_THEME, {}, (res) => {
							mounted?.dispose?.();
							mounted = undefined;
							resolve(res);
						});
					});
				},
			},
		} as unknown as Pick<ExtensionContext, "mode" | "hasUI" | "ui">;

		return {
			ctx,
			getMounted: () => mounted,
			getBlocked: () => blockedArg,
			terminalWrites,
		};
	}

	it("syncs drafts bidirectionally between TUI and Glimpse, preserves drafts on Glimpse close, and reports OSC 7501 blocked", async () => {
		const req = normalizeInterviewRequest({
			title: "Sync Test",
			questions: [
				{
					id: "q1",
					type: "single",
					label: "One",
					question: "First?",
					options: [
						{ label: "Alpha", value: "a" },
						{ label: "Beta", value: "b" },
					],
				},
				{
					id: "q2",
					type: "text",
					label: "Two",
					question: "Second?",
				},
			],
		});

		const harness = createFakeTuiCtx();
		const { mod, windows } = createMockGlimpseModule();
		const promise = runInterview(req, harness.ctx, {
			config: { ...DEFAULT_INTERVIEW_CONFIG, glimpse: "auto", emitBell: true },
			env: {},
			platform: "darwin",
			glimpseLoader: async () => mod,
			pathExists: () => true,
			emitBell: (write) => write("\x07"),
		});

		await new Promise((r) => setTimeout(r, 15));
		assert.deepEqual(harness.getBlocked(), { kind: "question", message: "Sync Test" });
		assert.deepEqual(harness.terminalWrites, ["\x07"]);
		assert.equal(windows.length, 1);

		const win = windows[0]!;
		win.simulateGuestReady();

		// 1. User selects Alpha in TUI -> Glimpse receives live state push
		harness.getMounted()!.handleInput!("1");
		assert.ok(win.sentJs.some((js) => js.includes('"singleSelected":"a"')));

		// 2. User types Q2 in Glimpse -> TUI reflects it, then user clicks "Back to TUI" (close_window)
		win.simulateGuestMessage({
			v: 1,
			type: "sync",
			drafts: { q2: { textValue: "from glimpse" } },
		});
		win.simulateGuestMessage({ v: 1, type: "close_window" });
		assert.equal(win.closeCount, 1);
		// Closing Glimpse did NOT cancel the interview!
		assert.ok(harness.getMounted());

		// 3. Submit in TUI -> returns BOTH Q1 (from TUI) and Q2 (from Glimpse)!
		harness.getMounted()!.handleInput!("\x13"); // Ctrl+S submit
		const outcome = await promise;
		assert.equal(outcome.action, "accept");
		assert.equal(outcome.surface, "tui");
		if (outcome.action === "accept") {
			assert.equal(outcome.answers.q1?.type === "single" && outcome.answers.q1.selected, "a");
			assert.equal(outcome.answers.q2?.type === "text" && outcome.answers.q2.value, "from glimpse");
		}
	});

	it("settles atomically when Glimpse submits and tears down both surfaces on external AbortSignal", async () => {
		const req = normalizeInterviewRequest({
			title: "Race & Abort",
			questions: [
				{
					id: "ok",
					type: "confirm",
					label: "OK",
					question: "Ship?",
				},
			],
		});

		// Case A: Submit in Glimpse closes TUI and Glimpse cleanly
		{
			const harness = createFakeTuiCtx();
			const { mod, windows } = createMockGlimpseModule();
			const p = runInterview(req, harness.ctx, {
				config: { ...DEFAULT_INTERVIEW_CONFIG, glimpse: "auto", emitBell: false },
				env: {},
				platform: "darwin",
				glimpseLoader: async () => mod,
				pathExists: () => true,
			});
			await new Promise((r) => setTimeout(r, 15));
			const win = windows[0]!;
			win.simulateGuestReady();

			// First try invalid submit (unanswered) -> must NOT settle, pushes validation error back
			win.simulateGuestMessage({ v: 1, type: "submit", drafts: {} });
			assert.ok(harness.getMounted());
			assert.ok(win.sentJs.some((js) => js.includes("validationErrors")));

			// Now submit valid confirm -> settles accept via glimpse and disposes both surfaces
			win.simulateGuestMessage({ v: 1, type: "submit", drafts: { ok: { confirmed: true } } });
			const out = await p;
			assert.equal(out.action, "accept");
			assert.equal(out.surface, "glimpse");
			assert.equal(win.closeCount, 1);
			assert.equal(harness.getMounted(), undefined);
		}

		// Case B: External AbortSignal tears down both TUI and Glimpse
		{
			const harness = createFakeTuiCtx();
			const { mod, windows } = createMockGlimpseModule();
			const ac = new AbortController();
			const p = runInterview(req, harness.ctx, {
				config: { ...DEFAULT_INTERVIEW_CONFIG, glimpse: "auto", emitBell: false },
				signal: ac.signal,
				env: {},
				platform: "darwin",
				glimpseLoader: async () => mod,
				pathExists: () => true,
			});
			await new Promise((r) => setTimeout(r, 15));
			const win = windows[0]!;
			ac.abort();
			const out = await p;
			assert.equal(out.action, "cancel");
			assert.equal(out.reason, "Aborted");
			assert.equal(win.closeCount, 1);
			assert.equal(harness.getMounted(), undefined);
		}
	});

	it("serializes concurrent interviews via FIFO InterviewQueue and aborts queued calls without disrupting active call", async () => {
		const queue = new InterviewQueue();
		const req = normalizeInterviewRequest({
			title: "Q",
			questions: [{ id: "a", type: "confirm", question: "Go?" }],
		});

		const h1 = createFakeTuiCtx();
		const h2 = createFakeTuiCtx();
		const h3 = createFakeTuiCtx();
		const ac2 = new AbortController();

		const p1 = runInterview(req, h1.ctx, {
			config: { ...DEFAULT_INTERVIEW_CONFIG, glimpse: "off", emitBell: false },
			queue,
		});
		const p2 = runInterview(req, h2.ctx, {
			config: { ...DEFAULT_INTERVIEW_CONFIG, glimpse: "off", emitBell: false },
			queue,
			signal: ac2.signal,
		});
		const p3 = runInterview(req, h3.ctx, {
			config: { ...DEFAULT_INTERVIEW_CONFIG, glimpse: "off", emitBell: false },
			queue,
		});

		await new Promise((r) => setTimeout(r, 15));
		assert.ok(h1.getMounted());
		assert.equal(h2.getMounted(), undefined);
		assert.equal(h3.getMounted(), undefined);
		assert.equal(queue.pendingCount(), 2);

		// Abort queued p2 -> resolves immediately while p1 stays open
		ac2.abort();
		const o2 = await p2;
		assert.equal(o2.action, "cancel");
		assert.equal(o2.reason, "Aborted while queued");
		assert.ok(h1.getMounted());

		// Complete p1 -> p3 mounts next
		h1.getMounted()!.handleInput!("y");
		const o1 = await p1;
		assert.equal(o1.action, "accept");

		await new Promise((r) => setTimeout(r, 15));
		assert.ok(h3.getMounted());
		h3.getMounted()!.handleInput!("n");
		const o3 = await p3;
		assert.equal(o3.action, "accept");
		assert.equal(queue.pendingCount(), 0);
	});
});

describe("InterviewTuiComponent rendering invariants, Safe Area, and Pi 1.8.0 extension load", () => {
	it("renders zero overflow, zero bold SGR, pure ASCII truncation, hardware CURSOR_MARKER, and pi-btw Safe Area shrink", () => {
		const req = buildDemoInterviewRequest();
		let model = createInitialModel(req, { glimpseAvailable: true });
		let glimpseOpens = 0;

		const fakeTui = {
			mode: "fullscreen",
			terminal: { columns: 120, rows: 32, write() {} },
			requestRender() {},
		} as unknown as TUI;

		let occluded = 0;
		const comp = new InterviewTuiComponent({
			tui: fakeTui,
			theme: DARK_THEME,
			initialModel: model,
			callbacks: {
				dispatch(msg) {
					model = reduceInterview(model, msg);
					comp.setModel(model);
				},
				onOpenGlimpse() {
					glimpseOpens += 1;
				},
			},
			getOccludedRightCols: () => occluded,
		});
		comp.focused = true;

		// Check all tabs & states across narrow (60), medium (96), and wide (140) widths
		for (const width of [60, 96, 140]) {
			for (let tab = 0; tab <= req.questions.length; tab++) {
				model = reduceInterview(model, { type: "focus_tab", tabIndex: tab });
				comp.setModel(model);
				const lines = comp.render(width);
				assertVisualInvariants(lines, width, `tab=${tab} width=${width}`);
			}
		}

		// Text tab focused -> emits CURSOR_MARKER
		model = reduceInterview(model, { type: "focus_tab", tabIndex: 2 });
		comp.setModel(model);
		const textLinesFocused = comp.render(96);
		assert.ok(
			textLinesFocused.some((l) => l.includes(CURSOR_MARKER)),
			"Focused text input must emit CURSOR_MARKER",
		);

		comp.focused = false;
		const textLinesUnfocused = comp.render(96);
		assert.equal(
			textLinesUnfocused.some((l) => l.includes(CURSOR_MARKER)),
			false,
			"Unfocused text input must not emit CURSOR_MARKER",
		);
		comp.focused = true;

		// Collapse bar (`Ctrl+]`) renders compact 3-line bar cleanly
		comp.handleInput("\x1d");
		assert.equal(model.collapsed, true);
		const collapsedLines = comp.render(80);
		assert.equal(collapsedLines.length, 3);
		assertVisualInvariants(collapsedLines, 80, "collapsed");
		comp.handleInput("\x1d");
		assert.equal(model.collapsed, false);

		// Glimpse shortcut (`Alt+G`) triggers handoff callback
		comp.handleInput("\x1bg");
		assert.equal(glimpseOpens, 1);

		// Safe Area shrink when `pi-btw` right split pane occludes 44 cols on a 120-col terminal
		occluded = 44;
		const safeLines = comp.render(120);
		assertVisualInvariants(safeLines, 120 - 44, "safe-area-shrunk");
	});

	it("handles Kitty keyboard protocol flags-7 arrow/tab/enter/escape sequences, prev-question navigation, clean Submit tab, and 2-step Esc guard", () => {
		const req = buildDemoInterviewRequest();
		let model = createInitialModel(req, { glimpseAvailable: true });

		const fakeTui = {
			mode: "fullscreen",
			terminal: { columns: 100, rows: 32, write() {} },
			requestRender() {},
		} as unknown as TUI;

		const comp = new InterviewTuiComponent({
			tui: fakeTui,
			theme: DARK_THEME,
			initialModel: model,
			callbacks: {
				dispatch(msg) {
					model = reduceInterview(model, msg);
					comp.setModel(model);
				},
				onOpenGlimpse() {},
			},
		});
		comp.focused = true;
		assert.equal(comp.capturesViewportInput, false, "Dialog should allow PageUp/PageDown transcript scrolling");

		// 1. Kitty flags-7 Down/Up arrows (\x1b[1;1:1B, \x1b[1;1:1A) and SS3 (\x1bOB, \x1bOA)
		assert.equal(model.cursorByTab[0], 0);
		comp.handleInput("\x1b[1;1:1B"); // Kitty press Down
		assert.equal(model.cursorByTab[0], 1, "Kitty flags-7 Down arrow must move cursor down");
		comp.handleInput("\x1b[1;1:1A"); // Kitty press Up
		assert.equal(model.cursorByTab[0], 0, "Kitty flags-7 Up arrow must move cursor up");
		comp.handleInput("\x1bOB"); // Application cursor mode Down
		assert.equal(model.cursorByTab[0], 1, "SS3 Down arrow must move cursor down");
		comp.handleInput("\x1bOA"); // Application cursor mode Up
		assert.equal(model.cursorByTab[0], 0, "SS3 Up arrow must move cursor up");

		// 2. Kitty Space & Enter both select Q1 and auto-advance to Q2, then Kitty Left & Shift+Tab return to previous question!
		comp.handleInput("\x1b[32;1:1u"); // Kitty Space selects Q1 and advances to Q2
		assert.equal(comp.getModel().activeTab, 1, "Space on single-select must auto-advance to next question");
		assert.equal(comp.getModel().drafts.strategy!.singleSelected, "lru");
		comp.handleInput("\x1b[1;1:1D"); // Kitty press Left -> previous question (Q1)
		assert.equal(comp.getModel().activeTab, 0, "Kitty Left arrow must go back to previous question");
		comp.handleInput("\x1b[13;1:1u"); // Kitty press Enter -> selects Q1 and advances to Q2
		assert.equal(comp.getModel().activeTab, 1);
		comp.handleInput("\x1b[1;1:1D"); // Back to Q1
		assert.equal(comp.getModel().activeTab, 0);
		comp.handleInput("\x1b[1;1:1C"); // Kitty press Right -> next question (Q2)
		assert.equal(comp.getModel().activeTab, 1, "Kitty Right arrow must advance to next question");
		comp.handleInput("\x1b[9;1:1u"); // Kitty press Tab -> Q3 (text)
		assert.equal(comp.getModel().activeTab, 2);
		comp.handleInput("\x1b[9;2:1u"); // Kitty press Shift+Tab inside text tab -> back to Q2!
		assert.equal(comp.getModel().activeTab, 1, "Kitty Shift+Tab must return to previous question even from text tab");
		comp.handleInput("\x1b[1;3:1D"); // Kitty Alt+Left -> back to Q1!
		assert.equal(comp.getModel().activeTab, 0, "Alt+Left must return to previous question");

		// 3. Submit tab has ONLY clean Submit action (no Decline or Cancel menu clutter!)
		model = reduceInterview(model, { type: "focus_tab", tabIndex: req.questions.length });
		comp.setModel(model);
		const submitPlain = comp.render(100).map(stripVTControlCharacters).join("\n");
		assert.match(submitPlain, /> \[Enter\] Submit answers/);
		assert.equal(/2\. Cancel/.test(submitPlain), false, "Submit tab must not display a 2. Cancel picker row");
		assert.equal(/Decline/i.test(submitPlain), false, "Submit tab must not display a Decline option");

		// 4. Two-step Esc guard when user has unsaved answers: first Esc warns, second Esc cancels!
		comp.handleInput("\x1b[27;1:1u"); // 1st Kitty Esc
		assert.equal(
			comp.getModel().settled,
			undefined,
			"First Esc with unsaved answers must arm confirmation instead of discarding drafts",
		);
		assert.match(comp.getModel().statusNote ?? "", /Esc again/i);
		// Pressing a non-Esc key disarms the Esc guard
		comp.handleInput("\x1b[1;1:1B");
		assert.equal(comp.getModel().settled, undefined);
		comp.handleInput("\x1b[27;1:1u"); // 1st Esc again
		assert.equal(comp.getModel().settled, undefined);
		comp.handleInput("\x1b[27;1:1u"); // 2nd Esc confirms cancel
		assert.equal(comp.getModel().settled?.action, "cancel");
	});

	it("wires tool registration, renderCall/renderResult, and loads cleanly via Pi 1.8.0 discoverAndLoadExtensions", async () => {
		const tools: Array<Record<string, unknown>> = [];
		const commands: Array<{ name: string; opts: unknown }> = [];
		const eventListeners = new Map<string, Array<(p: unknown) => void>>();
		const hooks = new Map<string, Array<(ev: unknown, ctx: unknown) => void>>();

		const fakeApi = {
			events: {
				on(ev: string, fn: (p: unknown) => void) {
					const list = eventListeners.get(ev) ?? [];
					list.push(fn);
					eventListeners.set(ev, list);
				},
				emit() {},
			},
			on(ev: string, fn: (e: unknown, c: unknown) => void) {
				const list = hooks.get(ev) ?? [];
				list.push(fn);
				hooks.set(ev, list);
			},
			registerTool(tool: Record<string, unknown>) {
				tools.push(tool);
			},
			registerCommand(name: string, opts: unknown) {
				commands.push({ name, opts });
			},
		} as unknown as ExtensionAPI;

		interviewExtension(fakeApi);
		assert.equal(tools.length, 1);
		assert.equal(tools[0]!.name, "interview");
		assert.equal(tools[0]!.executionMode, "sequential");
		assert.ok(tools[0]!.outputSchema);
		assert.ok(typeof tools[0]!.promptSnippet === "string");
		assert.ok(Array.isArray(tools[0]!.promptGuidelines));
		assert.equal(
			commands.some((c) => c.name === "interview"),
			true,
		);

		// Dynamic Tool Gating via before_agent_start: untouched when interactive (Prompt Cache stable), hidden when headless unavailable
		const beforeStartHandlers = hooks.get("before_agent_start") ?? [];
		assert.equal(beforeStartHandlers.length, 1);
		const interactiveOpts = { selectedTools: ["read", "bash", "interview"] };
		beforeStartHandlers[0]!({ systemPromptOptions: interactiveOpts }, { hasUI: true });
		assert.deepEqual(interactiveOpts.selectedTools, ["read", "bash", "interview"]);

		const headlessOpts = { selectedTools: ["read", "bash", "interview"] };
		beforeStartHandlers[0]!({ systemPromptOptions: headlessOpts }, { hasUI: false });
		assert.deepEqual(headlessOpts.selectedTools, ["read", "bash"]);

		assert.equal(shouldHideInterviewTool({ ...DEFAULT_INTERVIEW_CONFIG, enabled: false }, true), true);
		assert.equal(
			shouldHideInterviewTool({ ...DEFAULT_INTERVIEW_CONFIG, noninteractivePolicy: "defaults" }, false),
			false,
		);
		assert.equal(shouldHideInterviewTool({ ...DEFAULT_INTERVIEW_CONFIG, preseededAnswers: { q1: "a" } }, false), false);

		// Verify renderCall and renderResult visual invariants
		const demoReq = buildDemoInterviewRequest();
		const renderCall = tools[0]!.renderCall as (a: unknown, t: Theme) => Component;
		const callComp = renderCall(demoReq, DARK_THEME);
		assertVisualInvariants(callComp.render(72), 72, "renderCall");

		const renderResult = tools[0]!.renderResult as (r: unknown, o: { expanded: boolean }, t: Theme) => Component;
		const sampleOutcome: InterviewOutcome = {
			action: "accept",
			surface: "tui",
			answers: {
				strategy: { type: "single", selected: "lru", selectedLabels: ["In-memory LRU"] },
				checks: { type: "multi", selected: ["unit"], selectedLabels: ["Unit tests"], customText: "smoke" },
				notes: { type: "text", value: "Keep zero-subprocess", note: "checked by git.test.ts" },
				proceed: { type: "confirm", confirmed: true },
			},
			globalNote: "Ship clean",
			elapsedMs: 420,
		};
		for (const expanded of [false, true]) {
			const resComp = renderResult(
				{ content: [{ type: "text", text: "ok" }], details: { request: demoReq, outcome: sampleOutcome } },
				{ expanded },
				DARK_THEME,
			);
			assertVisualInvariants(resComp.render(72), 72, `renderResult expanded=${expanded}`);
		}

		// Real Pi 1.8.0 extension loader verification (run in isolated child with NODE_V8_COVERAGE="" because Node's
		// child_process re-injects NODE_V8_COVERAGE when undefined; this prevents jiti's transpiled copy from
		// colliding with native TypeScript line offsets in V8 coverage).
		const childEnv = { ...process.env, NODE_V8_COVERAGE: "" };
		const loaderScript = [
			'import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";',
			"const loaded = await discoverAndLoadExtensions([process.argv[1]], process.cwd());",
			"if (loaded.errors.length > 0) { console.error(JSON.stringify(loaded.errors)); process.exit(2); }",
			'const ext = loaded.extensions.find((e) => e.tools.has("interview"));',
			'if (!ext || !ext.commands.has("interview")) { console.error("missing interview tool/command"); process.exit(3); }',
		].join("\n");
		execFileSync(
			process.execPath,
			["--input-type=module", "-e", loaderScript, join(process.cwd(), "extensions/interview/index.ts")],
			{ cwd: process.cwd(), env: childEnv, stdio: "pipe" },
		);
	});

	it("preserves draft on Esc cancel and recovers full answers via /interview resume (delivering tool-origin answers via sendUserMessage)", async () => {
		const tools: Array<{
			name: string;
			execute: (
				id: string,
				params: unknown,
				sig: AbortSignal | undefined,
				onUpdate: unknown,
				ctx: ExtensionContext,
			) => Promise<{ details: { outcome: InterviewOutcome } }>;
		}> = [];
		const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
		const sentUserMessages: string[] = [];
		const notifications: string[] = [];

		const fakeApi = {
			events: { on() {}, emit() {} },
			on() {},
			registerTool(tool: (typeof tools)[number]) {
				tools.push(tool);
			},
			registerCommand(name: string, opts: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
				commands.set(name, opts);
			},
			sendUserMessage(content: string) {
				sentUserMessages.push(content);
			},
		} as unknown as ExtensionAPI;

		interviewExtension(fakeApi);
		const tool = tools[0]!;
		const cmd = commands.get("interview")!;

		let mounted: (Component & { handleInput?(d: string): void }) | undefined;
		const fakeTui = {
			mode: "fullscreen",
			terminal: { columns: 100, rows: 32, write() {} },
			requestRender() {},
		} as unknown as TUI;
		const fakeCtx = {
			mode: "tui" as const,
			hasUI: true,
			isIdle: () => true,
			isProjectTrusted: () => false,
			cwd: process.cwd(),
			sessionManager: { getCwd: () => process.cwd() },
			ui: {
				theme: DARK_THEME,
				notify(msg: string) {
					notifications.push(msg);
				},
				custom<T>(factory: (tui: TUI, theme: Theme, kb: unknown, done: (res: T) => void) => Component): Promise<T> {
					return new Promise<T>((resolve) => {
						mounted = factory(fakeTui, DARK_THEME, {}, (res) => {
							mounted = undefined;
							resolve(res);
						});
					});
				},
			},
		} as unknown as ExtensionContext;

		// Keep this TUI recovery test hermetic (do not spawn a real desktop Glimpse window)
		await cmd.handler("glimpse off", fakeCtx);

		// 1. Agent invokes interview tool; user answers Q1, then hits Esc twice to cancel
		const pTool = tool.execute(
			"tc-1",
			{
				title: "Recovery Test",
				questions: [
					{
						id: "db",
						type: "single",
						label: "DB",
						question: "Which DB?",
						options: [
							{ label: "SQLite", value: "sqlite" },
							{ label: "Postgres", value: "pg" },
						],
					},
					{
						id: "note",
						type: "text",
						label: "Note",
						question: "Extra constraint?",
					},
				],
			},
			undefined,
			undefined,
			fakeCtx,
		);
		await new Promise((r) => setTimeout(r, 15));
		assert.ok(mounted);
		mounted.handleInput!("\x1b[1;1:1B"); // Kitty Down -> Postgres
		mounted.handleInput!("\x1b[13;1:1u"); // Kitty Enter -> picks Postgres, moves to Q2
		mounted.handleInput!("keep it fast");
		mounted.handleInput!("\x1b[27;1:1u"); // 1st Esc -> armed warning
		assert.ok(mounted, "First Esc must not close dialog");
		mounted.handleInput!("\x1b[27;1:1u"); // 2nd Esc -> cancels and saves draft!

		const cancelledRes = await pTool;
		assert.equal(cancelledRes.details.outcome.action, "cancel");
		assert.ok(notifications.some((n) => n.includes("/interview resume")));

		// 2. User runs /interview resume -> restores BOTH Q1 ("pg") and Q2 ("keep it fast"), then submits!
		const pResume = cmd.handler("resume", fakeCtx);
		await new Promise((r) => setTimeout(r, 15));
		assert.ok(mounted);
		const restoredText = mounted.render(100).map(stripVTControlCharacters).join("\n");
		assert.match(restoredText, /keep it fast/, "Restored draft must retain Q2 text");
		mounted.handleInput!("\x13"); // Ctrl+S submit
		await pResume;

		assert.equal(sentUserMessages.length, 1);
		assert.match(sentUserMessages[0]!, /Postgres \(pg\)/);
		assert.match(sentUserMessages[0]!, /keep it fast/);
	});

	it("settles runInterview cleanly on host UI dispose() without calling done() and releases InterviewQueue", async () => {
		const queue = new InterviewQueue();
		const req = normalizeInterviewRequest({
			title: "Dispose Lifecycle",
			questions: [{ id: "q1", type: "text", label: "Q1", question: "Enter text" }],
		});

		let mounted: (Component & { handleInput?(d: string): void; dispose?(): void }) | undefined;
		let doneCalled = false;
		let rejectOrphanedCustom: ((err: Error) => void) | undefined;
		const fakeTui = {
			mode: "fullscreen",
			terminal: { columns: 100, rows: 32, write() {} },
			requestRender() {},
		} as unknown as TUI;

		const disposeOnlyCtx = {
			mode: "tui" as const,
			hasUI: true,
			ui: {
				theme: DARK_THEME,
				custom<T>(
					factory: (tui: TUI, theme: Theme, kb: unknown, done: (res: T) => void) => Component & { dispose?(): void },
				): Promise<T> {
					return new Promise<T>((resolve, reject) => {
						rejectOrphanedCustom = reject;
						mounted = factory(fakeTui, DARK_THEME, {}, (res) => {
							doneCalled = true;
							resolve(res);
						});
					});
				},
			},
		} as unknown as Pick<ExtensionContext, "mode" | "hasUI" | "ui">;

		const { mod, windows } = createMockGlimpseModule();
		let savedHasContent = false;
		const p1 = runInterview(req, disposeOnlyCtx, {
			config: { ...DEFAULT_INTERVIEW_CONFIG, glimpse: "auto", emitBell: false },
			queue,
			env: {},
			platform: "darwin",
			glimpseLoader: async () => mod,
			pathExists: () => true,
			onDraftSaved: (_r, _snap, hasContent) => {
				savedHasContent = hasContent;
			},
		});

		await new Promise((r) => setTimeout(r, 15));
		assert.ok(mounted);
		assert.equal(windows.length, 1);
		mounted.handleInput!("unsaved draft");

		// Simulate Pi resetExtensionUI() calling component.dispose() WITHOUT calling done()
		mounted.dispose!();
		const outcome1 = await p1;
		assert.equal(doneCalled, false, "dispose() must NEVER invoke Pi's done() callback");
		assert.equal(outcome1.action, "cancel");
		assert.equal(outcome1.reason, "Interview UI disposed");
		assert.equal(savedHasContent, true);
		assert.equal(windows[0]!.closeCount, 1);

		// Late rejection of orphaned customPromise must not cause an unhandled rejection
		rejectOrphanedCustom?.(new Error("dialog discarded after dispose"));
		await new Promise((r) => setTimeout(r, 10));

		// InterviewQueue MUST be released so the next interview acquires immediately
		let mounted2: (Component & { handleInput?(d: string): void; dispose?(): void }) | undefined;
		const ctx2 = {
			mode: "tui" as const,
			hasUI: true,
			ui: {
				theme: DARK_THEME,
				custom<T>(
					factory: (tui: TUI, theme: Theme, kb: unknown, done: (res: T) => void) => Component & { dispose?(): void },
				): Promise<T> {
					return new Promise<T>((resolve) => {
						mounted2 = factory(fakeTui, DARK_THEME, {}, (res) => {
							mounted2?.dispose?.();
							mounted2 = undefined;
							resolve(res);
						});
					});
				},
			},
		} as unknown as Pick<ExtensionContext, "mode" | "hasUI" | "ui">;

		const p2 = runInterview(req, ctx2, {
			config: { ...DEFAULT_INTERVIEW_CONFIG, glimpse: "off", emitBell: false },
			queue,
		});
		await new Promise((r) => setTimeout(r, 15));
		assert.ok(mounted2, "Queue must be released after component.dispose()");
		mounted2.handleInput!("second");
		mounted2.handleInput!("\x13");
		const outcome2 = await p2;
		assert.equal(outcome2.action, "accept");
	});

	it("aborts /interview demo and /interview resume cleanly on session_shutdown without calling stale ctx.ui.notify", async () => {
		const tools: Array<{
			name: string;
			execute: (
				id: string,
				params: unknown,
				sig: AbortSignal | undefined,
				onUpdate: unknown,
				ctx: ExtensionContext,
			) => Promise<{ details: { outcome: InterviewOutcome } }>;
		}> = [];
		const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
		const hooks = new Map<string, Array<(ev: unknown, ctx: unknown) => void>>();

		const fakeApi = {
			events: { on() {}, emit() {} },
			on(ev: string, fn: (e: unknown, c: unknown) => void) {
				const list = hooks.get(ev) ?? [];
				list.push(fn);
				hooks.set(ev, list);
			},
			registerTool(tool: (typeof tools)[number]) {
				tools.push(tool);
			},
			registerCommand(name: string, opts: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
				commands.set(name, opts);
			},
			sendUserMessage() {},
		} as unknown as ExtensionAPI;

		interviewExtension(fakeApi);
		const tool = tools[0]!;
		const cmd = commands.get("interview")!;
		const startHandlers = hooks.get("session_start") ?? [];
		const shutdownHandlers = hooks.get("session_shutdown") ?? [];
		assert.equal(shutdownHandlers.length, 1);

		let mounted: (Component & { handleInput?(d: string): void; dispose?(): void }) | undefined;
		let sessionStale = false;
		let notifyAttemptsWhileStale = 0;
		const fakeTui = {
			mode: "fullscreen",
			terminal: { columns: 100, rows: 32, write() {} },
			requestRender() {},
		} as unknown as TUI;

		const fakeCtx = {
			mode: "tui" as const,
			hasUI: true,
			isIdle: () => true,
			isProjectTrusted: () => false,
			cwd: process.cwd(),
			sessionManager: { getCwd: () => process.cwd() },
			ui: {
				theme: DARK_THEME,
				notify() {
					if (sessionStale) {
						notifyAttemptsWhileStale += 1;
						throw new Error("Extension context is no longer active");
					}
				},
				custom<T>(
					factory: (tui: TUI, theme: Theme, kb: unknown, done: (res: T) => void) => Component & { dispose?(): void },
				): Promise<T> {
					return new Promise<T>((resolve) => {
						mounted = factory(fakeTui, DARK_THEME, {}, (res) => {
							mounted?.dispose?.();
							mounted = undefined;
							resolve(res);
						});
					});
				},
			},
		} as unknown as ExtensionContext;

		await cmd.handler("glimpse off", fakeCtx);

		// Case A: /interview demo aborted by session_shutdown -> settles cleanly, never throws on stale ctx.ui.notify
		const pDemo = cmd.handler("demo", fakeCtx);
		await new Promise((r) => setTimeout(r, 15));
		assert.ok(mounted);
		sessionStale = true;
		for (const h of shutdownHandlers) h({}, fakeCtx);
		await pDemo;
		assert.equal(notifyAttemptsWhileStale, 0);

		// Start a new session (recreates AbortController), cancel a tool interview to seed /interview resume
		sessionStale = false;
		for (const h of startHandlers) h({}, fakeCtx);
		await cmd.handler("glimpse off", fakeCtx);

		const pTool = tool.execute(
			"tc-shutdown",
			{
				title: "Resume Shutdown Test",
				questions: [{ id: "q1", type: "text", label: "Q1", question: "Input?" }],
			},
			undefined,
			undefined,
			fakeCtx,
		);
		await new Promise((r) => setTimeout(r, 15));
		assert.ok(mounted);
		mounted.handleInput!("draft");
		mounted.handleInput!("\x1b[27;1:1u"); // 1st Esc
		mounted.handleInput!("\x1b[27;1:1u"); // 2nd Esc -> cancels and saves draft
		await pTool;

		// Case B: /interview resume aborted by session_shutdown -> settles cleanly, never throws on stale ctx.ui.notify
		const pResume = cmd.handler("resume", fakeCtx);
		await new Promise((r) => setTimeout(r, 15));
		assert.ok(mounted);
		sessionStale = true;
		for (const h of shutdownHandlers) h({}, fakeCtx);
		await pResume;
		assert.equal(notifyAttemptsWhileStale, 0);

		// Case C: /interview demo settled via direct component.dispose() without done() while ctx is stale
		sessionStale = false;
		for (const h of startHandlers) h({}, fakeCtx);
		await cmd.handler("glimpse off", fakeCtx);
		const pDemoDispose = cmd.handler("demo", fakeCtx);
		await new Promise((r) => setTimeout(r, 15));
		assert.ok(mounted);
		sessionStale = true;
		mounted.dispose!();
		await pDemoDispose;
		assert.equal(notifyAttemptsWhileStale, 0);
	});

	it("reports structured runtime diagnostics via /interview status (versions, trust, configSources, budget, queue, lastError)", async () => {
		const tmpDir = mkdtempSync(join(tmpdir(), "pi-interview-diag-"));
		try {
			const projSettingsDir = join(tmpDir, ".pi");
			mkdirSync(projSettingsDir, { recursive: true });
			const projSettingsPath = join(projSettingsDir, "settings.json");
			writeFileSync(projSettingsPath, JSON.stringify({ interview: { web: "on-demand", webPort: 8484 } }), "utf8");

			const tools: Array<{
				name: string;
				execute: (
					id: string,
					params: unknown,
					sig: AbortSignal | undefined,
					onUpdate: unknown,
					ctx: ExtensionContext,
				) => Promise<{ details: { outcome: InterviewOutcome } }>;
			}> = [];
			const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
			const hooks = new Map<string, Array<(ev: unknown, ctx: unknown) => void>>();
			const notifications: string[] = [];

			const fakeApi = {
				events: { on() {}, emit() {} },
				on(ev: string, fn: (e: unknown, c: unknown) => void) {
					const list = hooks.get(ev) ?? [];
					list.push(fn);
					hooks.set(ev, list);
				},
				registerTool(tool: (typeof tools)[number]) {
					tools.push(tool);
				},
				registerCommand(name: string, opts: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
					commands.set(name, opts);
				},
				sendUserMessage() {},
			} as unknown as ExtensionAPI;

			interviewExtension(fakeApi);
			const cmd = commands.get("interview")!;
			const tool = tools[0]!;
			const startHandlers = hooks.get("session_start") ?? [];

			let trusted = false;
			let mounted: (Component & { handleInput?(d: string): void; dispose?(): void }) | undefined;
			const fakeTui = {
				mode: "fullscreen",
				terminal: { columns: 100, rows: 32, write() {} },
				requestRender() {},
			} as unknown as TUI;

			const fakeCtx = {
				mode: "tui" as const,
				hasUI: true,
				isIdle: () => true,
				isProjectTrusted: () => trusted,
				cwd: tmpDir,
				sessionManager: { getCwd: () => tmpDir },
				ui: {
					theme: DARK_THEME,
					notify(msg: string) {
						notifications.push(msg);
					},
					custom<T>(
						factory: (tui: TUI, theme: Theme, kb: unknown, done: (res: T) => void) => Component & { dispose?(): void },
					): Promise<T> {
						return new Promise<T>((resolve) => {
							mounted = factory(fakeTui, DARK_THEME, {}, (res) => {
								mounted?.dispose?.();
								mounted = undefined;
								resolve(res);
							});
						});
					},
				},
			} as unknown as ExtensionContext;

			// 1. Untrusted project: trusted=false, omits project settings path, reports versions/budget/queue/lastError
			for (const h of startHandlers) h({}, fakeCtx);
			await cmd.handler("glimpse off", fakeCtx);
			notifications.length = 0;
			await cmd.handler("status", fakeCtx);
			assert.equal(notifications.length, 1);
			const untrustedStatus = notifications[0]!;
			assert.ok(untrustedStatus.includes(`pi=${getPiRuntimeVersion()}`));
			assert.ok(untrustedStatus.includes(`node=${process.version}`));
			assert.ok(untrustedStatus.includes("trusted=false"));
			assert.equal(untrustedStatus.includes(projSettingsPath), false);
			assert.ok(untrustedStatus.includes("attachmentBudget=24MiB (2MiB/file, 4/q)"));
			assert.ok(untrustedStatus.includes("queue=0/0"));
			assert.ok(untrustedStatus.includes("lastError=none"));

			// 2. Trusted project: trusted=true, loads project settings source & port=8484
			trusted = true;
			for (const h of startHandlers) h({}, fakeCtx);
			await cmd.handler("glimpse off", fakeCtx);
			notifications.length = 0;
			await cmd.handler("status", fakeCtx);
			const trustedStatus = notifications[0]!;
			assert.ok(trustedStatus.includes("trusted=true"));
			assert.ok(trustedStatus.includes(projSettingsPath));
			assert.ok(trustedStatus.includes("port=8484"));

			// 3. While an interview is actively running, /interview status reports queue=1/0
			const pRun = tool.execute(
				"tc-diag",
				{
					title: "Active Diag",
					questions: [{ id: "q1", type: "confirm", label: "OK", question: "Continue?" }],
				},
				undefined,
				undefined,
				fakeCtx,
			);
			await new Promise((r) => setTimeout(r, 15));
			assert.ok(mounted);
			notifications.length = 0;
			await cmd.handler("status", fakeCtx);
			assert.ok(notifications[0]!.includes("queue=1/0"));

			// Complete active interview -> queue returns to 0/0
			mounted.handleInput!("y");
			await pRun;
			notifications.length = 0;
			await cmd.handler("status", fakeCtx);
			assert.ok(notifications[0]!.includes("queue=0/0"));

			// 4. Error during interview execution is captured and surfaced in lastError=
			const failingCtx = {
				...fakeCtx,
				ui: {
					...fakeCtx.ui,
					custom() {
						return Promise.reject(new Error("synthetic UI mount error"));
					},
				},
			} as unknown as ExtensionContext;
			await assert.rejects(
				() =>
					tool.execute(
						"tc-err",
						{ title: "Err", questions: [{ id: "q1", type: "confirm", question: "Fail?" }] },
						undefined,
						undefined,
						failingCtx,
					),
				/synthetic UI mount error/,
			);
			notifications.length = 0;
			await cmd.handler("status", fakeCtx);
			assert.ok(notifications[0]!.includes("lastError=synthetic UI mount error"));
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
