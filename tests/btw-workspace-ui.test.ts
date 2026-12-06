import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { Theme, type ThemeBg, type ThemeColor } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, type OverlayHandle, type OverlayOptions, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { DEFAULT_BTW_CONFIG, loadBtwConfig } from "../extensions/btw/config.ts";
import btwExtension from "../extensions/btw/index.ts";
import { SUBAGENT_RPC_REPLY_PREFIX, SUBAGENT_RPC_REQUEST_EVENT } from "../extensions/btw/subagent-bridge.ts";
import { BtwThreadStore } from "../extensions/btw/store.ts";
import {
	applyOverlayLayoutOptions,
	BtwWorkspacePane,
	computeCenteredModalGeometry,
} from "../extensions/btw/workspace-ui.ts";
import { BTW_OPEN_EVENT } from "../extensions/shared/btw-protocol.ts";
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

describe("BtwWorkspacePane centered modal sheet rendering & interaction", () => {
	it("renders Clear-and-Center rounded chrome, zero overflow, zero bold SGR, pure ASCII truncation, and capturing modal options", () => {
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
				terminal: { columns: 160, rows: 30, write() {} },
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
					layoutMode: "center",
					modelProvider: "anthropic",
					modelId: "claude-sonnet-4-6",
					availableProviderCount: 2,
					sameModelCache: true,
				},
				callbacks: {
					onSubmit: (t) => eventsFired.push(`submit:${t}`),
					onAbort: () => eventsFired.push("abort"),
					onMinimize: () => eventsFired.push("minimize"),
					onLayoutCycle: () => eventsFired.push("layout"),
					onPromote: () => eventsFired.push("promote"),
					onDebatePrompt: () => eventsFired.push("debate"),
					onSyncDrift: () => eventsFired.push("sync"),
					onInject: () => eventsFired.push("inject"),
					onCopy: () => eventsFired.push("copy"),
					onNewThread: () => eventsFired.push("new"),
					onSelectThread: (id) => eventsFired.push(`select:${id}`),
					onRenameThread: (id, name) => eventsFired.push(`rename:${id}:${name}`),
					onDeleteThread: (id) => eventsFired.push(`delete:${id}`),
					searchThreads: (q, all) => store.searchThreads(q, { parentSessionId: "sess-1", includeAllSessions: all }),
				},
			});

			// Responsive geometry: clamps reading measure at <=118 cols on wide screens & clears bottom dock
			const wideGeo = computeCenteredModalGeometry(160, 30);
			assert.equal(wideGeo.width, 118);
			assert.ok(wideGeo.height >= 16 && wideGeo.height <= 22);
			assert.equal(wideGeo.marginX, 3);
			assert.equal(wideGeo.marginTop, 2);
			assert.equal(wideGeo.marginBottom, 6);

			const narrowGeo = computeCenteredModalGeometry(80, 20);
			assert.ok(narrowGeo.width >= 60 && narrowGeo.width <= 76);
			assert.ok(narrowGeo.height >= 12 && narrowGeo.height <= 16);

			// Capturing modal options (nonCapturing must NOT be set!)
			applyOverlayLayoutOptions(overlayOptions, "center", 160, 30);
			assert.equal(overlayOptions.anchor, "center");
			assert.equal(overlayOptions.width, 118);
			assert.equal(overlayOptions.nonCapturing, undefined);

			applyOverlayLayoutOptions(overlayOptions, "full", 160, 30);
			assert.equal(overlayOptions.anchor, "top-left");
			assert.equal(overlayOptions.width, "100%");
			assert.equal(overlayOptions.nonCapturing, undefined);

			for (const mode of ["center", "full"] as const) {
				pane.setState({ ...pane.getState(), layoutMode: mode });
				for (const width of [56, 84, 116]) {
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

					if (mode === "center") {
						assert.ok(stripVTControlCharacters(lines[0]!).trim().startsWith("╭"));
						assert.ok(stripVTControlCharacters(lines[lines.length - 1]!).trim().startsWith("╰"));
					} else {
						const bodyPlain = stripVTControlCharacters(lines[4] ?? "");
						assert.equal(bodyPlain.startsWith("│") || bodyPlain.startsWith("┃"), false);
					}
				}
			}

			// Shared Design Tokens & Progressive Disclosure: zero ASCII `|`, zero `$0.0000` on idle footer
			pane.setState({ ...pane.getState(), layoutMode: "center" });
			const idleLines = pane.render(100);
			const footerPlain = stripVTControlCharacters(idleLines[idleLines.length - 2] ?? "");
			assert.equal(footerPlain.includes("|"), false, "BTW footer must use · separators instead of ASCII |");
			assert.equal(footerPlain.includes("$0.0000"), false, "Idle BTW footer must hide $0.0000 noise");

			// Non-zero localUsage includes cacheWrite and uses compact format + adaptive cost
			thread.localUsage = { input: 1_500, output: 300, cacheRead: 12_000, cacheWrite: 200, cost: 0.045, turns: 3 };
			const activeLines = pane.render(100);
			const activeFooterPlain = stripVTControlCharacters(activeLines[activeLines.length - 2] ?? "");
			assert.match(activeFooterPlain, /14k/);
			assert.match(activeFooterPlain, /3t/);
			assert.match(activeFooterPlain, /\$0\.045/);

			// Layered Escape Dismissal: search -> chat, streaming -> abort, idle -> minimize (draft preserved!)
			pane.focused = true;
			pane.handleInput("keep draft");
			assert.equal(pane.hasDraft(), true);
			pane.handleInput("\x06"); // Ctrl+F opens transcript search
			assert.equal(pane.getPanelMode(), "search");
			pane.handleInput("\x1b"); // Esc closes search, does NOT minimize
			assert.equal(pane.getPanelMode(), "chat");
			assert.equal(eventsFired.length, 0);

			pane.setState({ ...pane.getState(), streaming: true });
			pane.handleInput("\x1b"); // Esc while streaming aborts instead of minimizing
			assert.deepEqual(eventsFired, ["abort"]);
			pane.handleInput("\x1b/"); // Alt+/ minimizes even while streaming in background
			assert.deepEqual(eventsFired, ["abort", "minimize"]);

			pane.setState({ ...pane.getState(), streaming: false });
			pane.handleInput("\x1b"); // Esc when idle minimizes while preserving draft
			assert.deepEqual(eventsFired, ["abort", "minimize", "minimize"]);
			assert.equal(pane.getDraft(), "keep draft");

			// Alt+I triggers inject, Alt+Y triggers copy, Alt+M cycles center/full
			pane.handleInput("\x1bi");
			pane.handleInput("\x1by");
			pane.handleInput("\x1bm");
			assert.deepEqual(eventsFired.slice(-3), ["inject", "copy", "layout"]);

			// Enter submits draft cleanly
			pane.handleInput("\r");
			assert.equal(eventsFired[eventsFired.length - 1], "submit:keep draft");
			assert.equal(pane.hasDraft(), false);

			// Wheel inside modal scrolls BTW without stealing focus
			const wheelRes = pane.handleMouse({
				type: "wheel",
				button: "none",
				x: 10,
				y: 6,
				screenX: 30,
				screenY: 10,
				width: 100,
				height: 22,
				shift: false,
				alt: false,
				ctrl: false,
				wheelDelta: -3,
			});
			assert.equal(wheelRes?.handled, true);
			assert.equal(wheelRes?.focus, undefined);
			assert.ok(renderCount > 0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("migrates legacy split/float defaultLayout configs cleanly to center", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-btw-cfg-"));
		try {
			const cfg = loadBtwConfig(dir, false, dir);
			assert.equal(cfg.defaultLayout, "center");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("btwExtension centered modal lifecycle, deterministic focus return, and statusline re-entry", () => {
	it("minimizes via setHidden(true) on Alt+/ and /btw:inject, preserves draft, copies via OSC 52, and reopens on statusline BTW click", async () => {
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
			getThinkingLevel: () => "max",
			setThinkingLevel: () => {},
			sendMessage: () => {},
		};

		statuslineExtension(fakePi as never);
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
			"btw:copy",
			"btw:model",
			"btw:thinking",
			"btw:layout",
		]) {
			assert.ok(commands.has(expected), `Missing command /${expected}`);
		}

		let overlayFocused = false;
		let overlayHidden = false;
		let mountedPane: BtwWorkspacePane | undefined;
		let mountedFooter: { render(w: number): string[]; handleMouse?(e: unknown): unknown; dispose?(): void } | undefined;
		let editorText = "existing main prompt";
		const terminalWrites: string[] = [];
		const notifications: string[] = [];
		let terminalInputListener: ((data: string) => { consume?: boolean } | undefined) | undefined;
		let lastOverlayOpts: OverlayOptions | undefined;

		// Faithfully mirror Pi TuiBase setHidden(true) clearing focus back to main editor
		const fakeHandle: OverlayHandle = {
			hide: () => {
				overlayHidden = true;
				overlayFocused = false;
			},
			setHidden: (h) => {
				overlayHidden = h;
				if (h) overlayFocused = false;
				else overlayFocused = true;
			},
			isHidden: () => overlayHidden,
			focus: () => {
				if (!overlayHidden) overlayFocused = true;
			},
			unfocus: () => {
				overlayFocused = false;
			},
			isFocused: () => overlayFocused,
			getBounds: () => ({ row: 3, col: 22, width: 116, height: 22 }),
		};

		const fakeTui = {
			mode: "fullscreen",
			terminal: {
				columns: 160,
				rows: 28,
				write(chunk: string) {
					terminalWrites.push(chunk);
				},
			},
			addInputListener: () => () => {},
			requestRender() {},
		} as unknown as TUI;

		const fakeCtx = {
			mode: "tui",
			hasUI: true,
			cwd: "/tmp/demo",
			isProjectTrusted: () => false,
			isIdle: () => true,
			thinkingLevel: "max",
			getContextUsage: () => ({ tokens: 0, contextWindow: 272_000, percent: 0 }),
			model: { provider: "anthropic", id: "claude-sonnet-4-6", api: "anthropic-messages", reasoning: true, contextWindow: 272_000 },
			modelRegistry: { getAvailable: () => [], find: () => undefined },
			sessionManager: {
				getSessionId: () => "sess-modal-1",
				getSessionFile: () => "/tmp/sess-modal-1.jsonl",
				getSessionName: () => undefined,
				getCwd: () => "/tmp/demo",
				getLeafId: () => "leaf-1",
				getBranch: () => [{ id: "leaf-1" }],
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
				setFooter: (factory: ((tui: TUI, theme: Theme, fd: unknown) => typeof mountedFooter) | undefined) => {
					mountedFooter = factory?.(fakeTui, DARK_THEME, {
						getGitBranch: () => "feat/pi-btw",
						getExtensionStatuses: () => new Map(),
						getAvailableProviderCount: () => 2,
						onBranchChange: () => () => {},
					});
				},
				custom: (
					factory: (tui: TUI, theme: Theme, kb: unknown, done: () => void) => BtwWorkspacePane,
					opts?: { overlayOptions?: OverlayOptions; onHandle?: (h: OverlayHandle) => void },
				) => {
					lastOverlayOpts = opts?.overlayOptions;
					mountedPane = factory(fakeTui, DARK_THEME, {}, () => {});
					opts?.onHandle?.(fakeHandle);
					return new Promise<void>(() => {});
				},
			},
		};

		// Start session + open centered modal via /side
		for (const h of hooks.get("session_start") ?? []) h({ type: "session_start" }, fakeCtx);
		await commands.get("side")!.handler("", fakeCtx);
		assert.equal(overlayHidden, false);
		assert.equal(overlayFocused, true);
		assert.equal(lastOverlayOpts?.anchor, "center");
		assert.equal(lastOverlayOpts?.nonCapturing, undefined);
		assert.ok(mountedPane);
		assert.ok(mountedFooter);

		// Type draft in BTW, then press Alt+/ -> minimizes via setHidden(true) & returns focus cleanly to main!
		mountedPane.focused = true;
		mountedPane.handleInput("unsent side question");
		assert.ok(terminalInputListener);
		const toggleHide = terminalInputListener("\x1b/");
		assert.equal(toggleHide?.consume, true);
		assert.equal(overlayHidden, true, "Alt+/ must minimize the centered modal via setHidden(true)");
		assert.equal(overlayFocused, false, "Minimizing must deterministically return focus to main editor");
		assert.equal(mountedPane.getDraft(), "unsent side question", "Draft must survive minimization");

		// While minimized with an unsent draft, pi-statusline renders full 160-col footer with ambient `btw draft` pill!
		const footerLines = mountedFooter.render(160);
		const footerText = footerLines.map((l) => stripVTControlCharacters(l)).join("\n");
		assert.match(footerText, /btw draft/, "Statusline must surface ambient `btw draft` re-entry pill while minimized");
		assert.ok(footerLines.every((l) => visibleWidth(l) <= 160));

		// Emitting BTW_OPEN_EVENT (as statusline click does) restores modal & preserves draft!
		events.emit(BTW_OPEN_EVENT, { version: 1 });
		assert.equal(overlayHidden, false, "Statusline BTW click must restore centered modal");
		assert.equal(overlayFocused, true);
		assert.equal(mountedPane.getDraft(), "unsent side question");

		// While BTW modal is visible, cache_warming_decision keeps parent prompt cache warm
		const warmRes = (hooks.get("cache_warming_decision") ?? [])[0]?.({ action: "stop" }, fakeCtx) as { action?: string } | undefined;
		assert.equal(warmRes?.action, "warm");

		// Seed an assistant exchange and test selective reintegration: /btw:copy + /btw:inject auto-minimizes!
		mountedPane.getState().thread.exchanges.push({
			id: "a-copy",
			timestamp: Date.now(),
			role: "assistant",
			text: "Key finding: use setHidden(true) for clean focus return.",
		});
		await commands.get("btw:copy")!.handler("last", fakeCtx);
		assert.ok(terminalWrites.some((w) => w.startsWith("\x1b]52;c;")), "Copy must emit OSC 52 clipboard sequence");

		await commands.get("btw:inject")!.handler("last", fakeCtx);
		assert.equal(overlayHidden, true, "Inject must auto-minimize the modal so main editor is unobstructed");
		assert.equal(overlayFocused, false);
		assert.ok(editorText.includes("existing main prompt"), "Inject must preserve existing main editor text");
		assert.ok(editorText.includes("Key finding: use setHidden(true)"), "Inject must append BTW finding");

		// Naming & promoting hands off to pi-subagents over EventBus RPC
		await commands.get("btw:name")!.handler("investigate-bug", fakeCtx);
		await commands.get("btw:promote")!.handler("--worktree Fix the auth check", fakeCtx);
		await new Promise((r) => setTimeout(r, 25));
		assert.equal(spawnedPayloads.length, 1);
		assert.equal(spawnedPayloads[0]!.worktree, true);
		assert.equal(spawnedPayloads[0]!.context, "fork");

		await commands.get("btw:delete")!.handler("investigate-bug", fakeCtx);
		for (const h of hooks.get("session_shutdown") ?? []) h({ type: "session_shutdown" }, fakeCtx);
	});
});
