import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { Theme, type ThemeBg, type ThemeColor } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, type OverlayHandle, type OverlayOptions, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { DEFAULT_BTW_CONFIG } from "../extensions/btw/config.ts";
import btwExtension from "../extensions/btw/index.ts";
import { SUBAGENT_RPC_REPLY_PREFIX, SUBAGENT_RPC_REQUEST_EVENT } from "../extensions/btw/subagent-bridge.ts";
import { BtwThreadStore } from "../extensions/btw/store.ts";
import { applyOverlayLayoutOptions, BtwWorkspacePane, resolveEffectiveLayout } from "../extensions/btw/workspace-ui.ts";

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

describe("BtwWorkspacePane fullscreen dual-workspace rendering & interaction", () => {
	it("renders zero overflow, zero bold SGR, pure ASCII truncation, hardware CURSOR_MARKER on focus, and borderless full mode", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-btw-ui-"));
		try {
			const store = new BtwThreadStore({ rootDir: dir });
			const thread = store.createThread({
				title: "prefix-cache-audit-very-long-title-for-truncation",
				cwd: "/repo",
				anchor: {
					parentSessionId: "sess-1",
					parentSessionFile: null,
					anchorLeafId: "leaf998877",
					forkedAtMs: 1_000,
					parentMessageCount: 10,
				},
			});
			thread.lastCacheHitRatio = 0.94;
			store.appendExchange(thread.id, { id: "u1", timestamp: 1_100, role: "user", text: "Why did cache miss happen?" });
			store.appendExchange(thread.id, {
				id: "a1",
				timestamp: 1_200,
				role: "assistant",
				model: "claude-sonnet-4-6",
				cacheHitRatio: 0.94,
				toolCalls: [
					{ id: "t1", name: "read", status: "ok", summary: "auth.ts" },
					{ id: "t2", name: "edit", status: "blocked", summary: "auth.ts" },
				],
				text: "Because tool definitions changed before the messages prefix.\nKeep tools identical and enforce read-only at tool_call.",
			});

			let renderCount = 0;
			const fakeTui = {
				mode: "fullscreen",
				terminal: { columns: 140, rows: 32, write() {} },
				requestRender() {
					renderCount += 1;
				},
			} as unknown as TUI;

			const overlayOptions: OverlayOptions = {};
			const eventsFired: string[] = [];
			const pane = new BtwWorkspacePane({
				tui: fakeTui,
				theme: DARK_THEME,
				config: DEFAULT_BTW_CONFIG,
				overlayOptions,
				initialState: {
					thread,
					drift: { state: "drifted", driftTurns: 3, currentLeafId: "leaf-new", compactedAfterAnchor: false, parentTouchedFiles: ["src/a.ts"] },
					parentCache: { state: "warm", remainingMs: 240_000, label: "main 4m" },
					streaming: false,
					streamingText: "",
					streamingTools: [],
					layoutMode: "split",
					splitWidthPercent: 46,
					modelLabel: "anthropic/claude-sonnet-4-6",
					sameModelCache: true,
				},
				callbacks: {
					onSubmit: (t) => eventsFired.push(`submit:${t}`),
					onAbort: () => eventsFired.push("abort"),
					onClose: () => eventsFired.push("close"),
					onFocusToggle: () => eventsFired.push("focus"),
					onLayoutCycle: () => eventsFired.push("layout"),
					onPromote: () => eventsFired.push("promote"),
					onDebatePrompt: () => eventsFired.push("debate"),
					onSyncDrift: () => eventsFired.push("sync"),
					onInject: () => eventsFired.push("inject"),
					onNewThread: () => eventsFired.push("new"),
					onSelectThread: (id) => eventsFired.push(`select:${id}`),
					onRenameThread: (id, name) => eventsFired.push(`rename:${id}:${name}`),
					onDeleteThread: (id) => eventsFired.push(`delete:${id}`),
					searchThreads: (q, all) => store.searchThreads(q, { parentSessionId: "sess-1", includeAllSessions: all }),
				},
			});

			for (const mode of ["split", "full", "float"] as const) {
				pane.setState({ ...pane.getState(), layoutMode: mode });
				for (const width of [48, 64, 120]) {
					pane.focused = true;
					const lines = pane.render(width);
					assert.ok(lines.length >= 10);
					let cursorCount = 0;
					for (const line of lines) {
						if (line.includes(CURSOR_MARKER)) cursorCount += 1;
						const cleanForWidth = line.replaceAll(CURSOR_MARKER, "");
						assert.ok(
							visibleWidth(cleanForWidth) <= width,
							`Overflow in mode=${mode} width=${width}: got ${visibleWidth(cleanForWidth)}`,
						);
						assert.equal(/\x1b\[1m/.test(line), false, "Must never emit bold SGR codes");
						assert.equal(line.includes("\u2026"), false, "Must use pure ASCII ... instead of U+2026");
					}
					assert.equal(cursorCount, 1, `Focused composer must emit exactly one CURSOR_MARKER (mode=${mode})`);

					// Full mode drops left/right side border glyphs so Shift+drag selection is clean
					if (mode === "full") {
						const bodyPlain = stripVTControlCharacters(lines[4] ?? "");
						assert.equal(bodyPlain.startsWith("│") || bodyPlain.startsWith("┃"), false);
					}
				}
			}

			// Unfocused composer emits ZERO CURSOR_MARKER (leaves hardware cursor on main editor)
			pane.focused = false;
			const unfocusedLines = pane.render(64);
			assert.equal(unfocusedLines.some((l) => l.includes(CURSOR_MARKER)), false);

			// Narrow terminal automatically falls back split -> float
			assert.equal(resolveEffectiveLayout("split", 84, 100), "float");
			assert.equal(resolveEffectiveLayout("split", 120, 100), "split");
			applyOverlayLayoutOptions(overlayOptions, "split", 46, 140, 100);
			assert.equal(overlayOptions.anchor, "top-right");
			assert.equal(overlayOptions.width, "46%");
			assert.equal(overlayOptions.nonCapturing, true);

			// Wheel event scrolls BTW without stealing keyboard focus (no `focus: true`)
			pane.setState({ ...pane.getState(), layoutMode: "split" });
			pane.render(64);
			const wheelRes = pane.handleMouse({
				type: "wheel",
				button: "none",
				x: 10,
				y: 6,
				screenX: 86,
				screenY: 6,
				width: 64,
				height: 32,
				shift: false,
				alt: false,
				ctrl: false,
				wheelDelta: -3,
			});
			assert.equal(wheelRes?.handled, true);
			assert.equal(wheelRes?.focus, undefined);

			// Dragging left divider (x === 0) resizes splitWidthPercent smoothly
			const pressDiv = pane.handleMouse({
				type: "press",
				button: "left",
				x: 0,
				y: 10,
				screenX: 76,
				screenY: 10,
				width: 64,
				height: 32,
				shift: false,
				alt: false,
				ctrl: false,
			});
			assert.equal(pressDiv?.capture, true);
			pane.handleMouse({
				type: "drag",
				button: "left",
				x: 0,
				y: 10,
				screenX: 56,
				screenY: 10,
				width: 64,
				height: 32,
				shift: false,
				alt: false,
				ctrl: false,
			});
			pane.handleMouse({
				type: "release",
				button: "left",
				x: 0,
				y: 10,
				screenX: 56,
				screenY: 10,
				width: 64,
				height: 32,
				shift: false,
				alt: false,
				ctrl: false,
			});
			assert.equal(pane.getState().splitWidthPercent, 60);

			// Typing + Enter submits through composer
			pane.focused = true;
			pane.handleInput("hello world");
			pane.handleInput("\r");
			assert.deepEqual(eventsFired, ["submit:hello world"]);
			assert.ok(renderCount > 0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("btwExtension end-to-end command and hook wiring", () => {
	it("registers /btw, /side, lifecycle commands, Alt+/ focus toggle, cache warming keepalive, and promotion RPC", async () => {
		const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> | void }>();
		const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
		const busMap = new Map<string, Set<(data: unknown) => void>>();
		const events = {
			on(ch: string, fn: (data: unknown) => void) {
				let s = busMap.get(ch);
				if (!s) {
					s = new Set();
					busMap.set(ch, s);
				}
				s.add(fn);
				return () => s?.delete(fn);
			},
			emit(ch: string, data: unknown) {
				for (const fn of [...(busMap.get(ch) ?? [])]) fn(data);
			},
		};

		// Mock pi-subagents RPC responder
		const spawnedPayloads: Array<Record<string, unknown>> = [];
		events.on(SUBAGENT_RPC_REQUEST_EVENT, (raw) => {
			const req = raw as { requestId: string; method: string; params?: Record<string, unknown> };
			const replyCh = `${SUBAGENT_RPC_REPLY_PREFIX}${req.requestId}`;
			if (req.method === "ping") {
				events.emit(replyCh, { version: 1, requestId: req.requestId, success: true, data: { version: 1 } });
			} else if (req.method === "spawn") {
				spawnedPayloads.push(req.params ?? {});
				events.emit(replyCh, {
					version: 1,
					requestId: req.requestId,
					success: true,
					data: { text: "ok", details: { runId: "sub-999" } },
				});
			}
		});

		const fakePi = {
			events,
			on(ev: string, fn: (...args: unknown[]) => unknown) {
				const arr = hooks.get(ev) ?? [];
				arr.push(fn);
				hooks.set(ev, arr);
				return () => {};
			},
			registerCommand(name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> | void }) {
				commands.set(name, def);
			},
			getThinkingLevel: () => "high",
			sendMessage: () => {},
		};

		btwExtension(fakePi as never);

		for (const expected of [
			"btw",
			"side",
			"btw:new",
			"btw:name",
			"btw:save",
			"btw:list",
			"btw:search",
			"btw:resume",
			"btw:delete",
			"btw:promote",
			"btw:debate",
			"btw:sync",
			"btw:refork",
			"btw:inject",
			"btw:model",
			"btw:thinking",
			"btw:layout",
		]) {
			assert.ok(commands.has(expected), `Missing command /${expected}`);
		}

		let overlayFocused = false;
		let overlayHidden = false;
		let editorText = "";
		const notifications: string[] = [];
		let terminalInputListener: ((data: string) => { consume?: boolean } | undefined) | undefined;

		const fakeHandle: OverlayHandle = {
			hide: () => {},
			setHidden: (h) => {
				overlayHidden = h;
			},
			isHidden: () => overlayHidden,
			focus: () => {
				overlayFocused = true;
			},
			unfocus: () => {
				overlayFocused = false;
			},
			isFocused: () => overlayFocused,
			getBounds: () => ({ row: 0, col: 70, width: 70, height: 32 }),
		};

		const fakeTui = {
			mode: "fullscreen",
			terminal: { columns: 140, rows: 32, write() {} },
			requestRender() {},
		} as unknown as TUI;

		const fakeCtx = {
			mode: "tui",
			hasUI: true,
			cwd: "/repo",
			isProjectTrusted: () => false,
			thinkingLevel: "high",
			model: { provider: "anthropic", id: "claude-sonnet-4-6", api: "anthropic-messages" },
			modelRegistry: {
				getAvailable: () => [],
				find: () => undefined,
			},
			sessionManager: {
				getSessionId: () => "sess-e2e-1",
				getSessionFile: () => "/tmp/sess-e2e-1.jsonl",
				getCwd: () => "/repo",
				getLeafId: () => "leaf-1",
				getBranch: () => [],
				getEntries: () => [],
				getEntry: () => undefined,
			},
			ui: {
				notify: (msg: string) => notifications.push(msg),
				onTerminalInput: (fn: (data: string) => { consume?: boolean } | undefined) => {
					terminalInputListener = fn;
					return () => {
						terminalInputListener = undefined;
					};
				},
				getEditorText: () => editorText,
				setEditorText: (v: string) => {
					editorText = v;
				},
				custom: (
					factory: (tui: TUI, theme: Theme, kb: unknown, done: () => void) => unknown,
					opts?: { onHandle?: (h: OverlayHandle) => void },
				) => {
					factory(fakeTui, DARK_THEME, {}, () => {});
					opts?.onHandle?.(fakeHandle);
					return new Promise<void>(() => {});
				},
			},
		};

		// Start session + open via /side alias
		for (const h of hooks.get("session_start") ?? []) h({ type: "session_start" }, fakeCtx);
		await commands.get("side")!.handler("", fakeCtx);
		assert.equal(overlayFocused, true);

		// Alt+/ toggles focus back to main editor without closing overlay
		assert.ok(terminalInputListener);
		const toggleRes = terminalInputListener("\x1b/");
		assert.equal(toggleRes?.consume, true);
		assert.equal(overlayFocused, false);

		// While BTW pane is open, cache_warming_decision keeps parent cache warm
		const warmRes = (hooks.get("cache_warming_decision") ?? [])[0]?.({ action: "stop" }, fakeCtx) as { action?: string } | undefined;
		assert.equal(warmRes?.action, "warm");

		// Naming & promoting hands off to pi-subagents over EventBus RPC
		await commands.get("btw:name")!.handler("investigate-bug", fakeCtx);
		await commands.get("btw:promote")!.handler("--worktree Fix the auth check", fakeCtx);
		// Let async promotion microtasks settle
		await new Promise((r) => setTimeout(r, 25));
		assert.equal(spawnedPayloads.length, 1);
		assert.equal(spawnedPayloads[0]!.worktree, true);
		assert.equal(spawnedPayloads[0]!.context, "fork");

		// Cleanup created test thread
		await commands.get("btw:delete")!.handler("investigate-bug", fakeCtx);
		for (const h of hooks.get("session_shutdown") ?? []) h({ type: "session_shutdown" }, fakeCtx);
	});
});
