import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { Theme, type ThemeBg, type ThemeColor } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { DEFAULT_CONFIG } from "../extensions/statusline/config.ts";
import {
	balanceTone,
	bankedResetTone,
	cacheHitTone,
	costTone,
	ICONS,
	iconGap,
	isWideIcon,
	outputRateTone,
	paintTone,
	quotaResetTone,
	subagentElapsedTone,
	ttftTone,
} from "../extensions/statusline/icons.ts";
import {
	findHitBox,
	hitBoxKey,
	renderModelShimmer,
	renderStatusline,
	renderStatuslineWithLayout,
	subagentUsesDifferentModel,
} from "../extensions/statusline/layout.ts";
import type { FooterInteractionState, LayoutMode, StatusSnapshot } from "../extensions/statusline/types.ts";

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

const NOW = Date.parse("2026-12-05T18:18:00Z");
const DEMO_REPO_ROOT = join(homedir(), "workspace", "pi-extensions");
const DEMO_WT_ROOT = join(homedir(), "workspace", ".worktrees", "pi-extensions", "fix-auth");

const RICH_SNAPSHOT: StatusSnapshot = {
	nowMs: NOW,
	cwd: DEMO_REPO_ROOT,
	model: {
		provider: "magpie",
		id: "codex/gpt-6.2-astra",
		reasoning: true,
		thinkingLevel: "max",
		availableProviderCount: 2,
	},
	context: {
		tokens: 473_000,
		contextWindow: 500_000,
		percent: 94.7,
	},
	fastMode: {
		supported: true,
		enabled: true,
		source: "magpie",
	},
	quota: {
		source: "magpie",
		providerId: "codex",
		providerLabel: "codex",
		plan: "prolite",
		windows: [
			{
				label: "7d",
				usedPercent: 88,
				remainingPercent: 12,
				resetsAtMs: NOW + (4 * 24 + 13) * 3_600_000,
				usingCredits: true,
			},
		],
		balance: "39k",
		resetCards: 2,
		resetCardExpiresAtMs: NOW + (7 * 24 + 1) * 3_600_000,
		updatedAtMs: NOW,
	},
	outputRate: {
		tokensPerSecond: 68.4,
		outputTokens: 451,
		durationMs: 6_593,
		modelId: "codex/gpt-6.2-astra",
	},
	ttft: {
		ttftMs: 420,
		stallCount: 0,
		stallDurationMs: 0,
		modelId: "codex/gpt-6.2-astra",
	},
	lastRound: {
		input: 18_297,
		output: 451,
		cacheRead: 21_248,
		cacheWrite: 0,
		cost: 0.287,
		responses: 3,
		outcome: "completed",
	},
	sessionTotal: {
		input: 124_000,
		output: 18_400,
		cacheRead: 1_260_000,
		cacheWrite: 0,
		totalTokens: 1_402_400,
		cost: 3.42,
		subagentRuns: 2,
		subagentTokens: 142_000,
		subagentCost: 0.14,
		userRounds: 4,
	},
	git: {
		isRepo: true,
		scanned: true,
		repoRoot: DEMO_REPO_ROOT,
		branch: "main",
		detached: false,
		isWorktree: false,
		worktreeLocked: false,
		linkedWorktreeCount: 0,
		staged: 2,
		unstaged: 3,
		untracked: 1,
		conflicted: 0,
		ahead: 1,
		behind: 0,
		hasUpstream: true,
	},
	subagents: {
		activeCount: 2,
		attentionCount: 0,
		items: [
			{
				id: "run-1",
				agent: "scout",
				label: "review-auth",
				task: "Audit OAuth token refresh and session boundaries",
				currentTool: "read",
				currentToolArgs: "src/auth.ts",
				state: "running",
				startedAtMs: NOW - 18_000,
				source: "events",
			},
			{
				id: "run-2",
				agent: "reviewer",
				phase: "audit",
				task: "Check worktree concurrency and watcher races",
				progressText: "Found 2 lock ordering issues",
				state: "running",
				startedAtMs: NOW - 42_000,
				source: "events",
			},
		],
	},
	extensionStatuses: [],
};

