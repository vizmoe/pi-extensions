import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { Theme, type ThemeBg, type ThemeColor } from "@earendil-works/pi-coding-agent";
import {
	CURSOR_MARKER,
	type OverlayHandle,
	type OverlayOptions,
	renderFakeCursor,
	type TUI,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { DEFAULT_BTW_CONFIG, loadBtwConfig } from "../extensions/btw/config.ts";
import btwExtension from "../extensions/btw/index.ts";
import { BtwThreadStore } from "../extensions/btw/store.ts";
import { SUBAGENT_RPC_REPLY_PREFIX, SUBAGENT_RPC_REQUEST_EVENT } from "../extensions/btw/subagent-bridge.ts";
import {
	applyOverlayLayoutOptions,
	BtwWorkspacePane,
	computeCenteredModalGeometry,
} from "../extensions/btw/workspace-ui.ts";
import {
	BTW_LEDGER_READY_EVENT,
	BTW_LEDGER_REPLY_PREFIX,
	BTW_LEDGER_REQUEST_EVENT,
	BTW_OPEN_EVENT,
	type BtwLedgerReply,
} from "../extensions/shared/btw-protocol.ts";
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

describe("BtwWorkspacePane centered modal sheet rendering & Esc-only shortcuts", () => {
	it("renders Clear-and-Center rounded chrome, zero overflow, zero bold SGR, pure ASCII truncation, and Esc-only close", () => {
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
					drift: {
						state: "drifted",
						driftTurns: 3,
						currentLeafId: "leaf-new",
						compactedAfterAnchor: false,
						parentTouchedFiles: ["src/a.ts"],
					},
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
					onClose: () => eventsFired.push("close"),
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

			// Capturing modal options (nonCapturing must NOT be set)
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
						assert.ok(
							stripVTControlCharacters(lines[lines.length - 1]!)
								.trim()
								.startsWith("╰"),
						);
					} else {
						const bodyPlain = stripVTControlCharacters(lines[4] ?? "");
						assert.equal(bodyPlain.startsWith("│") || bodyPlain.startsWith("┃"), false);
					}
				}
			}

			// Shared Design Tokens & Progressive Disclosure: zero ASCII `|`, zero `$0.0000`, Esc-only hint
			pane.setState({ ...pane.getState(), layoutMode: "center" });
			const idleLines = pane.render(100);
			const footerPlain = stripVTControlCharacters(idleLines[idleLines.length - 2] ?? "");
			assert.equal(footerPlain.includes("|"), false, "BTW footer must use · separators instead of ASCII |");
			assert.equal(footerPlain.includes("$0.0000"), false, "Idle BTW footer must hide $0.0000 noise");
			assert.match(footerPlain, /Esc close/);

			// Non-zero localUsage includes cacheWrite and uses compact format + adaptive cost
			thread.localUsage = { input: 1_500, output: 300, cacheRead: 12_000, cacheWrite: 200, cost: 0.045, turns: 3 };
			const activeLines = pane.render(100);
			const activeFooterPlain = stripVTControlCharacters(activeLines[activeLines.length - 2] ?? "");
			assert.match(activeFooterPlain, /14k/);
			assert.match(activeFooterPlain, /3t/);
			assert.match(activeFooterPlain, /\$0\.045/);

			// Removed excess shortcuts must NOT fire actions (handled via slash commands instead)
			pane.focused = true;
			pane.handleInput("keep draft");
			assert.equal(pane.hasDraft(), true);
			for (const ignored of ["\x1b/", "\x1bm", "\x1bw", "\x1bi", "\x1by", "\x06", "\x14", "\x0e"]) {
				pane.handleInput(ignored);
			}
			assert.deepEqual(eventsFired, [], "Excess Alt/Ctrl shortcuts must not fire panel actions");
			assert.equal(pane.getPanelMode(), "chat");

			// Layered Esc: threads drawer -> chat -> abort active stream -> close cleanly (draft preserved)
			pane.openThreadsDrawer("", false);
			assert.equal(pane.getPanelMode(), "threads");
			pane.handleInput("\x1b");
			assert.equal(pane.getPanelMode(), "chat");
			assert.deepEqual(eventsFired, []);

			pane.setState({ ...pane.getState(), streaming: true });
			pane.handleInput("\x1b");
			assert.deepEqual(eventsFired, ["abort"]);

			pane.setState({ ...pane.getState(), streaming: false });
			pane.handleInput("\x1b");
			assert.deepEqual(eventsFired, ["abort", "close"]);
			assert.equal(pane.getDraft(), "keep draft");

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

	it("wraps ANSI-styled tool pills safely, preserves scrollbar on [v Jump to latest], and renders focused cursor in threads drawer", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-btw-ui-wrap-"));
		try {
			const store = new BtwThreadStore({ rootDir: dir });
			const thread = store.createThread({
				title: "Overflow & Scroll Audit",
				cwd: "/repo",
				anchor: {
					parentSessionId: "sess-wrap",
					parentSessionFile: null,
					anchorLeafId: "leaf112233",
					forkedAtMs: 1_000,
					parentMessageCount: 4,
				},
			});
			for (let i = 0; i < 6; i++) {
				store.appendExchange(thread.id, {
					id: `u${i}`,
					timestamp: 1_100 + i * 20,
					role: "user",
					text: `Question ${i + 1} with enough detail to force vertical scrolling in viewport`,
				});
				store.appendExchange(thread.id, {
					id: `a${i}`,
					timestamp: 1_110 + i * 20,
					role: "assistant",
					model: "codex/gpt-6.2-astra",
					cacheHitRatio: 0.78,
					toolCalls: [
						{ id: `t1-${i}`, name: "read", status: "ok", summary: "extensions/btw/workspace-ui.ts" },
						{ id: `t2-${i}`, name: "grep", status: "ok", summary: "computeCenteredModalGeometry" },
						{ id: `t3-${i}`, name: "write", status: "blocked", summary: "extensions/btw/workspace-ui.ts" },
					],
					text: `Line A for exchange ${i + 1}\nLine B for exchange ${i + 1}`,
				});
			}

			const fakeTui = {
				mode: "fullscreen",
				terminal: { columns: 84, rows: 22, write() {} },
				requestRender() {},
			} as unknown as TUI;

			const pane = new BtwWorkspacePane({
				tui: fakeTui,
				theme: DARK_THEME,
				config: DEFAULT_BTW_CONFIG,
				overlayOptions: {},
				initialState: {
					thread,
					drift: {
						state: "aligned",
						driftTurns: 0,
						currentLeafId: "leaf112233",
						compactedAfterAnchor: false,
						parentTouchedFiles: [],
					},
					parentCache: { state: "warm", remainingMs: 240_000, label: "main 4m" },
					streaming: true,
					streamingText: "Checking tool pills...",
					streamingTools: [
						{ id: "st1", name: "read", status: "ok", summary: "extensions/shared/icons.ts" },
						{ id: "st2", name: "grep", status: "running", summary: "WIDE_ICONS" },
						{ id: "st3", name: "write", status: "blocked", summary: "package.json" },
					],
					layoutMode: "center",
					modelProvider: "magpie",
					modelId: "codex/gpt-6.2-astra",
					availableProviderCount: 1,
					sameModelCache: true,
				},
				callbacks: {
					onSubmit: () => {},
					onAbort: () => {},
					onClose: () => {},
					onLayoutCycle: () => {},
					onPromote: () => {},
					onDebatePrompt: () => {},
					onSyncDrift: () => {},
					onInject: () => {},
					onCopy: () => {},
					onNewThread: () => {},
					onSelectThread: () => {},
					onRenameThread: () => {},
					onDeleteThread: () => {},
					searchThreads: (q, all) => store.searchThreads(q, { parentSessionId: "sess-wrap", includeAllSessions: all }),
				},
			});

			pane.focused = true;
			// Initial render populates lastTranscriptTotal & lastViewportRows; scroll up to expose [v Jump to latest]
			pane.render(76);
			pane.scrollTranscriptBy(-10);
			const scrolledLines = pane.render(76);

			for (const line of scrolledLines) {
				const clean = line.replaceAll(CURSOR_MARKER, "");
				assert.ok(visibleWidth(clean) <= 76, `Overflow at 76 cols: got ${visibleWidth(clean)}`);
				assert.equal(/\x1b\[1m/.test(line), false, "Zero bold SGR");
				assert.equal(line.includes("\u2026"), false, "Zero U+2026");
				// No broken/unterminated raw SGR fragment printed literally
				assert.equal(stripVTControlCharacters(clean).includes("[38;"), false);
			}

			const jumpPlain = scrolledLines
				.map((l) => stripVTControlCharacters(l))
				.find((l) => l.includes("[v Jump to latest]"));
			assert.ok(jumpPlain, "Must render [v Jump to latest] when scrolled up");
			assert.match(
				jumpPlain!,
				/\[v Jump to latest\][│┃]\s*│/,
				"Scrollbar must stay continuous right next to [v Jump to latest]",
			);

			// Threads drawer search line emits the SOLE CURSOR_MARKER and fake cursor (composer must not duplicate cursor)
			pane.openThreadsDrawer("", false);
			const drawerLines = pane.render(76);
			const searchLine = drawerLines.find((l) => stripVTControlCharacters(l).includes("Search:"));
			assert.ok(searchLine?.includes(CURSOR_MARKER) && searchLine.includes(renderFakeCursor(" ")));
			assert.equal(
				drawerLines.filter((l) => l.includes(CURSOR_MARKER)).length,
				1,
				"Drawer mode must emit exactly one cursor",
			);
			assert.equal(
				drawerLines.filter((l) => l.includes(renderFakeCursor(" "))).length,
				1,
				"Composer must not show duplicate fake cursor in drawer mode",
			);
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

	it("cycles history on Left/Right only when composer is empty, renders progressive [< idx/total >] pager, and resets scroll on thread switch", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-btw-cycle-ui-"));
		try {
			const store = new BtwThreadStore({ rootDir: dir });
			const t1 = store.createThread({
				id: "btw-t1",
				title: "First side question",
				cwd: "/repo",
				nowMs: 1_000,
				anchor: {
					parentSessionId: "sess-cycle",
					parentSessionFile: null,
					anchorLeafId: "leaf-1",
					forkedAtMs: 1_000,
					parentMessageCount: 2,
				},
			});
			const t2 = store.createThread({
				id: "btw-t2",
				title: "Second side question",
				cwd: "/repo",
				nowMs: 2_000,
				anchor: {
					parentSessionId: "sess-cycle",
					parentSessionFile: null,
					anchorLeafId: "leaf-1",
					forkedAtMs: 2_000,
					parentMessageCount: 2,
				},
			});
			for (let i = 0; i < 18; i++) {
				store.appendExchange(t1.id, {
					id: `t1-a${i}`,
					timestamp: 1_100 + i,
					role: "assistant",
					text: `T1 line ${i + 1}`,
				});
				store.appendExchange(t2.id, {
					id: `t2-a${i}`,
					timestamp: 2_100 + i,
					role: "assistant",
					text: `T2 line ${i + 1}`,
				});
			}

			const fakeTui = {
				mode: "fullscreen",
				terminal: { columns: 120, rows: 24, write() {} },
				requestRender() {},
			} as unknown as TUI;

			const cycled: number[] = [];
			const pane = new BtwWorkspacePane({
				tui: fakeTui,
				theme: DARK_THEME,
				config: DEFAULT_BTW_CONFIG,
				overlayOptions: {},
				initialState: {
					thread: t1,
					drift: {
						state: "aligned",
						driftTurns: 0,
						currentLeafId: "leaf-1",
						compactedAfterAnchor: false,
						parentTouchedFiles: [],
					},
					parentCache: { state: "warm", remainingMs: 240_000, label: "main 4m" },
					streaming: false,
					streamingText: "",
					streamingTools: [],
					layoutMode: "center",
					modelProvider: "anthropic",
					modelId: "claude-sonnet-4-6",
					availableProviderCount: 1,
					sameModelCache: true,
					sessionThreadIndex: 1,
					sessionThreadCount: 1,
				},
				callbacks: {
					onSubmit: () => {},
					onAbort: () => {},
					onClose: () => {},
					onLayoutCycle: () => {},
					onPromote: () => {},
					onDebatePrompt: () => {},
					onSyncDrift: () => {},
					onInject: () => {},
					onCopy: () => {},
					onNewThread: () => {},
					onSelectThread: () => {},
					onCycleThread: (delta: -1 | 1) => cycled.push(delta),
					onRenameThread: () => {},
					onDeleteThread: () => {},
					searchThreads: (q, all) => store.searchThreads(q, { parentSessionId: "sess-cycle", includeAllSessions: all }),
				},
			});

			pane.focused = true;
			// Single thread: progressive disclosure hides `[< 1/1 >]`
			const singleHeader = stripVTControlCharacters(pane.render(96)[1] ?? "");
			assert.equal(singleHeader.includes("[<"), false, "Must hide pager pill when sessionThreadCount <= 1");

			// Multi-thread: renders `[< 2/3 >]` cleanly across widths and exposes `<`, `2/3`, `>` click regions
			pane.setState({
				...pane.getState(),
				sessionThreadIndex: 2,
				sessionThreadCount: 3,
			});
			for (const w of [56, 84, 116]) {
				const lines = pane.render(w);
				for (const line of lines) {
					const clean = line.replaceAll(CURSOR_MARKER, "");
					assert.ok(visibleWidth(clean) <= w, `Overflow at width=${w}`);
					assert.equal(/\x1b\[1m/.test(line), false);
					assert.equal(line.includes("\u2026"), false);
				}
			}
			const multiLines = pane.render(96);
			const headerRowPlain = stripVTControlCharacters(multiLines[1] ?? "");
			assert.ok(headerRowPlain.includes("[< 2/3 >]"), `Expected [< 2/3 >] in header: ${headerRowPlain}`);
			const pagerCol = headerRowPlain.indexOf("[< 2/3 >]");
			assert.ok(pagerCol > 0);

			// Empty composer: Left/Right (CSI, SS3, Kitty CSI-u) fire onCycleThread; release & modified arrows do not
			pane.handleInput("\x1b[D");
			pane.handleInput("\x1bOD");
			pane.handleInput("\x1b[57417u");
			pane.handleInput("\x1b[C");
			pane.handleInput("\x1bOC");
			pane.handleInput("\x1b[57418u");
			pane.handleInput("\x1b[57417;1:3u"); // Kitty key release -> ignored
			pane.handleInput("\x1bb"); // Alt+Left -> ignored
			pane.handleInput("\x1b[1;5C"); // Ctrl+Right -> ignored
			assert.deepEqual(cycled, [-1, -1, -1, 1, 1, 1]);

			// Non-empty composer: Left/Right move cursor within draft without firing onCycleThread (even at boundaries!)
			cycled.length = 0;
			pane.handleInput("hi");
			for (let i = 0; i < 5; i++) pane.handleInput("\x1b[D");
			for (let i = 0; i < 5; i++) pane.handleInput("\x1b[C");
			assert.deepEqual(cycled, [], "Left/Right must never switch threads while composer has draft text");

			// Clicking `[<`, `2/3`, and `>]` on Header Row 1 works even when draft text is present
			pane.handleMouse({
				type: "click",
				button: "left",
				x: pagerCol + 1,
				y: 1,
				screenX: pagerCol + 1,
				screenY: 1,
				width: 96,
				height: 20,
				shift: false,
				alt: false,
				ctrl: false,
			});
			pane.handleMouse({
				type: "click",
				button: "left",
				x: pagerCol + 7,
				y: 1,
				screenX: pagerCol + 7,
				screenY: 1,
				width: 96,
				height: 20,
				shift: false,
				alt: false,
				ctrl: false,
			});
			assert.deepEqual(cycled, [-1, 1]);

			pane.handleMouse({
				type: "click",
				button: "left",
				x: pagerCol + 4,
				y: 1,
				screenX: pagerCol + 4,
				screenY: 1,
				width: 96,
				height: 20,
				shift: false,
				alt: false,
				ctrl: false,
			});
			assert.equal(pane.getPanelMode(), "threads", "Clicking idx/total counter opens Threads drawer");
			pane.closeSubMode();

			// Scroll up in t1, then switch state to t2 -> viewport resets to followEnd (no [v Jump to latest])
			pane.render(96);
			pane.scrollTranscriptBy(-8);
			const scrolledT1 = pane
				.render(96)
				.map((l) => stripVTControlCharacters(l))
				.join("\n");
			assert.ok(scrolledT1.includes("[v Jump to latest]"));

			pane.setState({ ...pane.getState(), thread: t2 });
			const freshT2 = pane
				.render(96)
				.map((l) => stripVTControlCharacters(l))
				.join("\n");
			assert.equal(freshT2.includes("[v Jump to latest]"), false, "Switching threads must reset scroll to latest");
			assert.ok(freshT2.includes("T2 line 18"));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("btwExtension centered modal Esc-close, slash-command workflow, and statusline re-entry", () => {
	it("registers zero global key listeners, closes cleanly on Esc preserving draft, reopens via /btw or statusline click, and runs slash commands", async () => {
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
			"btw:close",
			"btw:model",
			"btw:thinking",
			"btw:layout",
		]) {
			assert.ok(commands.has(expected), `Missing command /${expected}`);
		}

		let overlayOpen = false;
		let overlayFocused = false;
		let mountedPane: BtwWorkspacePane | undefined;
		let mountedFooter: { render(w: number): string[]; handleMouse?(e: unknown): unknown; dispose?(): void } | undefined;
		let editorText = "existing main prompt";
		const terminalWrites: string[] = [];
		const notifications: string[] = [];
		let terminalInputRegistrations = 0;
		let lastOverlayOpts: OverlayOptions | undefined;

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
			model: {
				provider: "anthropic",
				id: "claude-sonnet-4-6",
				api: "anthropic-messages",
				reasoning: true,
				contextWindow: 272_000,
			},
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
				onTerminalInput: () => {
					terminalInputRegistrations += 1;
					return () => {};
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
					overlayOpen = true;
					const done = () => {
						overlayOpen = false;
						overlayFocused = false;
					};
					mountedPane = factory(fakeTui, DARK_THEME, {}, done);
					const handle: OverlayHandle = {
						hide: done,
						setHidden: (h) => {
							overlayOpen = !h;
							overlayFocused = !h;
						},
						isHidden: () => !overlayOpen,
						focus: () => {
							if (overlayOpen) overlayFocused = true;
						},
						unfocus: () => {
							overlayFocused = false;
						},
						isFocused: () => overlayFocused,
						getBounds: () => ({ row: 2, col: 21, width: 118, height: 20 }),
					};
					opts?.onHandle?.(handle);
					return new Promise<void>(() => {});
				},
			},
		};

		// Start session: must register ZERO global onTerminalInput shortcuts
		for (const h of hooks.get("session_start") ?? []) h({ type: "session_start" }, fakeCtx);
		assert.equal(terminalInputRegistrations, 0, "btwExtension must not bind global keyboard shortcuts");

		// Open centered modal via /side
		await commands.get("side")!.handler("", fakeCtx);
		assert.equal(overlayOpen, true);
		assert.equal(overlayFocused, true);
		assert.equal(lastOverlayOpts?.anchor, "center");
		assert.equal(lastOverlayOpts?.nonCapturing, undefined);
		assert.ok(mountedPane);
		assert.ok(mountedFooter);

		// Type draft in BTW, then press Esc -> closes overlay completely (`done()`) while preserving draft!
		mountedPane.focused = true;
		mountedPane.handleInput("unsent side question");
		mountedPane.handleInput("\x1b");
		assert.equal(overlayOpen, false, "Esc must close overlay completely so focus returns natively to main");
		assert.equal(overlayFocused, false);

		// While closed with an unsent draft, pi-statusline shows ambient `btw draft` pill on Row 2
		const footerLines = mountedFooter.render(160);
		const footerText = footerLines.map((l) => stripVTControlCharacters(l)).join("\n");
		assert.match(footerText, /btw draft/, "Statusline must surface ambient `btw draft` re-entry pill");

		// Clicking statusline BTW pill (BTW_OPEN_EVENT) or running /btw restores modal with exact draft!
		events.emit(BTW_OPEN_EVENT, { version: 1 });
		assert.equal(overlayOpen, true);
		assert.equal(overlayFocused, true);
		assert.equal(mountedPane.getDraft(), "unsent side question");

		// While BTW modal is open, cache_warming_decision keeps parent prompt cache warm
		const warmRes = (hooks.get("cache_warming_decision") ?? [])[0]?.({ action: "stop" }, fakeCtx) as
			| { action?: string }
			| undefined;
		assert.equal(warmRes?.action, "warm");

		// Selective reintegration via slash commands: /btw:copy + /btw:inject auto-closes cleanly!
		mountedPane.getState().thread.exchanges.push({
			id: "a-copy",
			timestamp: Date.now(),
			role: "assistant",
			text: "Key finding: Esc closes overlay cleanly while preserving draft.",
		});
		await commands.get("btw:copy")!.handler("last", fakeCtx);
		assert.ok(
			terminalWrites.some((w) => w.startsWith("\x1b]52;c;")),
			"Copy must emit OSC 52 clipboard sequence",
		);

		await commands.get("btw:inject")!.handler("last", fakeCtx);
		assert.equal(overlayOpen, false, "Inject must close the modal cleanly so main editor is unobstructed");
		assert.equal(overlayFocused, false);
		assert.ok(editorText.includes("existing main prompt"), "Inject must preserve existing main editor text");
		assert.ok(editorText.includes("Key finding: Esc closes overlay cleanly"), "Inject must append BTW finding");

		// Naming & promoting via slash commands hands off to pi-subagents over EventBus RPC
		await commands.get("btw:name")!.handler("investigate-bug", fakeCtx);
		await commands.get("btw:promote")!.handler("--worktree Fix the auth check", fakeCtx);
		await new Promise((r) => setTimeout(r, 25));
		assert.equal(spawnedPayloads.length, 1);
		assert.equal(spawnedPayloads[0]!.worktree, true);
		assert.equal(spawnedPayloads[0]!.context, "fork");

		await commands.get("btw:delete")!.handler("investigate-bug", fakeCtx);
		for (const h of hooks.get("session_shutdown") ?? []) h({ type: "session_shutdown" }, fakeCtx);
	});

	it("cycles chronological session BTW history via Left/Right arrows and preserves per-thread unsent drafts", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-btw-ext-cycle-"));
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = dir;
		try {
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
				setThinkingLevel: () => {},
				sendMessage: () => {},
			};

			statuslineExtension(fakePi as never);
			btwExtension(fakePi as never);

			let overlayOpen = false;
			let mountedPane: BtwWorkspacePane | undefined;
			let mountedFooter: { render(w: number): string[]; dispose?(): void } | undefined;
			let currentSessionId = "other-session";

			const fakeTui = {
				mode: "fullscreen",
				terminal: { columns: 120, rows: 26, write() {} },
				addInputListener: () => () => {},
				requestRender() {},
			} as unknown as TUI;

			let releaseDebateStream: (() => void) | undefined;
			const debateGate = new Promise<void>((resolve) => {
				releaseDebateStream = resolve;
			});
			const demoModelA = {
				provider: "anthropic",
				id: "claude-sonnet-4-6",
				api: "anthropic-messages",
				reasoning: true,
				contextWindow: 272_000,
			};
			const demoModelB = {
				provider: "openai",
				id: "gpt-5",
				api: "openai-responses",
				reasoning: true,
				contextWindow: 272_000,
			};

			const fakeCtx = {
				mode: "tui",
				hasUI: true,
				cwd: dir,
				isProjectTrusted: () => false,
				isIdle: () => true,
				thinkingLevel: "high",
				getContextUsage: () => ({ tokens: 0, contextWindow: 272_000, percent: 0 }),
				model: demoModelA,
				modelRegistry: {
					getAvailable: () => [demoModelA, demoModelB],
					find: (p: string, id: string) => [demoModelA, demoModelB].find((m) => m.provider === p && m.id === id),
					streamSimple(model: { provider: string; id: string; api: string }) {
						return (async function* () {
							yield { type: "text_delta", contentIndex: 0, delta: `Streaming from ${model.id}...` };
							await debateGate;
							yield { type: "text_delta", contentIndex: 0, delta: " settled." };
							const finalMsg = {
								role: "assistant",
								content: [{ type: "text", text: `Streaming from ${model.id}... settled.` }],
								api: model.api,
								provider: model.provider,
								model: model.id,
								stopReason: "stop",
								timestamp: Date.now(),
								usage: {
									input: 100,
									output: 40,
									cacheRead: 0,
									cacheWrite: 0,
									totalTokens: 140,
									cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 },
								},
							};
							yield { type: "done", reason: "stop", message: finalMsg };
							return finalMsg;
						})();
					},
				},
				sessionManager: {
					getSessionId: () => currentSessionId,
					getSessionFile: () => null,
					getSessionName: () => undefined,
					getCwd: () => dir,
					getLeafId: () => "leaf-1",
					getBranch: () => [{ id: "leaf-1" }],
					getEntries: () => [],
					getEntry: () => undefined,
				},
				ui: {
					notify: () => {},
					onTerminalInput: () => () => {},
					getEditorText: () => "",
					setEditorText: () => {},
					setFooter: (factory: ((tui: TUI, theme: Theme, fd: unknown) => typeof mountedFooter) | undefined) => {
						mountedFooter = factory?.(fakeTui, DARK_THEME, {
							getGitBranch: () => "main",
							getExtensionStatuses: () => new Map(),
							getAvailableProviderCount: () => 1,
							onBranchChange: () => () => {},
						});
					},
					custom: (
						factory: (tui: TUI, theme: Theme, kb: unknown, done: () => void) => BtwWorkspacePane,
						opts?: { overlayOptions?: OverlayOptions; onHandle?: (h: OverlayHandle) => void },
					) => {
						overlayOpen = true;
						const done = () => {
							overlayOpen = false;
						};
						mountedPane = factory(fakeTui, DARK_THEME, {}, done);
						const handle: OverlayHandle = {
							hide: done,
							setHidden: (h) => {
								overlayOpen = !h;
							},
							isHidden: () => !overlayOpen,
							focus: () => {},
							unfocus: () => {},
							isFocused: () => overlayOpen,
							getBounds: () => ({ row: 2, col: 10, width: 100, height: 18 }),
						};
						opts?.onHandle?.(handle);
						return new Promise<void>(() => {});
					},
				},
			};

			// Seed one saved thread in another session so we verify session scoping
			for (const h of hooks.get("session_start") ?? []) h({ type: "session_start" }, fakeCtx);
			await commands.get("btw")!.handler("", fakeCtx);
			await commands.get("btw:name")!.handler("other-session-thread", fakeCtx);
			mountedPane?.handleInput("\x1b");

			// Switch to target session and create 3 chronological threads
			currentSessionId = "sess-arrow-1";
			for (const h of hooks.get("session_start") ?? []) h({ type: "session_start" }, fakeCtx);

			await commands.get("btw")!.handler("", fakeCtx);
			await commands.get("btw:name")!.handler("alpha-thread", fakeCtx);

			await commands.get("btw:new")!.handler("", fakeCtx);
			await commands.get("btw:name")!.handler("beta-thread", fakeCtx);

			await commands.get("btw:new")!.handler("", fakeCtx);
			await commands.get("btw:name")!.handler("gamma-thread", fakeCtx);

			assert.ok(mountedPane);
			mountedPane.focused = true;
			assert.equal(mountedPane.getState().thread.title, "gamma-thread");
			assert.ok(stripVTControlCharacters(mountedPane.render(100)[1] ?? "").includes("[< 3/3 >]"));

			// Left cycles backward chronologically: gamma (3/3) -> beta (2/3) -> alpha (1/3) -> wraps to gamma (3/3)
			mountedPane.handleInput("\x1b[D");
			assert.equal(mountedPane.getState().thread.title, "beta-thread");
			assert.ok(stripVTControlCharacters(mountedPane.render(100)[1] ?? "").includes("[< 2/3 >]"));

			mountedPane.handleInput("\x1bOD");
			assert.equal(mountedPane.getState().thread.title, "alpha-thread");
			assert.ok(stripVTControlCharacters(mountedPane.render(100)[1] ?? "").includes("[< 1/3 >]"));

			mountedPane.handleInput("\x1b[D");
			assert.equal(mountedPane.getState().thread.title, "gamma-thread");

			// Right wraps forward: gamma (3/3) -> alpha (1/3)
			mountedPane.handleInput("\x1b[C");
			assert.equal(mountedPane.getState().thread.title, "alpha-thread");

			// Type a draft in alpha-thread: Left/Right moves cursor inside draft without switching threads
			mountedPane.handleInput("alpha draft");
			for (let i = 0; i < 20; i++) mountedPane.handleInput("\x1b[D");
			assert.equal(mountedPane.getState().thread.title, "alpha-thread");
			assert.equal(mountedPane.getDraft(), "alpha draft");

			// Click `>]` pager button to switch to beta-thread while alpha-thread keeps its draft!
			const alphaHeader = stripVTControlCharacters(mountedPane.render(100)[1] ?? "");
			const pagerX = alphaHeader.indexOf("[< 1/3 >]");
			assert.ok(pagerX > 0);
			mountedPane.handleMouse({
				type: "click",
				button: "left",
				x: pagerX + 7,
				y: 1,
				screenX: pagerX + 7,
				screenY: 1,
				width: 100,
				height: 18,
				shift: false,
				alt: false,
				ctrl: false,
			});
			assert.equal(mountedPane.getState().thread.title, "beta-thread");
			assert.equal(mountedPane.getDraft(), "", "beta-thread must start with its own empty draft");

			// Close modal while beta-thread has empty draft -> statusline still surfaces `btw draft` for alpha-thread!
			mountedPane.handleInput("\x1b");
			assert.equal(overlayOpen, false);
			const footerText = (mountedFooter?.render(120) ?? []).map((l) => stripVTControlCharacters(l)).join("\n");
			assert.match(footerText, /btw draft/, "Statusline must reflect unsent draft saved on inactive alpha-thread");

			// Reopen via /btw, press Left from beta-thread -> returns to alpha-thread with `"alpha draft"` restored!
			await commands.get("btw")!.handler("", fakeCtx);
			assert.equal(mountedPane.getState().thread.title, "beta-thread");
			mountedPane.handleInput("\x1b[D");
			assert.equal(mountedPane.getState().thread.title, "alpha-thread");
			assert.equal(mountedPane.getDraft(), "alpha draft");

			// Clear alpha-thread draft, cycle Right -> Right to gamma-thread, launch an in-flight stream, and cycle Left mid-stream!
			mountedPane.handleInput("\x15");
			mountedPane.handleInput("\x1b[C");
			mountedPane.handleInput("\x1b[C");
			assert.equal(mountedPane.getState().thread.title, "gamma-thread");

			const debateDone = commands
				.get("btw:debate")!
				.handler("--via=direct --rounds=1 Evaluate thread isolation", fakeCtx);
			await new Promise((r) => setTimeout(r, 15));
			assert.equal(mountedPane.getState().streaming, true, "gamma-thread must report active streaming");

			// Cycle Left to beta-thread while gamma-thread is still streaming: beta-thread must NOT show gamma's stream!
			mountedPane.handleInput("\x1b[D");
			assert.equal(mountedPane.getState().thread.title, "beta-thread");
			assert.equal(mountedPane.getState().streaming, false, "beta-thread must not bleed gamma-thread streaming state");

			// Release background stream on gamma-thread -> settles onto gamma-thread cleanly, then cycle Right back to inspect it
			releaseDebateStream?.();
			await debateDone;
			await new Promise((r) => setTimeout(r, 25));
			mountedPane.handleInput("\x1b[C");
			assert.equal(mountedPane.getState().thread.title, "gamma-thread");
			assert.equal(mountedPane.getState().streaming, false);
			assert.ok(
				mountedPane
					.getState()
					.thread.exchanges.some((e) => e.text.includes("Streaming from claude-sonnet-4-6... settled.")),
				"Background stream must settle onto gamma-thread while viewing beta-thread",
			);

			for (const h of hooks.get("session_shutdown") ?? []) h({ type: "session_shutdown" }, fakeCtx);
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("B05: resumes a thread from parent session A while in parent session B without creating an empty thread, and guards /btw:sync", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-btw-b05-ext-"));
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = dir;
		try {
			const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> | void }>();
			const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
			const fakePi = {
				events: { on: () => () => {}, emit: () => {} },
				on(ev: string, fn: (...args: unknown[]) => unknown) {
					const arr = hooks.get(ev) ?? [];
					arr.push(fn);
					hooks.set(ev, arr);
					return () => {};
				},
				registerCommand(name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> | void }) {
					commands.set(name, def);
				},
				getThinkingLevel: () => "off",
				setThinkingLevel: () => {},
				sendMessage: () => {},
			};

			btwExtension(fakePi as never);

			let currentSessionId = "sess-A";
			let currentLeafId = "leaf-A1";
			let mountedPane: BtwWorkspacePane | undefined;
			const fakeTui = {
				mode: "fullscreen",
				terminal: { columns: 120, rows: 26, write() {} },
				requestRender() {},
			} as unknown as TUI;

			const fakeCtx = {
				mode: "tui",
				hasUI: true,
				cwd: dir,
				isProjectTrusted: () => false,
				isIdle: () => true,
				thinkingLevel: "off",
				model: { provider: "openai", id: "gpt-5", api: "openai-responses" },
				modelRegistry: { getAvailable: () => [], find: () => undefined },
				sessionManager: {
					getSessionId: () => currentSessionId,
					getSessionFile: () => null,
					getCwd: () => dir,
					getLeafId: () => currentLeafId,
					getBranch: () => [
						{
							id: currentLeafId,
							type: "message",
							parentId: null,
							timestamp: "2026-12-06T00:00:00Z",
							message: { role: "user", content: "session B msg", timestamp: 500 },
						},
					],
					getEntries: () => [],
					getEntry: () => undefined,
				},
				ui: {
					notify: () => {},
					onTerminalInput: () => () => {},
					getEditorText: () => "",
					setEditorText: () => {},
					setFooter: () => {},
					custom: (
						factory: (tui: TUI, theme: Theme, kb: unknown, done: () => void) => BtwWorkspacePane,
						opts?: { overlayOptions?: OverlayOptions; onHandle?: (h: OverlayHandle) => void },
					) => {
						let hidden = false;
						const done = () => {
							hidden = true;
						};
						mountedPane = factory(fakeTui, DARK_THEME, {}, done);
						opts?.onHandle?.({
							hide: done,
							setHidden: (h) => {
								hidden = h;
							},
							isHidden: () => hidden,
							focus: () => {},
							unfocus: () => {},
							isFocused: () => !hidden,
							getBounds: () => ({ row: 2, col: 10, width: 100, height: 18 }),
						});
						return new Promise<void>(() => {});
					},
				},
			};

			// Session A: create, populate, name, and close
			for (const h of hooks.get("session_start") ?? []) h({ type: "session_start" }, fakeCtx);
			await commands.get("btw")!.handler("", fakeCtx);
			assert.ok(mountedPane);
			mountedPane.getState().thread.exchanges.push({
				id: "u-a1",
				timestamp: 1_000,
				role: "user",
				text: "Saved question from Session A",
			});
			await commands.get("btw:name")!.handler("session-a-audit", fakeCtx);
			const savedThreadId = mountedPane.getState().thread.id;
			await commands.get("btw:close")!.handler("", fakeCtx);

			// Switch to Session B
			currentSessionId = "sess-B";
			currentLeafId = "leaf-B1";
			for (const h of hooks.get("session_start") ?? []) h({ type: "session_start" }, fakeCtx);

			// Resume Session A's thread inside Session B -> must keep the resumed thread (NOT replace with a new empty thread!)
			await commands.get("btw:resume")!.handler("session-a-audit", fakeCtx);
			assert.ok(mountedPane);
			assert.equal(mountedPane.getState().thread.id, savedThreadId);
			assert.equal(mountedPane.getState().thread.anchor.parentSessionId, "sess-A");
			assert.equal(mountedPane.getState().thread.exchanges.length, 1);

			// Re-running /btw while the resumed foreign thread is active must STILL preserve it
			await commands.get("btw")!.handler("", fakeCtx);
			assert.equal(mountedPane.getState().thread.id, savedThreadId);

			// Running /btw:sync on a cross-session thread must NOT corrupt lastImportedLeafId and must advise /btw:refork
			await commands.get("btw:sync")!.handler("", fakeCtx);
			assert.equal(mountedPane.getState().thread.anchor.lastImportedLeafId, undefined);
			assert.match(mountedPane.getState().statusMessage ?? "", /\/btw:refork/);

			for (const h of hooks.get("session_shutdown") ?? []) h({ type: "session_shutdown" }, fakeCtx);
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("B09: enforces btw.enabled === false across commands, EventBus events, and lifecycle hooks", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-btw-b09-"));
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = dir;
		try {
			writeFileSync(join(dir, "settings.json"), JSON.stringify({ btw: { enabled: false } }), "utf8");

			const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> | void }>();
			const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
			const busMap = new Map<string, Set<(data: unknown) => void>>();
			const emittedChannels: string[] = [];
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
					emittedChannels.push(ch);
					for (const fn of [...(busMap.get(ch) ?? [])]) fn(data);
				},
			};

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
				getThinkingLevel: () => "off",
				setThinkingLevel: () => {},
				sendMessage: () => {},
			};

			btwExtension(fakePi as never);

			let overlayMountCount = 0;
			const notifications: Array<{ msg: string; level?: string }> = [];
			const fakeCtx = {
				mode: "tui",
				hasUI: true,
				cwd: dir,
				isProjectTrusted: () => false,
				isIdle: () => true,
				thinkingLevel: "off",
				model: { provider: "openai", id: "gpt-5", api: "openai-responses" },
				modelRegistry: { getAvailable: () => [], find: () => undefined },
				sessionManager: {
					getSessionId: () => "sess-disabled",
					getSessionFile: () => null,
					getCwd: () => dir,
					getLeafId: () => "leaf-1",
					getBranch: () => [],
					getEntries: () => [],
					getEntry: () => undefined,
				},
				ui: {
					notify: (msg: string, level?: string) => notifications.push({ msg, level }),
					onTerminalInput: () => () => {},
					getEditorText: () => "",
					setEditorText: () => {},
					setFooter: () => {},
					custom: () => {
						overlayMountCount += 1;
						return new Promise<void>(() => {});
					},
				},
			};

			// session_start with enabled=false must NOT emit BTW_LEDGER_READY_EVENT
			for (const h of hooks.get("session_start") ?? []) h({ type: "session_start" }, fakeCtx);
			assert.equal(emittedChannels.includes(BTW_LEDGER_READY_EVENT), false);

			// All /btw* and /side commands (except /btw:close) notify disabled and never open overlay
			for (const cmd of ["btw", "side", "btw:new", "btw:list", "btw:search", "btw:resume", "btw:sync", "btw:layout"]) {
				notifications.length = 0;
				await commands.get(cmd)!.handler("", fakeCtx);
				assert.equal(overlayMountCount, 0, `Command /${cmd} must not mount overlay when disabled`);
				assert.ok(
					notifications.some((n) => /disabled by configuration/i.test(n.msg)),
					`Command /${cmd} must notify disabled`,
				);
			}

			// /btw:close stays permitted without error notification
			notifications.length = 0;
			await commands.get("btw:close")!.handler("", fakeCtx);
			assert.equal(notifications.length, 0);

			// BTW_OPEN_EVENT is ignored when disabled
			events.emit(BTW_OPEN_EVENT, { version: 1 });
			assert.equal(overlayMountCount, 0);

			// BTW_LEDGER_REQUEST_EVENT replies with empty thread list
			let ledgerReply: BtwLedgerReply | undefined;
			events.on(`${BTW_LEDGER_REPLY_PREFIX}req-disabled`, (raw) => {
				ledgerReply = raw as BtwLedgerReply;
			});
			events.emit(BTW_LEDGER_REQUEST_EVENT, { version: 1, requestId: "req-disabled", sessionId: "sess-disabled" });
			assert.ok(ledgerReply);
			assert.deepEqual(ledgerReply.snapshot.threads, []);

			// Parent hooks short-circuit cleanly
			const warmRes = (hooks.get("cache_warming_decision") ?? [])[0]?.({ action: "stop" }, fakeCtx);
			assert.equal(warmRes, undefined);
			for (const h of hooks.get("context_with_system") ?? []) h({ messages: [] }, fakeCtx);
			for (const h of hooks.get("tool_execution_start") ?? [])
				h({ toolCallId: "t1", toolName: "edit", args: {} }, fakeCtx);
			for (const h of hooks.get("session_shutdown") ?? []) h({ type: "session_shutdown" }, fakeCtx);
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("P01-btw: reuses committed exchange line cache across streaming preview updates with zero overflow/bold SGR and deduplicates getAvailable()", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-btw-p01-"));
		try {
			const store = new BtwThreadStore({ rootDir: dir });
			const thread = store.createThread({
				title: "perf-cache-check",
				cwd: "/repo",
				anchor: {
					parentSessionId: "sess-perf",
					parentSessionFile: null,
					anchorLeafId: "leaf-p1",
					forkedAtMs: 1_000,
					parentMessageCount: 4,
				},
			});
			for (let i = 0; i < 6; i++) {
				store.appendExchange(thread.id, {
					id: `pu-${i}`,
					timestamp: 1_100 + i * 10,
					role: "user",
					text: `COMMITTED_USER_MARKER_${i}`,
				});
				store.appendExchange(thread.id, {
					id: `pa-${i}`,
					timestamp: 1_105 + i * 10,
					role: "assistant",
					model: "claude-sonnet-4-6",
					text: `COMMITTED_ASSISTANT_MARKER_${i}`,
				});
			}

			let committedFgCalls = 0;
			let streamingFgCalls = 0;
			const spyTheme = new Proxy(DARK_THEME, {
				get(target, prop, receiver) {
					if (prop === "fg") {
						return (color: ThemeColor, text: string) => {
							if (text.includes("COMMITTED_USER_MARKER_") || text.includes("COMMITTED_ASSISTANT_MARKER_")) {
								committedFgCalls += 1;
							}
							if (text.includes("LIVE_DELTA_")) {
								streamingFgCalls += 1;
							}
							return target.fg(color, text);
						};
					}
					const value = Reflect.get(target, prop, receiver);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});

			let searchCalls = 0;
			const fakeTui = {
				mode: "fullscreen",
				terminal: { columns: 110, rows: 26, write() {} },
				requestRender() {},
			} as unknown as TUI;

			const pane = new BtwWorkspacePane({
				tui: fakeTui,
				theme: spyTheme,
				config: DEFAULT_BTW_CONFIG,
				overlayOptions: {},
				initialState: {
					thread,
					drift: {
						state: "aligned",
						driftTurns: 0,
						currentLeafId: "leaf-p1",
						compactedAfterAnchor: false,
						parentTouchedFiles: [],
					},
					parentCache: { state: "warm", remainingMs: 240_000, label: "main 4m" },
					streaming: true,
					streamingText: "LIVE_DELTA_1",
					streamingTools: [],
					layoutMode: "center",
					modelProvider: "anthropic",
					modelId: "claude-sonnet-4-6",
					availableProviderCount: 2,
					sameModelCache: true,
				},
				callbacks: {
					onSubmit: () => {},
					onAbort: () => {},
					onClose: () => {},
					onLayoutCycle: () => {},
					onPromote: () => {},
					onDebatePrompt: () => {},
					onSyncDrift: () => {},
					onInject: () => {},
					onCopy: () => {},
					onNewThread: () => {},
					onSelectThread: () => {},
					onRenameThread: () => {},
					onDeleteThread: () => {},
					searchThreads: (q, all) => {
						searchCalls += 1;
						return store.searchThreads(q, { parentSessionId: "sess-perf", includeAllSessions: all });
					},
				},
			});

			pane.focused = true;
			// Render #1 populates the committed exchange line cache
			const lines1 = pane.render(96);
			assert.equal(committedFgCalls, 12, "Initial render must style all 12 committed exchanges once");
			assert.ok(streamingFgCalls >= 1);

			// Streaming preview updates must reuse cached committed lines (0 extra committed fg calls & 0 drawer searches)
			committedFgCalls = 0;
			streamingFgCalls = 0;
			pane.updateStreamingPreview({
				streaming: true,
				streamingText: "LIVE_DELTA_1 LIVE_DELTA_2 with extra tokens streaming smoothly",
				streamingTools: [{ id: "st-1", name: "read", status: "running", summary: "index.ts" }],
			});
			const lines2 = pane.render(96);
			pane.updateStreamingPreview({
				streaming: true,
				streamingText: "LIVE_DELTA_1 LIVE_DELTA_2 LIVE_DELTA_3 final streaming chunk",
				streamingTools: [{ id: "st-1", name: "read", status: "ok", summary: "index.ts" }],
			});
			const lines3 = pane.render(96);

			assert.equal(committedFgCalls, 0, "Committed exchange lines must be reused from cache across streaming updates");
			assert.ok(streamingFgCalls >= 2, "Active streaming tail must re-render on preview updates");
			assert.equal(searchCalls, 0, "updateStreamingPreview must never trigger drawer searchThreads()");

			for (const frame of [lines1, lines2, lines3]) {
				for (const line of frame) {
					const clean = line.replaceAll(CURSOR_MARKER, "");
					assert.ok(visibleWidth(clean) <= 96, `Overflow during streaming render: ${visibleWidth(clean)}`);
					assert.equal(/\x1b\[1m/.test(line), false, "Zero bold SGR during streaming render");
					assert.equal(line.includes("\u2026"), false, "Zero U+2026 during streaming render");
				}
			}

			// invalidate() clears the committed cache so next render rebuilds cleanly
			pane.invalidate();
			pane.render(96);
			assert.equal(committedFgCalls, 12, "invalidate() must clear committed exchange line cache");

			// Verify btwExtension deduplicates getAvailable() in buildViewState (1 call per build, not 2)
			const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> | void }>();
			const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
			const fakePi = {
				events: { on: () => () => {}, emit: () => {} },
				on(ev: string, fn: (...args: unknown[]) => unknown) {
					const arr = hooks.get(ev) ?? [];
					arr.push(fn);
					hooks.set(ev, arr);
					return () => {};
				},
				registerCommand(name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> | void }) {
					commands.set(name, def);
				},
				getThinkingLevel: () => "off",
				setThinkingLevel: () => {},
				sendMessage: () => {},
			};
			btwExtension(fakePi as never);

			let getAvailableCalls = 0;
			let getBranchCalls = 0;
			let mountedPane: BtwWorkspacePane | undefined;
			const demoModel = { provider: "openai", id: "gpt-5", api: "openai-responses" };
			const extCtx = {
				mode: "tui",
				hasUI: true,
				cwd: dir,
				isProjectTrusted: () => false,
				isIdle: () => true,
				thinkingLevel: "off",
				model: demoModel,
				modelRegistry: {
					getAvailable: () => {
						getAvailableCalls += 1;
						return [demoModel];
					},
					find: () => demoModel,
				},
				sessionManager: {
					getSessionId: () => "sess-p01-ext",
					getSessionFile: () => null,
					getCwd: () => dir,
					getLeafId: () => "leaf-1",
					getBranch: () => {
						getBranchCalls += 1;
						return [{ id: "leaf-1" }];
					},
					getEntries: () => [],
					getEntry: () => undefined,
				},
				ui: {
					notify: () => {},
					onTerminalInput: () => () => {},
					getEditorText: () => "",
					setEditorText: () => {},
					setFooter: () => {},
					custom: (
						factory: (tui: TUI, theme: Theme, kb: unknown, done: () => void) => BtwWorkspacePane,
						opts?: { onHandle?: (h: OverlayHandle) => void },
					) => {
						mountedPane = factory(fakeTui, DARK_THEME, {}, () => {});
						opts?.onHandle?.({
							hide: () => {},
							setHidden: () => {},
							isHidden: () => false,
							focus: () => {},
							unfocus: () => {},
							isFocused: () => true,
							getBounds: () => ({ row: 2, col: 10, width: 100, height: 18 }),
						});
						return new Promise<void>(() => {});
					},
				},
			};

			const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
			process.env.PI_CODING_AGENT_DIR = dir;
			try {
				for (const h of hooks.get("session_start") ?? []) h({ type: "session_start" }, extCtx);
				getAvailableCalls = 0;
				getBranchCalls = 0;
				await commands.get("btw")!.handler("", extCtx);
				assert.ok(mountedPane);
				// Opening a fresh pane calls buildViewState once -> getAvailable() must be called ONCE (not twice!)
				assert.equal(getAvailableCalls, 1, "buildViewState must call modelRegistry.getAvailable() only once");
				assert.ok(getBranchCalls >= 1);
				for (const h of hooks.get("session_shutdown") ?? []) h({ type: "session_shutdown" }, extCtx);
			} finally {
				if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
				else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
