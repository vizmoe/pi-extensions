import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { Theme, type ThemeBg, type ThemeColor } from "@earendil-works/pi-coding-agent";
import type { Component, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { DEFAULT_CONFIG } from "../extensions/statusline/config.ts";
import statuslineExtension from "../extensions/statusline/index.ts";
import { QuotaManager } from "../extensions/statusline/quota/index.ts";
import { SubagentTracker } from "../extensions/statusline/subagents.ts";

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

type FooterComponent = Component & {
	dispose(): void;
	handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined;
};

function createHarness(
	tuiMode: "fullscreen" | "regular",
	options: {
		cwd?: string;
		model?: { provider: string; id: string; api: string; reasoning: boolean; contextWindow: number };
	} = {},
) {
	const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> | void }>();
	const terminalWrites: string[] = [];
	const notifications: Array<{ msg: string; level: string }> = [];
	let currentThinking: ThinkingLevel = "high";
	let mountedFooter: FooterComponent | undefined;
	let renderRequests = 0;
	let inputListener: ((data: string) => unknown) | undefined;
	const workDir = options.cwd ?? "/tmp/demo-project";

	const entries = [
		{
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: "2026-12-05T18:00:00Z",
			message: { role: "user", content: "hello", timestamp: 1796493600000 },
		},
		{
			type: "message",
			id: "a1",
			parentId: "u1",
			timestamp: "2026-12-05T18:00:06Z",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "done" }],
				api: "openai-responses",
				provider: "magpie",
				model: "codex/gpt-6.2-astra",
				stopReason: "stop",
				timestamp: 1796493606000,
				durationMs: 4_000,
				usage: {
					input: 12_000,
					output: 320,
					cacheRead: 20_000,
					cacheWrite: 0,
					totalTokens: 32_320,
					cost: { input: 0.1, output: 0.04, cacheRead: 0.02, cacheWrite: 0, total: 0.16 },
				},
			},
		},
	];

	const fakeTui = {
		mode: tuiMode,
		terminal: {
			write(data: string) {
				terminalWrites.push(data);
			},
		},
		addInputListener(fn: (data: string) => unknown) {
			inputListener = fn;
			return () => {
				if (inputListener === fn) inputListener = undefined;
			};
		},
		requestRender() {
			renderRequests += 1;
		},
	} as unknown as TUI;

	const fakeFooterData = {
		getGitBranch: () => "feat/statusline",
		getExtensionStatuses: () => new Map<string, string>(),
		getAvailableProviderCount: () => 2,
		onBranchChange: () => () => {},
	};

	const fakeCtx = {
		mode: "tui",
		hasUI: true,
		cwd: workDir,
		isProjectTrusted: () => false,
		isIdle: () => true,
		model: options.model ?? {
			provider: "magpie",
			id: "codex/gpt-6.2-astra",
			api: "openai-responses",
			reasoning: true,
			contextWindow: 500_000,
		},
		get thinkingLevel() {
			return currentThinking;
		},
		getContextUsage: () => ({
			tokens: 120_000,
			contextWindow: 500_000,
			percent: 24,
		}),
		modelRegistry: {
			getAvailable: () => [{ provider: "magpie", id: "codex/gpt-6.2-astra", reasoning: true, contextWindow: 500_000 }],
			isUsingOAuth: () => false,
			getApiKeyAndHeaders: async () => ({ ok: false as const }),
		},
		sessionManager: {
			getEntries: () => entries,
			getBranch: () => entries,
			getSessionId: () => "sess-int",
			getLeafId: () => "a1",
			getCwd: () => workDir,
			getSessionName: () => undefined,
		},
		ui: {
			setFooter(factory: ((tui: TUI, theme: Theme, data: unknown) => FooterComponent) | undefined) {
				if (factory) {
					mountedFooter = factory(fakeTui, DARK_THEME, fakeFooterData);
				} else {
					mountedFooter = undefined;
				}
			},
			notify(msg: string, level = "info") {
				notifications.push({ msg, level });
			},
			select: async () => undefined,
		},
		compact() {},
	};

	const busListeners = new Map<string, Set<(data: unknown) => void>>();
	const fakeEvents = {
		on(channel: string, fn: (data: unknown) => void) {
			let set = busListeners.get(channel);
			if (!set) {
				set = new Set();
				busListeners.set(channel, set);
			}
			set.add(fn);
			return () => {
				set?.delete(fn);
			};
		},
		emit(channel: string, data: unknown) {
			for (const fn of [...(busListeners.get(channel) ?? [])]) {
				fn(data);
			}
		},
	};

	const fakePi = {
		events: fakeEvents,
		on(event: string, fn: (...args: unknown[]) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
			return () => {};
		},
		registerCommand(name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> | void }) {
			commands.set(name, def);
		},
		getThinkingLevel: () => currentThinking,
		setThinkingLevel(level: ThinkingLevel) {
			currentThinking = level;
		},
		setModel: async () => true,
	};

	statuslineExtension(fakePi as never);

	const emit = (name: string, event: unknown) => {
		let result: unknown;
		for (const fn of handlers.get(name) ?? []) {
			const r = fn(event, fakeCtx);
			if (r !== undefined) result = r;
		}
		return result;
	};

	emit("session_start", {});

	return {
		emit,
		events: fakeEvents,
		runCommand: async (name: string, args = "") => {
			const cmd = commands.get(name);
			assert.ok(cmd, `Expected command '${name}' to be registered`);
			await cmd.handler(args, fakeCtx);
		},
		getFooter: () => mountedFooter!,
		setModel: (next: typeof fakeCtx.model) => {
			fakeCtx.model = next;
			emit("model_select", {});
		},
		terminalWrites,
		notifications,
		getThinking: () => currentThinking,
		getRenderRequests: () => renderRequests,
		sendInput: (data: string) => inputListener?.(data),
		cleanup: () => emit("session_shutdown", {}),
	};
}