describe("responsive multi-line statusline layout", () => {
	it("never exceeds terminal width across all layout modes and extreme narrow widths", () => {
		const modes: LayoutMode[] = ["auto", "compact", "balanced", "detailed"];
		const widths = [200, 140, 110, 90, 78, 64, 52, 40, 28];

		for (const mode of modes) {
			const cfg = {
				...DEFAULT_CONFIG,
				layout: mode,
				maxLines: mode === "compact" ? 1 : mode === "balanced" ? 2 : 3,
			};
			const maxAllowed =
				mode === "compact"
					? 1
					: cfg.maxLines + Math.min(cfg.subagents.maxVisible, RICH_SNAPSHOT.subagents.items.length);
			for (const w of widths) {
				const lines = renderStatusline(DARK_THEME, RICH_SNAPSHOT, cfg, w);
				assert.ok(lines.length >= 1 && lines.length <= maxAllowed, `mode=${mode} width=${w} lines=${lines.length}`);
				for (const line of lines) {
					const vw = visibleWidth(line);
					assert.ok(
						vw <= w,
						`Overflow at mode=${mode} width=${w}: visibleWidth=${vw} line=${stripVTControlCharacters(line)}`,
					);
				}
			}
		}
	});

	it("displays stratified 3-row layout (Control, dedicated Telemetry with TTFT, Workspace) + dynamic subagent rows by default, and auto-collapses Row 2 when fresh", () => {
		const lines = renderStatusline(DARK_THEME, RICH_SNAPSHOT, DEFAULT_CONFIG, 182);
		assert.equal(lines.length, 5); // 3 base lines (Control, Telemetry, Workspace) + 2 active subagent task rows
		// No abrupt bold ANSI codes anywhere
		for (const line of lines) {
			assert.equal(/\x1b\[1m/.test(line), false, "Should not mix bold SGR codes");
		}
		const line1 = stripVTControlCharacters(lines[0]!);
		const line2 = stripVTControlCharacters(lines[1]!);
		const line3 = stripVTControlCharacters(lines[2]!);
		const line4 = stripVTControlCharacters(lines[3]!);
		const line5 = stripVTControlCharacters(lines[4]!);

		// Row 1 (Control & Capacity): model · thinking · context · fastMode on Left, full quota on Right
		assert.match(line1, /\uF2DB {2}codex\/gpt-6\.2-astra/);
		assert.match(line1, /\uF135 {2}max/);
		assert.match(line1, /\uF1C0 {2}473k\/500k \(94\.7%\)/);
		assert.doesNotMatch(line1, /\uF066/); // default auto-compact indicator removed
		assert.match(line1, /· \u{F0241} {2}/u); // filled lightning Fast Mode indicator (no text)
		assert.doesNotMatch(line1, /\bfast\b/i);
		assert.ok(
			lines[0]!.includes(paintTone(DARK_THEME, "amber", "\u{F0241}")),
			"Active Fast Mode uses amber filled lightning icon",
		);
		assert.match(line1, /\uF0E4 {2}codex 7d [▏▎▍▌▋▊▉█]░+ 12% \uF021 {2}4d13h/);
		assert.match(line1, /\uF0D6 {2}39k\b/);
		assert.doesNotMatch(line1, /credits/i);
		assert.match(line1, /\uF19C {2}2 \(7d1h\)/);

		// Row 2 (Dedicated Telemetry & Spend): lastRound (with inline R4 · right of history icon + narrow FA arrows + 3t turns) · ttft · tok/s on Left, sessionTotal on Right
		assert.match(line2, /\uF1DA {2}R4 · \uF062 18k \uF063 451 \uF1B2 {2}21k \$0\.287 3t/);
		assert.match(line2, /\uF251 {2}420ms ttft/);
		assert.match(line2, /\uF0E7 {2}68\.4 tok\/s/);
		assert.match(line2, /\uF51E {2}1\.4M {2}\$3\.42$/);
		const idxIcon = line2.indexOf("\uF1DA");
		const idxRounds = line2.indexOf("R4");
		const idxLast = line2.indexOf("$0.287");
		const idxTtft = line2.indexOf("420ms ttft");
		const idxTps = line2.indexOf("68.4 tok/s");
		const idxTotal = line2.indexOf("$3.42");
		assert.ok(
			idxIcon < idxRounds && idxRounds < idxLast && idxLast < idxTtft && idxTtft < idxTps && idxTps < idxTotal,
			"Row 2 left telemetry (history -> R4 -> lastRound -> ttft -> tok/s) -> right session total",
		);

		// Row 3 (Workspace): dir · git
		assert.match(line3, /\uF07C {2}~\/workspace\/pi-extensions/);
		assert.match(line3, /\uE725 main/);
		assert.match(line3, /\uF457 {2}2/); // staged icon + 2
		assert.match(line3, /\uF459 {2}3/); // unstaged icon + 3
		assert.match(line3, /\uF128 1/); // untracked icon + 1
		assert.match(line3, /\uF062 1/); // ahead icon + 1

		// Row 4 & 5: dedicated per-subagent task rows
		assert.match(line4, /\uEE0D {2}scout \(review-auth\) · Audit OAuth token refresh.* \uF0AD {2}read src\/auth\.ts/);
		assert.match(line4, /\uF017 {2}18s$/);
		assert.match(
			line5,
			/\uEE0D {2}reviewer \[audit\] · Check worktree concurrency.* \uF075 {2}Found 2 lock ordering issues/,
		);
		assert.match(line5, /\uF017 {2}42s$/);

		// Fresh idle session (no telemetry yet) auto-collapses Row 2 cleanly to strictly 2 lines
		const freshIdle: StatusSnapshot = {
			...RICH_SNAPSHOT,
			lastRound: undefined,
			ttft: undefined,
			outputRate: undefined,
			sessionTotal: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: 0,
				subagentRuns: 0,
				subagentTokens: 0,
				subagentCost: 0,
			},
			subagents: { activeCount: 0, attentionCount: 0, items: [] },
		};
		assert.equal(renderStatusline(DARK_THEME, freshIdle, DEFAULT_CONFIG, 160).length, 2);

		// Explicit `balanced` mode packs telemetry back into 2 base lines (+ 2 subagent rows = 4 lines)
		const balancedLines = renderStatusline(
			DARK_THEME,
			RICH_SNAPSHOT,
			{ ...DEFAULT_CONFIG, layout: "balanced", maxLines: 2 },
			196,
		);
		assert.equal(balancedLines.length, 4);
		const balLine1 = stripVTControlCharacters(balancedLines[0]!);
		assert.ok(balLine1.includes("$0.287") && balLine1.includes("$3.42") && balLine1.includes("12%"));
	});

	it("preserves critical segments, folder icon, and per-task subagent actions when squeezed to 52 cols", () => {
		const lines = renderStatusline(DARK_THEME, RICH_SNAPSHOT, DEFAULT_CONFIG, 52);
		const plain = lines.map((l) => stripVTControlCharacters(l)).join("\n");

		assert.match(plain, /gpt-6\.2-astra/);
		assert.match(plain, /94\.7%/);
		assert.match(plain, /12%/);
		assert.match(plain, /main/);
		assert.match(plain, /scout/); // task row preserved even at 52 cols
		assert.match(plain, /\uF07C/); // folder icon kept even in narrow view
	});

	it("caps subagent task rows at maxVisible (3) with +N overflow, stays 3 lines with telemetry when idle, and renders retained completion badges", () => {
		// Idle with telemetry -> strictly 3 base lines (0 subagent rows)
		const idleSnap: StatusSnapshot = {
			...RICH_SNAPSHOT,
			subagents: { activeCount: 0, attentionCount: 0, items: [] },
		};
		assert.equal(renderStatusline(DARK_THEME, idleSnap, DEFAULT_CONFIG, 140).length, 3);

		// 5 tasks -> renders top 3 rows with `+2/5` on row 3 (index 5)
		const busySnap: StatusSnapshot = {
			...RICH_SNAPSHOT,
			subagents: {
				activeCount: 3,
				attentionCount: 1,
				items: [
					{
						id: "a1",
						agent: "tester",
						stepIndex: 2,
						stepTotal: 3,
						task: "Run integration test suite",
						state: "attention",
						statusNote: "bash waiting 2m",
						startedAtMs: NOW - 134_000,
						source: "events",
					},
					{
						id: "a2",
						agent: "scout",
						label: "review-auth",
						task: "Audit OAuth boundaries",
						currentTool: "read",
						currentToolArgs: "src/auth.ts",
						state: "running",
						startedAtMs: NOW - 18_000,
						source: "events",
					},
					{
						id: "a3",
						agent: "worker",
						task: "Refactor config parser",
						state: "completed",
						startedAtMs: NOW - 45_000,
						endedAtMs: NOW - 5_000,
						expiresAtMs: NOW + 25_000,
						source: "events",
					},
					{
						id: "a4",
						agent: "docs",
						task: "Update README",
						state: "queued",
						startedAtMs: NOW - 2_000,
						source: "events",
					},
					{
						id: "a5",
						agent: "linter",
						task: "Check formatting",
						state: "failed",
						statusNote: "exit 1",
						startedAtMs: NOW - 30_000,
						endedAtMs: NOW - 10_000,
						expiresAtMs: NOW + 20_000,
						source: "events",
					},
				],
			},
		};

		const lines = renderStatusline(DARK_THEME, busySnap, DEFAULT_CONFIG, 160);
		assert.equal(lines.length, 6); // 3 base + 3 capped task rows
		const row1 = stripVTControlCharacters(lines[3]!);
		const row2 = stripVTControlCharacters(lines[4]!);
		const row3 = stripVTControlCharacters(lines[5]!);

		assert.match(row1, /\uEE0D {2}\uF071 {2}tester \(2\/3\).*bash waiting 2m/);
		assert.match(row2, /\uEE0D {2}scout \(review-auth\).*\uF0AD {2}read src\/auth\.ts/);
		assert.match(row3, /\uEE0D {2}\uF00C {2}worker · Refactor config parser/);
		assert.match(row3, /\uF017 {2}40s · \+2\/5 \(1 queue, 1 fail\)$/);

		// Mid-width degrades overflow rollup cleanly to `+2/5`, narrow to `+2`
		const midRow3 = stripVTControlCharacters(renderStatusline(DARK_THEME, busySnap, DEFAULT_CONFIG, 88)[5]!);
		assert.match(midRow3, /\uF017 {2}40s · \+2\/5$/);
		const tinyRow3 = stripVTControlCharacters(renderStatusline(DARK_THEME, busySnap, DEFAULT_CONFIG, 60)[5]!);
		assert.match(tinyRow3, /\uF017 {2}40s · \+2$/);

		// Compact 1-line mode keeps strictly 1 row with inline summary
		const compactLines = renderStatusline(
			DARK_THEME,
			busySnap,
			{ ...DEFAULT_CONFIG, layout: "compact", maxLines: 1 },
			140,
		);
		assert.equal(compactLines.length, 1);
		assert.ok(visibleWidth(compactLines[0]!) <= 140);
		assert.match(stripVTControlCharacters(compactLines[0]!), /\uEE0D {2}3/);
	});

	it("supports quota used% mode cleanly", () => {
		const cfg = { ...DEFAULT_CONFIG, quota: { ...DEFAULT_CONFIG.quota, display: "used" as const } };
		const lines = renderStatusline(DARK_THEME, RICH_SNAPSHOT, cfg, 140);
		const plain = stripVTControlCharacters(lines[0]!);
		assert.match(plain, /88%/);
	});

	it("renders distinct colored Nerd Font icons for all 7 thinking effort levels", () => {
		const expected: Array<[NonNullable<StatusSnapshot["model"]>["thinkingLevel"], string, string]> = [
			["off", "\uF1DB", "off"],
			["minimal", "\uF10C", "min"],
			["low", "\uF192", "low"],
			["medium", "\uF042", "med"],
			["high", "\uF0EB", "high"],
			["xhigh", "\uF06D", "xhi"],
			["max", "\uF135", "max"],
		];
		for (const [level, icon, label] of expected) {
			const snap: StatusSnapshot = {
				...RICH_SNAPSHOT,
				model: { ...RICH_SNAPSHOT.model!, thinkingLevel: level },
			};
			const plain = stripVTControlCharacters(renderStatusline(DARK_THEME, snap, DEFAULT_CONFIG, 180)[0]!);
			const expectedPair = `${icon}${iconGap(icon)}${label}`;
			assert.ok(plain.includes(expectedPair), `Expected "${expectedPair}" in "${plain}"`);
		}
		assert.equal(isWideIcon(ICONS.thinkingMax), true);
		assert.equal(isWideIcon(ICONS.thinkingHigh), false);
		assert.equal(iconGap(ICONS.folder), "  ");
		assert.equal(iconGap(ICONS.branch), " ");
	});

	it("pads trailing wide icons before module separators so glyphs never touch the dot", () => {
		const streamingSnap: StatusSnapshot = {
			...RICH_SNAPSHOT,
			lastRound: { ...RICH_SNAPSHOT.lastRound!, outcome: "running" },
		};
		// Row 2 has lastRound (ending with wide spinner) · ttft · tok/s
		const line2 = stripVTControlCharacters(renderStatusline(DARK_THEME, streamingSnap, DEFAULT_CONFIG, 184)[1]!);
		assert.match(line2, /\uF110 {2}· /);
	});

	it("applies exact semantic text color rules for banked reset expiration, speed, spend, cache hit, quota reset, and balance", () => {
		const H = 3_600_000;
		const D = 24 * H;

		// Banked reset expiration boundaries: >7d blue, >48h..<=7d amber, >0..<=48h red, <=0 dim
		assert.equal(bankedResetTone(NOW + 7 * D + 1, NOW), "mdLink");
		assert.equal(bankedResetTone(NOW + 7 * D, NOW), "amber");
		assert.equal(bankedResetTone(NOW + 48 * H + 1, NOW), "amber");
		assert.equal(bankedResetTone(NOW + 48 * H, NOW), "error");
		assert.equal(bankedResetTone(NOW + 1, NOW), "error");
		assert.equal(bankedResetTone(NOW, NOW), "dim");

		// Verify rendered ANSI color actually switches between blue / amber / red on banked resets
		const renderWithExpiry = (deltaMs: number) =>
			renderStatusline(
				DARK_THEME,
				{
					...RICH_SNAPSHOT,
					quota: { ...RICH_SNAPSHOT.quota!, resetCardExpiresAtMs: NOW + deltaMs },
				},
				DEFAULT_CONFIG,
				180,
			)[0]!;

		const blueLine = renderWithExpiry(8 * D);
		const amberLine = renderWithExpiry(5 * D);
		const redLine = renderWithExpiry(24 * H);
		assert.ok(blueLine.includes(paintTone(DARK_THEME, "mdLink", "\uF19C  2 (8d)")));
		assert.ok(amberLine.includes(paintTone(DARK_THEME, "amber", "\uF19C  2 (5d)")));
		assert.ok(redLine.includes(paintTone(DARK_THEME, "error", "\uF19C  2 (1d)")));

		// Other semantic text tones
		assert.equal(outputRateTone(80), "success");
		assert.equal(outputRateTone(30), "text");
		assert.equal(outputRateTone(10), "amber");

		assert.equal(ttftTone(420), "success");
		assert.equal(ttftTone(2_200), "text");
		assert.equal(ttftTone(5_500), "amber");
		assert.equal(ttftTone(12_000), "error");

		assert.equal(costTone(0.05, "round"), "text");
		assert.equal(costTone(0.35, "round"), "amber");
		assert.equal(costTone(1.2, "round"), "error");
		assert.equal(costTone(0.5, "session"), "text");
		assert.equal(costTone(3.4, "session"), "amber");
		assert.equal(costTone(12.5, "session"), "error");

		assert.equal(cacheHitTone(8000, 2000, 0), "success");
		assert.equal(cacheHitTone(4000, 6000, 0), "syntaxVariable");
		assert.equal(cacheHitTone(1000, 9000, 0), "muted");

		assert.equal(quotaResetTone(80, NOW + 5 * D, NOW), "dim");
		assert.equal(quotaResetTone(10, NOW + 1 * H, NOW), "success");
		assert.equal(quotaResetTone(10, NOW + 12 * H, NOW), "amber");
		assert.equal(quotaResetTone(10, NOW + 3 * D, NOW), "error");

		assert.equal(balanceTone("$1.50"), "error");
		assert.equal(balanceTone("$8.00"), "amber");
		assert.equal(balanceTone("$25.00"), "success");
		assert.equal(balanceTone("¥174.96"), "success");
		assert.equal(balanceTone("39k"), "text");
		assert.equal(balanceTone("800"), "amber");
		assert.equal(balanceTone("80"), "error");

		assert.equal(subagentElapsedTone(NOW - 30_000, NOW), "dim");
		assert.equal(subagentElapsedTone(NOW - 120_000, NOW), "muted");
		assert.equal(subagentElapsedTone(NOW - 400_000, NOW), "amber");
	});

	it("renders multi-member Magpie routing group peers at wide widths and collapses cleanly when narrow", () => {
		const groupSnap: StatusSnapshot = {
			...RICH_SNAPSHOT,
			model: { ...RICH_SNAPSHOT.model!, id: "group/auto-deepseek-flash" },
			lastRound: undefined,
			outputRate: undefined,
			sessionTotal: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: 0,
				subagentRuns: 0,
				subagentTokens: 0,
				subagentCost: 0,
			},
			quota: {
				source: "magpie",
				providerId: "opencode-go",
				providerLabel: "opencode-go",
				viaLastServed: true,
				windows: [
					{ label: "5h", usedPercent: 0, remainingPercent: 100 },
					{ label: "7d", usedPercent: 7, remainingPercent: 93, resetsAtMs: NOW + 26 * 3_600_000 },
				],
				updatedAtMs: NOW,
				groupPeers: [
					{
						source: "magpie",
						providerId: "deepseek",
						providerLabel: "deepseek",
						windows: [],
						balance: "¥174.44",
						updatedAtMs: NOW,
					},
				],
			},
		};

		const wide = stripVTControlCharacters(renderStatusline(DARK_THEME, groupSnap, DEFAULT_CONFIG, 156)[0]!);
		assert.match(wide, /\uF0E4 {2}\uF074 {2}opencode-go/);
		assert.match(wide, /5h .+ 100% \| 7d 93%/);
		assert.match(wide, /\uF0D6 {2}deepseek ¥174\.44/);

		const narrow = stripVTControlCharacters(renderStatusline(DARK_THEME, groupSnap, DEFAULT_CONFIG, 70)[0]!);
		assert.ok(visibleWidth(narrow) <= 70);
		assert.match(narrow, /93%/);
	});

	it("renders worktree badges for linked worktrees (repo name, count, lock) and main repos with active worktrees", () => {
		const linkedWtSnap: StatusSnapshot = {
			...RICH_SNAPSHOT,
			cwd: DEMO_WT_ROOT,
			subagents: { activeCount: 0, attentionCount: 0, items: [] },
			git: {
				...RICH_SNAPSHOT.git,
				repoRoot: DEMO_WT_ROOT,
				branch: "fix/auth",
				isWorktree: true,
				worktreeName: "fix-auth",
				mainRepoName: "pi-extensions",
				worktreeLocked: true,
				linkedWorktreeCount: 3,
				staged: 0,
				unstaged: 2,
				untracked: 0,
				ahead: 1,
			},
		};

		// Full tier: branch · flags · worktree icon + mainRepoName (count) + lock icon (Row 3 = index 2 with telemetry)
		const wideLine3 = stripVTControlCharacters(renderStatusline(DARK_THEME, linkedWtSnap, DEFAULT_CONFIG, 140)[2]!);
		assert.match(wideLine3, /\uE725 fix\/auth/);
		assert.match(wideLine3, /\uF1BB {2}pi-extensions \(3\) \uF023/);

		// Compact tier (when git degrades to compact while cwd collapsed to `fix-auth`): still preserves mainRepoName + lock
		const midLine3 = stripVTControlCharacters(renderStatusline(DARK_THEME, linkedWtSnap, DEFAULT_CONFIG, 58)[2]!);
		assert.ok(visibleWidth(midLine3) <= 58);
		assert.match(midLine3, /\uF1BB {2}pi-extensions \uF023/);

		// Minimal tier: preserves worktree icon with zero collision after dirty icon
		const tinyLine3 = stripVTControlCharacters(renderStatusline(DARK_THEME, linkedWtSnap, DEFAULT_CONFIG, 34)[2]!);
		assert.ok(visibleWidth(tinyLine3) <= 34);
		assert.match(tinyLine3, /\uF1BB/);

		// Main checkout with active linked worktrees shows count badge in full tier
		const mainWithWtSnap: StatusSnapshot = {
			...RICH_SNAPSHOT,
			subagents: { activeCount: 0, attentionCount: 0, items: [] },
			git: {
				...RICH_SNAPSHOT.git,
				isWorktree: false,
				worktreeLocked: false,
				linkedWorktreeCount: 2,
				staged: 0,
				unstaged: 0,
				untracked: 0,
				ahead: 0,
			},
		};
		const mainLine3 = stripVTControlCharacters(renderStatusline(DARK_THEME, mainWithWtSnap, DEFAULT_CONFIG, 120)[2]!);
		assert.match(mainLine3, /\uE725 main \uF00C {2}\uF1BB {2}2/);

		// Can be disabled cleanly via git.showWorktree = false
		const disabledCfg = { ...DEFAULT_CONFIG, git: { ...DEFAULT_CONFIG.git, showWorktree: false } };
		const hiddenLine3 = stripVTControlCharacters(renderStatusline(DARK_THEME, linkedWtSnap, disabledCfg, 140)[2]!);
		assert.doesNotMatch(hiddenLine3, /\uF1BB/);
	});

	it("renders schedules in the Row 4+ subagent zone plus scheduleOrigin, amber tool-hang durations, and deadline/wrap-up/budget alerts", () => {
		const alertSnap: StatusSnapshot = {
			...RICH_SNAPSHOT,
			subagents: {
				activeCount: 3,
				attentionCount: 0,
				schedules: {
					activeCount: 1,
					pausedCount: 0,
					runningCount: 1,
					nextName: "nightly",
					nextRunAtMs: NOW + 14 * 60_000,
				},
				items: [
					{
						id: "s-1",
						agent: "tester",
						label: "e2e",
						task: "Run nightly integration tests",
						scheduleOrigin: "nightly",
						currentTool: "bash",
						currentToolArgs: "npm test",
						currentToolStartedAtMs: NOW - 134_000,
						longRunningTool: true,
						deadlineAtMs: NOW + 90_000,
						state: "running",
						startedAtMs: NOW - 180_000,
						source: "status_file",
					},
					{
						id: "s-2",
						agent: "reviewer",
						task: "Audit diff and security boundaries",
						currentTool: "read",
						currentToolArgs: "src/auth.ts",
						currentToolStartedAtMs: NOW - 8_000,
						wrapUpRequested: true,
						state: "running",
						startedAtMs: NOW - 65_000,
						source: "status_file",
					},
					{
						id: "s-3",
						agent: "worker",
						task: "Migrate config schema",
						budgetAlert: { label: "tools 18/20", severity: "amber" },
						state: "running",
						startedAtMs: NOW - 40_000,
						source: "status_file",
					},
				],
			},
		};

		const layout = renderStatuslineWithLayout(DARK_THEME, alertSnap, DEFAULT_CONFIG, 168);
		const lines = layout.lines;
		assert.equal(lines.length, 7); // 3 base + 3 subagents + 1 dedicated schedule row
		const workspaceLine = stripVTControlCharacters(lines[2]!);
		const row1 = stripVTControlCharacters(lines[3]!);
		const row2 = stripVTControlCharacters(lines[4]!);
		const row3 = stripVTControlCharacters(lines[5]!);
		const schedRow = stripVTControlCharacters(lines[6]!);

		// Workspace Row 3 stays pure (no schedule badge leaked onto Workspace row)
		assert.doesNotMatch(workspaceLine, /\uF073/);

		// Dedicated Row 4+ subagent schedule row shows schedule name + right-aligned `in 14m` countdown + hit-box
		assert.match(schedRow, /\uF073 {2}schedule · nightly/);
		assert.match(schedRow, /\uF017 {2}in 14m$/);
		assert.ok(layout.hitBoxes.some((b) => b.id === "schedules" && b.row === 6));

		// Row 1: schedule origin, amber hung tool with duration (2m14s), amber deadline (1m30s left)
		assert.match(row1, /tester \(e2e\) \uF073 {2}nightly/);
		assert.match(row1, /\uF0AD {2}bash npm test \(2m14s\)/);
		assert.ok(lines[3]!.includes(paintTone(DARK_THEME, "amber", "bash")), "Long-running tool should be amber");
		assert.ok(lines[3]!.includes(paintTone(DARK_THEME, "amber", "1m30s left")), "Deadline <=2m should be amber");

		// Row 2: normal tool (<30s, no tool duration) + amber wrap-up pill
		assert.match(row2, /\uF0AD {2}read src\/auth\.ts/);
		assert.doesNotMatch(row2, /\(8s\)/);
		assert.ok(lines[4]!.includes(paintTone(DARK_THEME, "amber", "wrap-up")));

		// Row 3: amber tool budget alert right-pinned before clock
		assert.match(row3, /tools 18\/20 · \uF017 {2}40s$/);

		// Critical deadline <=30s turns red; multi-schedule row shows active count, next name, paused count & amber imminent countdown
		const critSnap: StatusSnapshot = {
			...alertSnap,
			subagents: {
				...alertSnap.subagents,
				schedules: {
					activeCount: 2,
					pausedCount: 1,
					runningCount: 0,
					nextName: "nightly",
					nextRunAtMs: NOW + 3 * 60_000,
				},
				items: [{ ...alertSnap.subagents.items[0]!, deadlineAtMs: NOW + 20_000 }],
			},
		};
		const critLines = renderStatusline(DARK_THEME, critSnap, DEFAULT_CONFIG, 150);
		assert.equal(critLines.length, 5); // 3 base + 1 subagent + 1 schedule row
		assert.ok(critLines[3]!.includes(paintTone(DARK_THEME, "error", "20s left")), "Deadline <=30s should be red");
		assert.ok(
			critLines[4]!.includes(paintTone(DARK_THEME, "amber", "\uF017  in 3m")),
			"Imminent schedule <=5m should be amber",
		);
		assert.match(stripVTControlCharacters(critLines[4]!), /\uF073 {2}2 schedules · next: nightly · 1 paused/);

		// Idle with schedules only -> schedule row occupies Row 4 directly; all-paused renders calm dim summary
		const pausedSnap: StatusSnapshot = {
			...alertSnap,
			subagents: {
				activeCount: 0,
				attentionCount: 0,
				items: [],
				schedules: { activeCount: 0, pausedCount: 2, runningCount: 0 },
			},
		};
		const pausedLines = renderStatusline(DARK_THEME, pausedSnap, DEFAULT_CONFIG, 140);
		assert.equal(pausedLines.length, 4); // 3 base + Row 4 schedule row
		assert.match(stripVTControlCharacters(pausedLines[3]!), /\uF073 {2}2 schedules paused$/);

		// showSchedules=false removes dedicated schedule row cleanly
		const hiddenCfg = { ...DEFAULT_CONFIG, subagents: { ...DEFAULT_CONFIG.subagents, showSchedules: false } };
		const hiddenLines = renderStatusline(DARK_THEME, pausedSnap, hiddenCfg, 168);
		assert.equal(hiddenLines.length, 3);
		assert.doesNotMatch(hiddenLines.map((l) => stripVTControlCharacters(l)).join("\n"), /\uF073/);

		// Zero overflow & zero bold across all widths with schedules and alerts active
		for (const w of [200, 140, 110, 90, 78, 64, 52, 40, 28]) {
			const rendered = renderStatusline(DARK_THEME, alertSnap, DEFAULT_CONFIG, w);
			for (const line of rendered) {
				assert.ok(visibleWidth(line) <= w, `Overflow at width=${w}: ${stripVTControlCharacters(line)}`);
				assert.equal(/\x1b\[1m/.test(line), false, "No bold SGR codes allowed");
			}
		}
	});

	it("shows subagent model badge only on heterogeneous overrides (management by exception) and renders last-round duration", () => {
		const parentModel = RICH_SNAPSHOT.model!;
		assert.equal(subagentUsesDifferentModel("codex/gpt-6.2-astra", parentModel), false);
		assert.equal(subagentUsesDifferentModel("magpie/codex/gpt-6.2-astra", parentModel), false);
		assert.equal(subagentUsesDifferentModel("gpt-6.2-astra", parentModel), false);
		assert.equal(subagentUsesDifferentModel("anthropic/claude-sonnet-4-5", parentModel), true);
		assert.equal(subagentUsesDifferentModel("deepseek/deepseek-reasoner", parentModel), true);

		const snap: StatusSnapshot = {
			...RICH_SNAPSHOT,
			lastRound: {
				...RICH_SNAPSHOT.lastRound!,
				durationMs: 24_200,
				inferenceMs: 6_593,
			},
			subagents: {
				activeCount: 2,
				attentionCount: 0,
				items: [
					{
						id: "m1",
						agent: "scout",
						label: "review-auth",
						model: "anthropic/claude-sonnet-4-5",
						task: "Audit OAuth flow",
						state: "running",
						startedAtMs: NOW - 18_000,
						source: "status_file",
					},
					{
						id: "m2",
						agent: "reviewer",
						model: "codex/gpt-6.2-astra",
						task: "Check git watchers",
						state: "running",
						startedAtMs: NOW - 30_000,
						source: "status_file",
					},
				],
			},
		};

		const lines = renderStatusline(DARK_THEME, snap, DEFAULT_CONFIG, 186);
		const line2 = stripVTControlCharacters(lines[1]!);
		const row1 = stripVTControlCharacters(lines[3]!);
		const row2 = stripVTControlCharacters(lines[4]!);

		// Last-round duration renders cleanly beside round cost on dedicated Telemetry Row 2
		assert.match(line2, /\$0\.287 24s/);
		// Respects lastRound.showDuration = false
		const noDurLine2 = stripVTControlCharacters(
			renderStatusline(
				DARK_THEME,
				snap,
				{ ...DEFAULT_CONFIG, lastRound: { ...DEFAULT_CONFIG.lastRound, showDuration: false } },
				186,
			)[1]!,
		);
		assert.doesNotMatch(noDurLine2, /\$0\.287 24s/);

		// Row 1 (different model): displays model icon + short model name
		assert.match(row1, /scout \(review-auth\) \uF2DB {2}claude-sonnet-4-5/);
		// Row 2 (same model as parent): management by exception hides redundant model badge
		assert.doesNotMatch(row2, /\uF2DB/);
		assert.doesNotMatch(row2, /gpt-6\.2-astra/);
	});

	it("renders TTFT semantic colors and exception-only stall badges, and emits exact cell-level hit-boxes with zero-bold hover & flash", () => {
		const stallSnap: StatusSnapshot = {
			...RICH_SNAPSHOT,
			ttft: {
				ttftMs: 5_200,
				firstTextMs: 7_800,
				stallCount: 2,
				stallDurationMs: 3_400,
				modelId: "codex/gpt-6.2-astra",
			},
		};
		const stallLines = renderStatusline(DARK_THEME, stallSnap, DEFAULT_CONFIG, 160);
		const row2Plain = stripVTControlCharacters(stallLines[1]!);
		assert.match(row2Plain, /\uF251 {2}5\.2s ttft · \uF071 {2}2x 3\.4s/);
		assert.ok(stallLines[1]!.includes(paintTone(DARK_THEME, "amber", "5.2s")));
		assert.ok(stallLines[1]!.includes(paintTone(DARK_THEME, "amber", "2x 3.4s")));

		// Disable TTFT via config
		const noTtftLine = stripVTControlCharacters(
			renderStatusline(DARK_THEME, stallSnap, { ...DEFAULT_CONFIG, ttft: { enabled: false } }, 160)[1]!,
		);
		assert.doesNotMatch(noTtftLine, /\uF251/);

		// Exact hit-box geometry & hover underline (zero bold SGR, zero layout shift)
		const baseLayout = renderStatuslineWithLayout(DARK_THEME, RICH_SNAPSHOT, DEFAULT_CONFIG, 160);
		const expectedIds = [
			"model",
			"thinking",
			"context",
			"fast_mode",
			"quota",
			"last_round",
			"ttft",
			"tokens_per_second",
			"session_total",
			"cwd",
			"git",
			"subagent_row",
		];
		for (const id of expectedIds) {
			assert.ok(
				baseLayout.hitBoxes.some((b) => b.id === id),
				`Expected hitBox for ${id}`,
			);
		}

		// Verify hit-box spans align cleanly with actual stripped text on each row
		const modelBox = baseLayout.hitBoxes.find((b) => b.id === "model")!;
		assert.equal(modelBox.row, 0);
		assert.equal(modelBox.startCol, 1); // outerPad = 1
		assert.equal(findHitBox(baseLayout.hitBoxes, modelBox.startCol, 0)?.id, "model");
		assert.equal(findHitBox(baseLayout.hitBoxes, modelBox.endCol, 0), undefined);

		const quotaBox = baseLayout.hitBoxes.find((b) => b.id === "quota")!;
		assert.equal(quotaBox.row, 0);
		const row0Plain = stripVTControlCharacters(baseLayout.lines[0]!);
		const quotaSlice = Array.from(row0Plain).slice(quotaBox.startCol, quotaBox.endCol).join("");
		assert.match(quotaSlice, /^\uF0E4 {2}codex/);

		const subBox = baseLayout.hitBoxes.find((b) => b.id === "subagent_row" && b.payloadId === "run-1")!;
		assert.equal(subBox.row, 3);
		assert.equal(findHitBox(baseLayout.hitBoxes, subBox.startCol + 2, 3)?.payloadId, "run-1");

		// Hover underline on `thinking` & `subagent_row:run-1`: emits SGR 4, zero SGR 1, identical visibleWidth
		const hoverState: FooterInteractionState = {
			interactive: true,
			hoveredKey: "thinking",
			flash: { cwd: "copied", git: "sync" },
		};
		const hoveredLayout = renderStatuslineWithLayout(DARK_THEME, RICH_SNAPSHOT, DEFAULT_CONFIG, 160, hoverState);
		assert.equal(visibleWidth(hoveredLayout.lines[0]!), visibleWidth(baseLayout.lines[0]!));
		assert.equal(/\x1b\[4m/.test(hoveredLayout.lines[0]!), true, "Hover should apply subtle underline SGR 4");
		for (const line of hoveredLayout.lines) {
			assert.equal(/\x1b\[1m/.test(line), false, "Hover/flash must never emit bold SGR");
			assert.ok(visibleWidth(line) <= 160, "Flash badges must respect terminal width");
		}
		const row2WithFlash = stripVTControlCharacters(hoveredLayout.lines[2]!);
		assert.match(row2WithFlash, /\[copied\]/);
		assert.match(row2WithFlash, /\[sync\]/);

		const subHoverLayout = renderStatuslineWithLayout(DARK_THEME, RICH_SNAPSHOT, DEFAULT_CONFIG, 160, {
			interactive: true,
			hoveredKey: hitBoxKey("subagent_row", "run-1"),
		});
		assert.equal(/\x1b\[4m/.test(subHoverLayout.lines[3]!), true);
		assert.equal(/\x1b\[1m/.test(subHoverLayout.lines[3]!), false);
	});

	it("renders all 7 in-flight ExecutionPhase states (replacing lastRound in-place), compaction badge, and abnormal stop outcomes cleanly", () => {
		// 1) Active tool_exec with fan-out, >=30s amber hang, tool error tally, and queued steer mailbox
		const toolExecSnap: StatusSnapshot = {
			...RICH_SNAPSHOT,
			context: { ...RICH_SNAPSHOT.context!, compactionCount: 2 },
			execution: {
				phase: "tool_exec",
				turnNumber: 4,
				startedAtMs: NOW - 48_000,
				activeToolCount: 2,
				primaryToolName: "bash",
				primaryToolStartedAtMs: NOW - 34_000,
				completedToolCalls: 5,
				toolErrorCount: 1,
				retryCount: 0,
				queuedSteerCount: 1,
				queuedFollowUpCount: 0,
			},
		};
		const execLayout = renderStatuslineWithLayout(DARK_THEME, toolExecSnap, DEFAULT_CONFIG, 160);
		const row0 = stripVTControlCharacters(execLayout.lines[0]!);
		const row1 = stripVTControlCharacters(execLayout.lines[1]!);
		assert.match(row0, /\(94\.7%\) c2\b/, "Compaction count appears cleanly after context without autoCompact icon");
		assert.doesNotMatch(row0, /\uF066/);
		assert.match(row1, /\uF0AD {2}R4 · 4t bash x2 \(34s\) 48s \uF071 {2}1 err \uF252 steer 1/);
		assert.doesNotMatch(row1, /\$0\.287/, "In-flight execution replaces lastRound in-place to prevent jank");
		assert.ok(execLayout.lines[1]!.includes(paintTone(DARK_THEME, "amber", "bash x2 (34s)")));
		assert.ok(execLayout.hitBoxes.some((b) => b.id === "execution" && b.row === 1));

		// 2) HTTP 429 retry backoff with Retry-After countdown
		const retrySnap: StatusSnapshot = {
			...RICH_SNAPSHOT,
			execution: {
				phase: "retrying",
				turnNumber: 2,
				startedAtMs: NOW - 10_000,
				activeToolCount: 0,
				completedToolCalls: 0,
				toolErrorCount: 0,
				retryHttpStatus: 429,
				retryCount: 2,
				retryAfterAtMs: NOW + 12_000,
				queuedSteerCount: 0,
				queuedFollowUpCount: 2,
			},
		};
		const retryLine = stripVTControlCharacters(renderStatusline(DARK_THEME, retrySnap, DEFAULT_CONFIG, 160)[1]!);
		assert.match(retryLine, /\uF021 {2}R4 · 2t 429 retry #2 \(12s\) 10s \uF252 queued 2/);

		// 3) Remaining phases (prefill, thinking, streaming, compacting, awaiting_input) across all widths with zero overflow & zero bold
		const otherPhases: Array<NonNullable<StatusSnapshot["execution"]>> = [
			{
				phase: "prefill",
				turnNumber: 1,
				startedAtMs: NOW - 2_000,
				activeToolCount: 0,
				completedToolCalls: 0,
				toolErrorCount: 0,
				retryCount: 0,
				queuedSteerCount: 0,
				queuedFollowUpCount: 0,
			},
			{
				phase: "thinking",
				turnNumber: 2,
				startedAtMs: NOW - 5_000,
				activeToolCount: 0,
				completedToolCalls: 0,
				toolErrorCount: 0,
				retryCount: 0,
				queuedSteerCount: 0,
				queuedFollowUpCount: 0,
			},
			{
				phase: "streaming",
				turnNumber: 2,
				startedAtMs: NOW - 7_000,
				activeToolCount: 0,
				completedToolCalls: 0,
				toolErrorCount: 0,
				retryCount: 0,
				queuedSteerCount: 0,
				queuedFollowUpCount: 0,
			},
			{
				phase: "compacting",
				turnNumber: 0,
				startedAtMs: NOW - 3_000,
				activeToolCount: 0,
				completedToolCalls: 0,
				toolErrorCount: 0,
				retryCount: 0,
				compactionReason: "overflow",
				queuedSteerCount: 0,
				queuedFollowUpCount: 0,
			},
			{
				phase: "awaiting_input",
				turnNumber: 3,
				startedAtMs: NOW - 9_000,
				activeToolCount: 0,
				completedToolCalls: 0,
				toolErrorCount: 0,
				retryCount: 0,
				promptKind: "confirm",
				queuedSteerCount: 0,
				queuedFollowUpCount: 0,
			},
		];
		for (const exec of otherPhases) {
			const snap: StatusSnapshot = { ...RICH_SNAPSHOT, execution: exec };
			for (const w of [160, 88, 64, 52, 40]) {
				const rendered = renderStatusline(DARK_THEME, snap, DEFAULT_CONFIG, w);
				for (const line of rendered) {
					assert.ok(visibleWidth(line) <= w, `Overflow at phase=${exec.phase} width=${w}`);
					assert.equal(/\x1b\[1m/.test(line), false, "Zero bold SGR");
				}
			}
		}

		// 4) Settled abnormal outcomes (`truncated`, `aborted`, `error`) + tool errors
		const truncSnap: StatusSnapshot = {
			...RICH_SNAPSHOT,
			lastRound: { ...RICH_SNAPSHOT.lastRound!, responses: 4, durationMs: 22_000, toolErrors: 2, outcome: "truncated" },
		};
		const truncLine = renderStatusline(DARK_THEME, truncSnap, DEFAULT_CONFIG, 180)[1]!;
		const truncPlain = stripVTControlCharacters(truncLine);
		assert.match(truncPlain, /\$0\.287 22s 4t \uF071 {2}2 err trunc/);
		assert.ok(truncLine.includes(DARK_THEME.fg("error", "trunc")));

		const abortedPlain = stripVTControlCharacters(
			renderStatusline(
				DARK_THEME,
				{ ...RICH_SNAPSHOT, lastRound: { ...RICH_SNAPSHOT.lastRound!, outcome: "aborted" } },
				DEFAULT_CONFIG,
				180,
			)[1]!,
		);
		assert.match(abortedPlain, /aborted/);
		// 4) Fast Mode OFF (supported) renders calm dim outline lightning icon (no text), while unsupported providers omit the segment completely
		const fastOffSnap: StatusSnapshot = {
			...RICH_SNAPSHOT,
			fastMode: { supported: true, enabled: false, source: "magpie" },
		};
		const fastOffRow0 = renderStatusline(DARK_THEME, fastOffSnap, DEFAULT_CONFIG, 160)[0]!;
		const fastOffPlain = stripVTControlCharacters(fastOffRow0);
		assert.match(fastOffPlain, /· \u{F06D5} {2}/u);
		assert.doesNotMatch(fastOffPlain, /\u{F0241}/u);
		assert.doesNotMatch(fastOffPlain, /\b(?:fast|off)\b/i);
		assert.equal(fastOffRow0.includes(DARK_THEME.fg("dim", "\u{F06D5}")), true);

		const noFastSnap: StatusSnapshot = {
			...RICH_SNAPSHOT,
			fastMode: undefined,
		};
		const noFastLayout = renderStatuslineWithLayout(DARK_THEME, noFastSnap, DEFAULT_CONFIG, 160);
		assert.doesNotMatch(stripVTControlCharacters(noFastLayout.lines[0]!), /[\u{F0241}\u{F06D5}]/u);
		assert.equal(
			noFastLayout.hitBoxes.some((b) => b.id === "fast_mode"),
			false,
		);
	});

	it("expands subagent tool arguments across spare horizontal width, deduplicates redundant task===label, and progressively compacts paths when squeezed", () => {
		const fullBashArgs = "codesign --force --deep --sign - ~/workspace/agentd/target/release/bundle/macos/Agentd.app";
		const deepFilePath = "/repo/packages/core/src/auth/oauth/token-refresh.ts";
		const snap: StatusSnapshot = {
			...RICH_SNAPSHOT,
			subagents: {
				activeCount: 2,
				attentionCount: 0,
				items: [
					{
						id: "arg-1",
						agent: "worker",
						label: "Probe Godot surfaces",
						task: "Probe Godot surfaces",
						currentTool: "bash",
						currentToolArgs: fullBashArgs,
						currentToolStartedAtMs: NOW - 2_000,
						state: "running",
						startedAtMs: NOW - 142_000,
						source: "status_file",
					},
					{
						id: "arg-2",
						agent: "scout",
						label: "auth",
						task: "Audit OAuth refresh boundaries",
						currentTool: "read",
						currentToolArgs: deepFilePath,
						currentToolStartedAtMs: NOW - 45_000,
						longRunningTool: true,
						state: "running",
						startedAtMs: NOW - 60_000,
						source: "status_file",
					},
				],
			},
		};

		// Wide terminal (168 cols):
		// - Row 1 suppresses duplicate `task === label` ("Probe Godot surfaces" appears once) and renders full 90-char bash args!
		// - Row 2 shows both distinct task AND full file path + amber `(45s)` hang duration!
		const wideLines = renderStatusline(DARK_THEME, snap, DEFAULT_CONFIG, 168);
		const wideRow1 = stripVTControlCharacters(wideLines[3]!);
		const wideRow2 = stripVTControlCharacters(wideLines[4]!);

		assert.equal(
			wideRow1.split("Probe Godot surfaces").length - 1,
			1,
			`Redundant task === label should appear once, got: ${wideRow1}`,
		);
		assert.ok(
			wideRow1.includes(`bash ${fullBashArgs}`),
			`Wide row should display full bash args in spare width, got: ${wideRow1}`,
		);
		assert.match(
			wideRow2,
			/Audit OAuth refresh boundaries · \uF0AD {2}read \/repo\/packages\/core\/src\/auth\/oauth\/token-refresh\.ts \(45s\)/,
		);

		// Medium width (96 cols): Row 2 progressively compacts deep file path to trailing segments while keeping filename + `(45s)`!
		const midLines = renderStatusline(DARK_THEME, snap, DEFAULT_CONFIG, 96);
		const midRow2 = stripVTControlCharacters(midLines[4]!);
		assert.ok(visibleWidth(midLines[4]!) <= 96);
		assert.match(
			midRow2,
			/token-refresh\.ts \(45s\)/,
			`Expected filename + hang duration preserved at 96 cols, got: ${midRow2}`,
		);

		// Narrow width (56 cols): gracefully degrades without overflow or bold SGR while preserving tool name & `(45s)`
		const narrowLines = renderStatusline(DARK_THEME, snap, DEFAULT_CONFIG, 56);
		for (const line of narrowLines) {
			assert.ok(visibleWidth(line) <= 56);
			assert.equal(/\x1b\[1m/.test(line), false);
			assert.equal(/\u2026/.test(stripVTControlCharacters(line)), false);
		}
		assert.match(stripVTControlCharacters(narrowLines[3]!), /\uF0AD {2}bash/);
	});

	it("renders passive rate-limit windows, respects showRateLimits=false, omits elapsed token_bucket countdowns, and colors structured balanceAmount", () => {
		const rateSnap: StatusSnapshot = {
			...RICH_SNAPSHOT,
			quota: {
				source: "builtin",
				providerId: "anthropic",
				providerLabel: "claude",
				kind: "rate_limit",
				acquisition: "passive_headers",
				windows: [
					{
						label: "tok",
						usedPercent: 30,
						remainingPercent: 70,
						discipline: "token_bucket",
						resetsAtMs: NOW - 5_000,
					},
				],
				updatedAtMs: NOW - 10_000,
			},
		};

		// Elapsed token_bucket omits misleading "now" reset tag
		const shown = stripVTControlCharacters(renderStatusline(DARK_THEME, rateSnap, DEFAULT_CONFIG, 140)[0]!);
		assert.match(shown, /claude tok/);
		assert.doesNotMatch(shown, /\bnow\b/);

		// showRateLimits: false suppresses passive rate_limit segments cleanly
		const hiddenCfg = { ...DEFAULT_CONFIG, quota: { ...DEFAULT_CONFIG.quota, showRateLimits: false } };
		const hidden = stripVTControlCharacters(renderStatusline(DARK_THEME, rateSnap, hiddenCfg, 140)[0]!);
		assert.doesNotMatch(hidden, /claude tok/);

		// Structured spend counter without cap stays neutral ("text"), never false error
		assert.equal(balanceTone({ amount: 0.5, currency: "USD", period: "d", kind: "spend" }), "text");
		assert.equal(balanceTone({ amount: 4.5, limit: 50, currency: "USD", kind: "spend" }), "success");
		assert.equal(balanceTone({ amount: 46, limit: 50, currency: "USD", kind: "spend" }), "error");
	});

	it("prefixes API-equivalent subscription estimates with ~ and hides $0 on empty aborted rounds across widths", () => {
		const snap: StatusSnapshot = {
			...RICH_SNAPSHOT,
			model: {
				provider: "google-ai-ultra",
				id: "gemini-4-neon",
				reasoning: true,
				thinkingLevel: "xhigh",
				availableProviderCount: 2,
			},
			quota: undefined,
			ttft: undefined,
			lastRound: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				cost: 0,
				responses: 1,
				outcome: "aborted",
				durationMs: 1_100,
			},
			sessionTotal: {
				input: 1_000_000,
				output: 200_000,
				cacheRead: 12_800_000,
				cacheWrite: 0,
				totalTokens: 14_000_000,
				cost: 18.4,
				costEstimated: true,
				subagentRuns: 0,
				subagentTokens: 0,
				subagentCost: 0,
				userRounds: 6,
			},
		};

		const wideLines = renderStatusline(DARK_THEME, snap, DEFAULT_CONFIG, 140);
		const wideRow2 = stripVTControlCharacters(wideLines[1]!);
		assert.match(wideRow2, /R6 · \uF062 0 \uF063 0 1\.1s aborted/);
		assert.doesNotMatch(wideRow2, /\$0\b/, "Empty aborted round must hide $0");
		assert.match(wideRow2, /14M {2}~\$18\.40/, "Estimated session spend must carry ~ prefix");

		// Narrow width (compact/minimal variants) must also omit $0 and keep zero overflow / zero bold SGR
		for (const width of [80, 56]) {
			const narrow = renderStatusline(DARK_THEME, snap, DEFAULT_CONFIG, width);
			for (const line of narrow) {
				assert.ok(visibleWidth(line) <= width);
				assert.equal(/\x1b\[1m/.test(line), false);
			}
			assert.doesNotMatch(stripVTControlCharacters(narrow[1]!), /\$0\b/);
		}

		// Non-empty completed round with estimated cost renders ~$... on Row 2 Left
		const estimatedRoundSnap: StatusSnapshot = {
			...snap,
			lastRound: {
				input: 100_000,
				output: 20_000,
				cacheRead: 1_000_000,
				cacheWrite: 0,
				cost: 0.75,
				costEstimated: true,
				responses: 1,
				outcome: "completed",
				durationMs: 6_200,
			},
		};
		const estRow2 = stripVTControlCharacters(renderStatusline(DARK_THEME, estimatedRoundSnap, DEFAULT_CONFIG, 140)[1]!);
		assert.match(estRow2, /~\$0\.750 6\.2s/);
	});

	it("renders model name with Pi Radius-style smoothstep rainbow shimmer, exact widths, and no bold SGR", () => {
		const s0 = renderModelShimmer(DARK_THEME, "0123456789abcdef0", 0);
		assert.equal(stripVTControlCharacters(s0), "0123456789abcdef0");
		assert.equal(visibleWidth(s0), 17);
		assert.equal(/\x1b\[1m/.test(s0), false);
		assert.ok(s0.includes("\x1b[38;2;77;154;191m0"), "idx 0 -> #4d9abf");
		assert.ok(s0.includes("\x1b[38;2;104;179;201m2"), "idx 2 -> smoothstep midpoint");
		assert.ok(s0.includes("\x1b[38;2;131;204;210m4"), "idx 4 -> #83ccd2");
		assert.ok(s0.includes("\x1b[38;2;241;190;87m8"), "idx 8 -> #f1be57");
		assert.ok(s0.includes("\x1b[38;2;240;144;130mc"), "idx 12 -> #f09082");
		assert.ok(s0.endsWith("\x1b[38;2;77;154;191m0\x1b[39m"), "idx 16 wraps -> #4d9abf + fg reset");

		// Left-to-right phase shift (+4 chars at 400ms) & epoch precision
		const s400 = renderModelShimmer(DARK_THEME, "01234567", 400);
		assert.ok(s400.includes("\x1b[38;2;77;154;191m4"));
		assert.equal(
			renderModelShimmer(DARK_THEME, "gemini-4-neon", 1_796_889_600_000),
			renderModelShimmer(DARK_THEME, "gemini-4-neon", 0),
		);

		// Row 1 model segment shifts shimmer over time while preserving hitBox, underline hover, and zero bold SGR
		const r0 = renderStatuslineWithLayout(DARK_THEME, { ...RICH_SNAPSHOT, shimmerPhaseMs: 0 }, DEFAULT_CONFIG, 120, {
			interactive: true,
			hoveredKey: "model",
		});
		const r250 = renderStatuslineWithLayout(DARK_THEME, { ...RICH_SNAPSHOT, shimmerPhaseMs: 250 }, DEFAULT_CONFIG, 120);
		assert.notEqual(r0.lines[0], r250.lines[0], "shimmer phase must change Row 1 ANSI");
		assert.equal(stripVTControlCharacters(r0.lines[0]!), stripVTControlCharacters(r250.lines[0]!));
		assert.ok(r0.lines[0]!.includes("\x1b[4m"), "hover underline composes cleanly with model shimmer");
		assert.equal(/\x1b\[1m/.test(r0.lines[0]!), false);
		assert.ok(visibleWidth(r0.lines[0]!) <= 120);

		// no-model fallback remains flat muted (no rainbow shimmer)
		const noModelLine = renderStatusline(
			DARK_THEME,
			{ ...RICH_SNAPSHOT, model: undefined, shimmerPhaseMs: 0 },
			DEFAULT_CONFIG,
			120,
		)[0]!;
		assert.ok(stripVTControlCharacters(noModelLine).includes("no-model"));
		assert.equal(noModelLine.includes("\x1b[38;2;77;154;191m"), false);
	});

	it("renders subtle ahead/behind unknown indicator when aheadBehindTruncated is true with zero bold SGR and zero overflow", () => {
		const truncatedSnap: StatusSnapshot = {
			...RICH_SNAPSHOT,
			subagents: { activeCount: 0, attentionCount: 0, items: [] },
			git: {
				...RICH_SNAPSHOT.git,
				staged: 0,
				unstaged: 0,
				untracked: 0,
				conflicted: 0,
				ahead: 0,
				behind: 0,
				aheadBehindTruncated: true,
				hasUpstream: true,
			},
		};

		const wideLines = renderStatusline(DARK_THEME, truncatedSnap, DEFAULT_CONFIG, 140);
		for (const line of wideLines) {
			assert.equal(/\x1b\[1m/.test(line), false, "Truncated git indicator must never emit bold SGR");
			assert.ok(visibleWidth(line) <= 140);
		}
		const row3 = stripVTControlCharacters(wideLines[2]!);
		assert.match(row3, /\uE725 main {2}\uF062 \? {2}\uF063 \?/);

		// Compact & narrow widths degrade cleanly with zero overflow and zero bold SGR
		for (const width of [90, 64, 48, 32]) {
			const compactLines = renderStatusline(
				DARK_THEME,
				truncatedSnap,
				{ ...DEFAULT_CONFIG, layout: "compact", maxLines: 1 },
				width,
			);
			for (const line of compactLines) {
				assert.equal(/\x1b\[1m/.test(line), false);
				assert.ok(visibleWidth(line) <= width, `Overflow at width=${width}: ${stripVTControlCharacters(line)}`);
			}
		}

		// When showAheadBehind is disabled, truncated indicator is suppressed cleanly
		const hiddenLines = renderStatusline(
			DARK_THEME,
			truncatedSnap,
			{ ...DEFAULT_CONFIG, git: { ...DEFAULT_CONFIG.git, showAheadBehind: false } },
			140,
		);
		const hiddenRow3 = stripVTControlCharacters(hiddenLines[2]!);
		assert.doesNotMatch(hiddenRow3, /\uF062 \?/);
		assert.match(hiddenRow3, /\uE725 main \uF00C/);

		// Explicit `aheadBehindTruncated: false` renders byte-identically to omitted/undefined
		const withFalse = renderStatusline(
			DARK_THEME,
			{ ...RICH_SNAPSHOT, shimmerPhaseMs: 0, git: { ...RICH_SNAPSHOT.git, aheadBehindTruncated: false } },
			DEFAULT_CONFIG,
			160,
		);
		const withUndefined = renderStatusline(DARK_THEME, { ...RICH_SNAPSHOT, shimmerPhaseMs: 0 }, DEFAULT_CONFIG, 160);
		assert.deepEqual(withFalse, withUndefined);
	});

	it("renders subtle dim ~? marker only when scanTruncated or unhashedLargeCount > 0 with zero bold SGR and zero overflow", () => {
		const truncatedCleanSnap: StatusSnapshot = {
			...RICH_SNAPSHOT,
			shimmerPhaseMs: 0,
			subagents: { activeCount: 0, attentionCount: 0, items: [] },
			git: {
				...RICH_SNAPSHOT.git,
				staged: 0,
				unstaged: 0,
				untracked: 0,
				conflicted: 0,
				ahead: 0,
				behind: 0,
				scanTruncated: true,
				unhashedLargeCount: 0,
			},
		};
		const unhashedDirtySnap: StatusSnapshot = {
			...RICH_SNAPSHOT,
			shimmerPhaseMs: 0,
			subagents: { activeCount: 0, attentionCount: 0, items: [] },
			git: {
				...RICH_SNAPSHOT.git,
				staged: 0,
				unstaged: 2,
				untracked: 0,
				conflicted: 0,
				ahead: 1,
				behind: 0,
				scanTruncated: false,
				unhashedLargeCount: 2,
			},
		};

		// Wide layout: truncated clean repo shows dim ~? instead of clean checkmark
		const truncWide = renderStatusline(DARK_THEME, truncatedCleanSnap, DEFAULT_CONFIG, 140);
		for (const line of truncWide) {
			assert.equal(/\x1b\[1m/.test(line), false, "Truncated scan marker must never emit bold SGR");
			assert.ok(visibleWidth(line) <= 140);
		}
		const truncRow3 = stripVTControlCharacters(truncWide[2]!);
		assert.match(truncRow3, /\uE725 main {2}~\?/);
		assert.doesNotMatch(truncRow3, /\uF00C/);
		assert.equal(truncWide[2]!.includes(DARK_THEME.fg("dim", "~?")), true);

		// Wide layout: unhashedLargeCount > 0 appends dim ~? alongside dirty flags
		const unhashedWide = renderStatusline(DARK_THEME, unhashedDirtySnap, DEFAULT_CONFIG, 140);
		for (const line of unhashedWide) {
			assert.equal(/\x1b\[1m/.test(line), false);
			assert.ok(visibleWidth(line) <= 140);
		}
		const unhashedRow3 = stripVTControlCharacters(unhashedWide[2]!);
		assert.match(unhashedRow3, /\uE725 main {2}\uF459 {2}2 {2}\uF062 1 {2}~\?/);
		assert.equal(unhashedWide[2]!.includes(DARK_THEME.fg("dim", "~?")), true);

		// Compact & narrow widths: zero bold SGR and zero overflow for both truncated and unhashedLargeCount
		for (const snap of [truncatedCleanSnap, unhashedDirtySnap]) {
			for (const width of [90, 64, 48, 32]) {
				const compactLines = renderStatusline(
					DARK_THEME,
					snap,
					{ ...DEFAULT_CONFIG, layout: "compact", maxLines: 1 },
					width,
				);
				for (const line of compactLines) {
					assert.equal(/\x1b\[1m/.test(line), false);
					assert.ok(visibleWidth(line) <= width, `Overflow at width=${width}: ${stripVTControlCharacters(line)}`);
				}
			}
		}
		// Balanced width with compact git variant renders dim ~? cleanly
		const compactGitLine = renderStatusline(
			DARK_THEME,
			truncatedCleanSnap,
			{ ...DEFAULT_CONFIG, layout: "compact", maxLines: 1 },
			120,
		)[0]!;
		assert.ok(stripVTControlCharacters(compactGitLine).includes("~?"));
		assert.equal(compactGitLine.includes(DARK_THEME.fg("dim", "~?")), true);

		// Explicit `scanTruncated: false, unhashedLargeCount: 0` is 100% byte-identical to omitted/undefined
		for (const cfg of [DEFAULT_CONFIG, { ...DEFAULT_CONFIG, layout: "compact" as const, maxLines: 1 }]) {
			const withExplicitFalse = renderStatusline(
				DARK_THEME,
				{
					...RICH_SNAPSHOT,
					shimmerPhaseMs: 0,
					git: { ...RICH_SNAPSHOT.git, scanTruncated: false, unhashedLargeCount: 0 },
				},
				cfg,
				160,
			);
			const withOmitted = renderStatusline(DARK_THEME, { ...RICH_SNAPSHOT, shimmerPhaseMs: 0 }, cfg, 160);
			assert.deepEqual(withExplicitFalse, withOmitted);
		}
	});
});
