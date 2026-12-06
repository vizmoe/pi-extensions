import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { Theme, type ThemeBg, type ThemeColor } from "@earendil-works/pi-coding-agent";
import type { Component, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import statuslineExtension from "../extensions/statusline/index.ts";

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

function createHarness(tuiMode: "fullscreen" | "regular") {
	const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
	const terminalWrites: string[] = [];
	const notifications: Array<{ msg: string; level: string }> = [];
	let currentThinking: ThinkingLevel = "high";
	let mountedFooter: FooterComponent | undefined;
	let renderRequests = 0;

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
		addInputListener() {
			return () => {};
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
		cwd: "/tmp/demo-project",
		isProjectTrusted: () => false,
		isIdle: () => true,
		model: {
			provider: "magpie",
			id: "codex/gpt-6.2-astra",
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
			getAvailable: () => [
				{ provider: "magpie", id: "codex/gpt-6.2-astra", reasoning: true, contextWindow: 500_000 },
			],
		},
		sessionManager: {
			getEntries: () => entries,
			getBranch: () => entries,
			getSessionId: () => "sess-int",
			getLeafId: () => "a1",
			getCwd: () => "/tmp/demo-project",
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

	const fakePi = {
		events: {
			on: () => () => {},
			emit: () => {},
		},
		on(event: string, fn: (...args: unknown[]) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
			return () => {};
		},
		registerCommand() {},
		getThinkingLevel: () => currentThinking,
		setThinkingLevel(level: ThinkingLevel) {
			currentThinking = level;
		},
		setModel: async () => true,
	};

	statuslineExtension(fakePi as never);

	const emit = (name: string, event: unknown) => {
		for (const fn of handlers.get(name) ?? []) {
			fn(event, fakeCtx);
		}
	};

	emit("session_start", {});

	return {
		emit,
		getFooter: () => mountedFooter!,
		terminalWrites,
		notifications,
		getThinking: () => currentThinking,
		getRenderRequests: () => renderRequests,
		cleanup: () => emit("session_shutdown", {}),
	};
}

function mouseEv(
	type: TuiMouseEvent["type"],
	x: number,
	y: number,
	extra: Partial<TuiMouseEvent> = {},
): TuiMouseEvent {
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
			// Live streaming context update bumped 120k -> 150k, Row 2 shows live execution T1 streaming + TTFT
			assert.match(liveRow0, /150k\/500k/);
			assert.match(liveRow1, /T1 streaming/);
			assert.match(liveRow1, /\uF251  \d+(?:ms|s) ttft/);

			// Settle run -> Row 2 transitions cleanly back to settled Last Round + TTFT + tok/s
			fs.emit("agent_settled", { type: "agent_settled", aborted: false });

			const initialLines = footer.render(160);
			assert.equal(initialLines.length, 3, "Settled session with telemetry renders 3 stratified rows");
			const row0 = stripVTControlCharacters(initialLines[0]!);
			const row1 = stripVTControlCharacters(initialLines[1]!);
			const row2 = stripVTControlCharacters(initialLines[2]!);
			assert.match(row1, /\uF251  \d+(?:ms|s) ttft/);
			assert.match(row1, /\uF51E  32k  \uF0E6  1r  \$0\.160$/);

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
});