function mouseEv(type: TuiMouseEvent["type"], x: number, y: number, extra: Partial<TuiMouseEvent> = {}): TuiMouseEvent {
	return {
		type,
		button: type === "move" || type === "wheel" ? "none" : "left",
		x,
		y,
		screenX: x,
		screenY: y,
		width: 160,
		height: 3,
		shift: false,
		alt: false,
		ctrl: false,
		...extra,
	};
}

describe("fullscreen mouse interaction & DECSET 1004 ownership", () => {
	it("enables/disables DECSET 1004 only in regular mode and never touches it in fullscreen mode", () => {
		const reg = createHarness("regular");
		assert.ok(reg.terminalWrites.includes("\x1b[?1004h"), "Regular mode should enable DECSET 1004");
		const regFooter = reg.getFooter();
		const lines = regFooter.render(160);
		assert.ok(lines.length >= 2);
		assert.equal(regFooter.handleMouse?.(mouseEv("click", 2, 0)), undefined, "Regular mode disables mouse handling");
		reg.cleanup();
		assert.ok(reg.terminalWrites.includes("\x1b[?1004l"), "Regular mode should disable DECSET 1004 on shutdown");

		const fs = createHarness("fullscreen");
		assert.equal(
			fs.terminalWrites.some((w) => w.includes("\x1b[?1004")),
			false,
			"Fullscreen mode must not touch DECSET 1004 (owned by Pi AltScreenTUI)",
		);
		fs.cleanup();
		assert.equal(
			fs.terminalWrites.some((w) => w.includes("\x1b[?1004")),
			false,
			"Fullscreen shutdown must never write DECSET 1004l",
		);
	});

	it("handles fullscreen hover, wheel, thinking click, OSC 52 cwd copy, telemetry right-click, and layout cycling without stealing focus", () => {
		const fs = createHarness("fullscreen");
		try {
			const footer = fs.getFooter();
			// Simulate live turn_start + message_update so Row 2 shows in-flight execution + TTFT
			fs.emit("agent_start", {});
			fs.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() });
			fs.emit("message_start", { message: { role: "assistant" } });
			fs.emit("message_update", {
				message: { role: "assistant" },
				assistantMessageEvent: {
					type: "text_delta",
					contentIndex: 0,
					delta: "Hello",
					partial: {
						role: "assistant",
						model: "codex/gpt-6.2-astra",
						usage: { input: 150_000, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 150_010 },
					},
				},
			});

			const liveLines = footer.render(160);
			assert.equal(liveLines.length, 3, "Active run renders 3 stratified rows");
			const liveRow0 = stripVTControlCharacters(liveLines[0]!);
			const liveRow1 = stripVTControlCharacters(liveLines[1]!);
			// Live streaming context update bumped 120k -> 150k, Row 2 shows live execution R1 · 1t streaming + TTFT
			assert.match(liveRow0, /150k\/500k/);
			assert.match(liveRow1, /R1 · 1t streaming/);
			assert.match(liveRow1, /\uF251 {2}\d+(?:ms|s) ttft/);

			// Settle run -> Row 2 transitions cleanly back to settled Last Round + TTFT + tok/s
			fs.emit("agent_settled", { type: "agent_settled", aborted: false });

			const initialLines = footer.render(160);
			assert.equal(initialLines.length, 3, "Settled session with telemetry renders 3 stratified rows");
			const row0 = stripVTControlCharacters(initialLines[0]!);
			const row1 = stripVTControlCharacters(initialLines[1]!);
			const row2 = stripVTControlCharacters(initialLines[2]!);
			assert.match(row1, /\uF1DA {2}R1 · \uF062 12k \uF063 320/);
			assert.match(row1, /\uF251 {2}\d+(?:ms|s) ttft/);
			assert.match(row1, /\uF51E {2}32k {2}\$0\.160$/);

			// Find `high` thinking badge position on row 0
			const thinkCol = row0.indexOf("high");
			assert.ok(thinkCol > 0);

			// Hover over thinking -> handled + render, no focus steal
			const hoverRes = footer.handleMouse?.(mouseEv("move", thinkCol, 0));
			assert.equal(hoverRes?.handled, true);
			assert.equal(hoverRes?.render, true);
			assert.equal(hoverRes?.focus, undefined);
			const hoveredRow0 = footer.render(160)[0]!;
			assert.equal(/\x1b\[4m/.test(hoveredRow0), true, "Hovered segment gets underline SGR 4");
			assert.equal(/\x1b\[1m/.test(hoveredRow0), false, "Hovered segment never uses bold SGR");

			// Left-click thinking -> advances high -> xhigh without stealing focus
			const pressRes = footer.handleMouse?.(mouseEv("press", thinkCol, 0));
			assert.equal(pressRes?.handled, true);
			const clickRes = footer.handleMouse?.(mouseEv("click", thinkCol, 0));
			assert.equal(clickRes?.handled, true);
			assert.equal(clickRes?.focus, undefined);
			assert.equal(fs.getThinking(), "xhigh");

			// Wheel down on thinking -> cycles back xhigh -> high
			const wheelRes = footer.handleMouse?.(mouseEv("wheel", thinkCol, 0, { wheelDelta: 1 }));
			assert.equal(wheelRes?.handled, true);
			assert.equal(fs.getThinking(), "high");

			// Wheel on empty whitespace -> returns undefined so chat viewport scrolls normally
			assert.equal(footer.handleMouse?.(mouseEv("wheel", 100, 0, { wheelDelta: 1 })), undefined);

			// Left-click cwd on row 2 -> emits OSC 52 clipboard sequence (zero subprocesses) & flashes [copied]
			const cwdCol = row2.indexOf("demo-project");
			assert.ok(cwdCol > 0);
			footer.handleMouse?.(mouseEv("click", cwdCol, 2));
			const expectedOsc52 = `\x1b]52;c;${Buffer.from("/tmp/demo-project", "utf8").toString("base64")}\x07`;
			assert.ok(fs.terminalWrites.includes(expectedOsc52), "Clicking cwd should write OSC 52 clipboard escape");
			const flashedRow2 = stripVTControlCharacters(footer.render(160)[2]!);
			assert.match(flashedRow2, /\[copied\]/);

			// Right-click telemetry on row 1 -> notifies telemetry summary with TTFT
			const ttftCol = row1.indexOf("ttft");
			assert.ok(ttftCol > 0);
			footer.handleMouse?.(mouseEv("click", ttftCol, 1, { button: "right" }));
			assert.ok(
				fs.notifications.some((n) => n.msg.includes("TTFT:") && n.msg.includes("Total:")),
				"Right-clicking telemetry should notify full breakdown including TTFT",
			);

			// Left-click telemetry -> cycles auto -> balanced (2 lines)
			footer.handleMouse?.(mouseEv("click", ttftCol, 1, { button: "left" }));
			assert.equal(footer.render(160).length, 2, "Cycling auto -> balanced collapses to 2 base lines");
		} finally {
			fs.cleanup();
		}
	});

	it("toggles Fast Mode on click, injects service_tier in before_provider_request, and hides Fast Mode on unsupported providers", () => {
		const prevXdg = process.env.XDG_CONFIG_HOME;
		const tmpXdg = mkdtempSync(join(tmpdir(), "pi-sl-xdg-"));
		mkdirSync(join(tmpXdg, "magpie"), { recursive: true });
		writeFileSync(join(tmpXdg, "magpie", "settings.json"), JSON.stringify({ fastPicks: { pi: [] } }));
		process.env.XDG_CONFIG_HOME = tmpXdg;

		const fs = createHarness("fullscreen");
		try {
			const footer = fs.getFooter();
			const row0OffRaw = footer.render(160)[0]!;
			const row0Off = stripVTControlCharacters(row0OffRaw);
			assert.match(row0Off, /· \u{F06D5}/u, "Codex model with Fast Mode off renders dim outline lightning icon");
			assert.doesNotMatch(row0Off, /\u{F0241}/u);
			assert.doesNotMatch(row0Off, /\b(?:fast|off)\b/i);
			assert.equal(row0OffRaw.includes(DARK_THEME.fg("dim", "\u{F06D5}")), true);

			// No override yet -> before_provider_request leaves payload untouched
			assert.equal(
				fs.emit("before_provider_request", {
					type: "before_provider_request",
					payload: { model: "codex/gpt-6.2-astra" },
				}),
				undefined,
			);

			// Left-click fast_mode -> toggles ON (filled lightning), flashes [fast], and injects service_tier: "priority"
			const fastCol = row0Off.indexOf("\u{F06D5}");
			assert.ok(fastCol > 0);
			footer.handleMouse?.(mouseEv("click", fastCol, 0, { button: "left" }));
			const row0OnRaw = footer.render(160)[0]!;
			const row0On = stripVTControlCharacters(row0OnRaw);
			assert.match(row0On, /\u{F0241} \[fast\]/u);
			assert.doesNotMatch(row0On, /\u{F06D5}/u);
			const priorityPayload = fs.emit("before_provider_request", {
				type: "before_provider_request",
				payload: { model: "codex/gpt-6.2-astra" },
			}) as { service_tier?: string };
			assert.equal(priorityPayload.service_tier, "priority");

			// Right-click fast_mode -> resets back to auto (Magpie default = off, outline lightning)
			footer.handleMouse?.(mouseEv("click", fastCol, 0, { button: "right" }));
			const row0AutoRaw = footer.render(160)[0]!;
			const row0Auto = stripVTControlCharacters(row0AutoRaw);
			assert.match(row0Auto, /\u{F06D5} \[auto\]/u);
			assert.equal(row0AutoRaw.includes(DARK_THEME.fg("dim", "\u{F06D5}")), true);
			assert.equal(
				fs.emit("before_provider_request", {
					type: "before_provider_request",
					payload: { model: "codex/gpt-6.2-astra" },
				}),
				undefined,
			);

			// Switching to unsupported provider hides Fast Mode completely
			fs.setModel({
				provider: "magpie",
				id: "grok/grok-4.7",
				api: "openai-responses",
				reasoning: true,
				contextWindow: 256_000,
			});
			const row0Grok = stripVTControlCharacters(footer.render(160)[0]!);
			assert.doesNotMatch(row0Grok, /[\u{F0241}\u{F06D5}]/u, "Unsupported providers must not show Fast Mode");
		} finally {
			fs.cleanup();
			if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
			else process.env.XDG_CONFIG_HOME = prevXdg;
			rmSync(tmpXdg, { recursive: true, force: true });
		}
	});

	it("includes RPC settled and live in-flight subagent spend in Row 2 total and right-click parent/subagent breakdown", async () => {
		const fs = createHarness("fullscreen");
		try {
			fs.events.on("subagents:rpc:v1:request", (raw) => {
				const req = raw as { requestId: string; method: string };
				if (req.method === "cost") {
					fs.events.emit(`subagents:rpc:v1:reply:${req.requestId}`, {
						success: true,
						data: {
							version: 1,
							children: [
								{
									label: "Child 1 (researcher)",
									agent: "researcher",
									runId: "run-async-1",
									usage: { input: 20_000, output: 4_000, cacheRead: 24_000, cacheWrite: 0, cost: 0.44, turns: 4 },
								},
							],
							childTotal: { input: 20_000, output: 4_000, cacheRead: 24_000, cacheWrite: 0, cost: 0.44, turns: 4 },
						},
					});
				}
			});

			// Trigger RPC ready -> event-driven RPC cost sync pulls async child ($0.44 / 48k)
			fs.events.emit("subagents:rpc:v1:ready", {});
			const footer = fs.getFooter();

			let row1 = "";
			for (let i = 0; i < 15; i++) {
				await new Promise((r) => setTimeout(r, 25));
				row1 = stripVTControlCharacters(footer.render(160)[1] ?? "");
				if (row1.includes("$0.600")) break;
			}
			// Parent ($0.160 / 32.3k) + RPC async child ($0.440 / 48k) = $0.600 / 80k
			assert.match(row1, /\uF1DA {2}R1 · /);
			assert.match(row1, /\uF51E {2}80k {2}\$0\.600$/);

			// Right-click session_total -> discloses parent vs subagent spend breakdown
			const totalCol = row1.indexOf("$0.600");
			assert.ok(totalCol > 0);
			footer.handleMouse?.(mouseEv("click", totalCol, 1, { button: "right" }));
			const latestNote = fs.notifications.at(-1)?.msg ?? "";
			assert.match(
				latestNote,
				/Total: \$0\.600 \(1 round · parent \$0\.160 \+ 1 subagent \$0\.440 \/ 48k\)/,
				`Expected parent+subagent split, got: ${latestNote}`,
			);

			// Live in-flight foreground subagent ticks sessionTotal up immediately before tool_execution_end
			fs.emit("tool_execution_start", {
				toolCallId: "tc-live-1",
				toolName: "subagent",
				args: { agent: "scout", task: "Scan" },
			});
			fs.emit("tool_execution_update", {
				toolCallId: "tc-live-1",
				toolName: "subagent",
				args: {},
				partialResult: {
					details: {
						mode: "single",
						progress: [{ index: 0, agent: "scout", status: "running", inputTokens: 15_000, outputTokens: 5_000 }],
						results: [
							{
								index: 0,
								agent: "scout",
								usage: { input: 15_000, output: 5_000, cacheRead: 0, cacheWrite: 0, cost: 0.25 },
							},
						],
					},
				},
			});
			const liveRow1 = stripVTControlCharacters(footer.render(160)[1] ?? "");
			assert.match(liveRow1, /\uF51E {2}100k {2}\$0\.850$/);

			// Ending foreground tool drops live overlay cleanly
			fs.emit("tool_execution_end", {
				toolCallId: "tc-live-1",
				toolName: "subagent",
				result: { details: { mode: "single", results: [] } },
				isError: false,
			});
			const settledRow1 = stripVTControlCharacters(footer.render(160)[1] ?? "");
			assert.match(settledRow1, /\uF51E {2}80k {2}\$0\.600$/);

			// Clicking a subagent_row in fullscreen mode discloses live detail (active tool + args, tool/turn counts, output tail)
			const asyncDir = mkdtempSync(join(tmpdir(), "pi-sl-int-sub-"));
			try {
				writeFileSync(
					join(asyncDir, "status.json"),
					JSON.stringify({
						runId: "run-detail-1",
						mode: "single",
						state: "running",
						startedAt: Date.now() - 25_000,
						steps: [
							{
								agent: "worker",
								sessionName: "worker: Probe Godot surfaces",
								description: "[prompt redacted]",
								status: "running",
								toolCount: 11,
								turnCount: 5,
								currentTool: "bash",
								currentToolArgs: "codesign --force --deep --sign - /opt/Agentd.app",
								recentOutput: ["Signed Mach-O binary cleanly"],
							},
						],
					}),
				);
				fs.events.emit("subagent:async-started", {
					id: "run-detail-1",
					asyncDir,
					agent: "worker",
					description: "Probe Godot surfaces",
				});
				const withSubLines = footer.render(160);
				const workerRowIdx = withSubLines.findIndex((l) =>
					stripVTControlCharacters(l).includes("worker (Probe Godot surfaces)"),
				);
				assert.ok(workerRowIdx >= 3, "Expected dedicated subagent row for worker");
				const subPlain = stripVTControlCharacters(withSubLines[workerRowIdx]!);
				assert.match(
					subPlain,
					/worker \(Probe Godot surfaces\) · \uF0AD {2}bash codesign --force --deep --sign - \/opt\/Agentd\.app/,
				);

				const subCol = subPlain.indexOf("worker");
				assert.ok(subCol > 0);
				footer.handleMouse?.(mouseEv("click", subCol, workerRowIdx, { button: "left" }));
				const detailNote = fs.notifications.at(-1)?.msg ?? "";
				assert.match(detailNote, /tool: bash codesign --force --deep --sign - \/opt\/Agentd\.app/);
				assert.match(detailNote, /11 tools/);
				assert.match(detailNote, /Signed Mach-O binary cleanly/);
			} finally {
				rmSync(asyncDir, { recursive: true, force: true });
			}
		} finally {
			fs.cleanup();
		}
	});

	it("animates model shimmer live when focused, pauses on focus-out, and freezes when PI_STATUSLINE_SHIMMER_PHASE_MS is set", async () => {
		const prevPhase = process.env.PI_STATUSLINE_SHIMMER_PHASE_MS;
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		const isoAgentDir = mkdtempSync(join(tmpdir(), "pi-sl-shimmer-"));
		writeFileSync(
			join(isoAgentDir, "settings.json"),
			JSON.stringify({
				statusline: { git: { enabled: false }, quota: { enabled: false }, fastMode: { enabled: false } },
			}),
		);
		process.env.PI_CODING_AGENT_DIR = isoAgentDir;
		delete process.env.PI_STATUSLINE_SHIMMER_PHASE_MS;

		try {
			const reg = createHarness("regular");
			try {
				const footer = reg.getFooter();
				const frameA = footer.render(120)[0]!;
				const reqBefore = reg.getRenderRequests();

				await new Promise((r) => setTimeout(r, 140));
				const reqAfterTick = reg.getRenderRequests();
				assert.ok(reqAfterTick > reqBefore, "live shimmer timer should trigger requestRender while focused");
				const frameB = footer.render(120)[0]!;
				assert.notEqual(frameB, frameA, "live shimmer ticks should advance model ANSI phase");
				assert.equal(stripVTControlCharacters(frameB), stripVTControlCharacters(frameA));

				// Focus-out (\x1b[O) pauses shimmer timer to avoid background CPU burn
				reg.sendInput("\x1b[O");
				const reqAtBlur = reg.getRenderRequests();
				await new Promise((r) => setTimeout(r, 140));
				assert.equal(reg.getRenderRequests(), reqAtBlur, "shimmer timer must pause on focus-out");

				// Focus-in (\x1b[I) resumes shimmer timer cleanly
				reg.sendInput("\x1b[I");
				await new Promise((r) => setTimeout(r, 140));
				assert.ok(reg.getRenderRequests() > reqAtBlur, "shimmer timer must resume on focus-in");
			} finally {
				reg.cleanup();
			}

			// Explicit static phase env disables ticker and produces identical deterministic frames
			process.env.PI_STATUSLINE_SHIMMER_PHASE_MS = "0";
			const frozen = createHarness("regular");
			try {
				const footer = frozen.getFooter();
				const f1 = footer.render(120)[0]!;
				const reqBefore = frozen.getRenderRequests();
				await new Promise((r) => setTimeout(r, 140));
				assert.equal(frozen.getRenderRequests(), reqBefore, "frozen shimmer must not tick");
				const f2 = footer.render(120)[0]!;
				assert.equal(f2, f1);
			} finally {
				frozen.cleanup();
			}
		} finally {
			if (prevPhase === undefined) delete process.env.PI_STATUSLINE_SHIMMER_PHASE_MS;
			else process.env.PI_STATUSLINE_SHIMMER_PHASE_MS = prevPhase;
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			rmSync(isoAgentDir, { recursive: true, force: true });
		}
	});

	it("renders structured diagnostics in /statusline info covering runtime, resources, Git accuracy, and quota state", async () => {
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		const prevPhase = process.env.PI_STATUSLINE_SHIMMER_PHASE_MS;
		const isoAgentDir = mkdtempSync(join(tmpdir(), "pi-sl-info-agent-"));
		process.env.PI_CODING_AGENT_DIR = isoAgentDir;
		process.env.PI_STATUSLINE_SHIMMER_PHASE_MS = "0";

		// Use the current repository itself (read-only) so GitStatusMonitor resolves a real repo with active watchers
		const h = createHarness("fullscreen", {
			cwd: process.cwd(),
			model: {
				provider: "anthropic",
				id: "claude-sonnet-4-6",
				api: "anthropic-messages",
				reasoning: true,
				contextWindow: 200_000,
			},
		});
		try {
			// Refresh git monitor once so lastScanMs and accuracy are populated
			await h.runCommand("statusline", "refresh");
			h.notifications.length = 0;

			await h.runCommand("statusline", "info");
			const infoMsg = h.notifications.at(-1)?.msg ?? "";
			assert.ok(infoMsg.length > 0, "Expected /statusline info to emit a notification");

			// Existing summary line remains intact
			assert.match(infoMsg, /^Quota: .* \| Git: .* \| Last: .* \| Rate: .* \| Total: \$0\.160/m);
			// Runtime diagnostics
			assert.match(infoMsg, new RegExp(`Runtime: pi \\S+ · node ${process.version.replaceAll(".", "\\.")}`));
			// Resource counters + agentDir
			assert.match(
				infoMsg,
				/Resources: watchers=\d+ \(git=\d+ quota=\d+ subagent=\d+ sched=[01]\) · timers=\d+ · agentDir=/,
			);
			assert.ok(infoMsg.includes(`agentDir=${isoAgentDir}`), `Expected agentDir in info: ${infoMsg}`);
			// Git diagnostics: scan time, accuracy, caches
			assert.match(infoMsg, /Git diag: scan=\d+\.\dms · accuracy=exact · cache=blobs:\d+,commits:\d+/);
			// Quota diagnostics: provider, partition, source, circuit breaker, negative cache
			assert.match(
				infoMsg,
				/Quota diag: provider=anthropic \(api_key\) · partition=[^·]+ · source=[^·]+ · cb=closed · neg=none/,
			);

			// Verify QuotaManager.getDiagnostics() and SubagentTracker.getDiagnostics() expose exact live resource counts
			const cacheDir = mkdtempSync(join(tmpdir(), "pi-sl-qdiag-"));
			const schedDir = mkdtempSync(join(tmpdir(), "pi-sl-sdiag-"));
			try {
				const qm = new QuotaManager({
					getConfig: () => DEFAULT_CONFIG.quota,
					onChange: () => {},
					sharedCacheDir: cacheDir,
				});
				try {
					qm.start(() => ({
						model: {
							provider: "anthropic",
							id: "claude-sonnet-4-6",
							api: "anthropic-messages",
							baseUrl: "https://api.anthropic.com",
						} as never,
						modelRegistry: {
							isUsingOAuth: () => false,
							getApiKeyAndHeaders: async () => ({ ok: false as const }),
						} as never,
					}));
					const qd = qm.getDiagnostics();
					assert.equal(qd.cacheDir, cacheDir);
					assert.ok(qd.activeTimers >= 1, "Started QuotaManager should report active poll timer");
					assert.ok(qd.activeWatchers >= 1, "Built-in provider should report sharedCache watcher");
					assert.equal(qd.diagnostic?.providerId, "anthropic");
					assert.equal(qd.diagnostic?.circuitState, "closed");
				} finally {
					qm.dispose();
				}
				assert.equal(qm.getDiagnostics().activeWatchers, 0);
				assert.equal(qm.getDiagnostics().activeTimers, 0);

				mkdirSync(join(schedDir, ".pi", "subagents", "schedules", "nightly"), { recursive: true });
				writeFileSync(
					join(schedDir, ".pi", "subagents", "schedules", "nightly", "schedule.json"),
					JSON.stringify({
						id: "nightly",
						name: "nightly-audit",
						status: "active",
						nextRunAt: Date.now() + 60_000,
					}),
				);
				const tracker = new SubagentTracker(() => {});
				try {
					tracker.setCwd(schedDir);
					tracker.onToolStart("tc-diag-1", "subagent", { agent: "scout", task: "Inspect" });
					const sd = tracker.getDiagnostics();
					assert.equal(sd.asyncWatchers, 0);
					assert.equal(sd.scheduleWatcherActive, true);
					assert.equal(sd.activeTasks, 1);
					assert.equal(sd.totalTasks, 1);
					assert.equal(sd.schedulesCount, 1);
				} finally {
					tracker.detach();
				}
				assert.equal(tracker.getDiagnostics().scheduleWatcherActive, false);
			} finally {
				rmSync(cacheDir, { recursive: true, force: true });
				rmSync(schedDir, { recursive: true, force: true });
			}
		} finally {
			h.cleanup();
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			if (prevPhase === undefined) delete process.env.PI_STATUSLINE_SHIMMER_PHASE_MS;
			else process.env.PI_STATUSLINE_SHIMMER_PHASE_MS = prevPhase;
			rmSync(isoAgentDir, { recursive: true, force: true });
		}
	});
});
