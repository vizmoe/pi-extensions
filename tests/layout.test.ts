import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
} from "../extensions/statusline/icons.ts";
import { renderStatusline, subagentUsesDifferentModel } from "../extensions/statusline/layout.ts";
import type { LayoutMode, StatusSnapshot } from "../extensions/statusline/types.ts";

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

const RICH_SNAPSHOT: StatusSnapshot = {
	nowMs: NOW,
	cwd: "/Users/shiro/workspace/pi-extensions",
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
		autoCompactEnabled: true,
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
	lastRound: {
		input: 18_297,
		output: 451,
		cacheRead: 21_248,
		cacheWrite: 0,
		cost: 0.287,
		responses: 3,
		partial: false,
	},
	sessionTotal: {
		input: 124_000,
		output: 18_400,
		cacheRead: 1_260_000,
		cacheWrite: 0,
		totalTokens: 1_402_400,
		cost: 3.42,
		subagentRuns: 2,
		subagentCost: 0.14,
	},
	git: {
		isRepo: true,
		scanned: true,
		repoRoot: "/Users/shiro/workspace/pi-extensions",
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
				maxLines: mode === "compact" ? 1 : mode === "detailed" ? 3 : 2,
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
					assert.ok(vw <= w, `Overflow at mode=${mode} width=${w}: visibleWidth=${vw} line=${stripVTControlCharacters(line)}`);
				}
			}
		}
	});

	it("displays 3-zone Line 1 (billing + tok/s in center), Line 2 workspace, and dynamic per-task subagent rows below at 182 cols", () => {
		const lines = renderStatusline(DARK_THEME, RICH_SNAPSHOT, DEFAULT_CONFIG, 182);
		assert.equal(lines.length, 4); // 2 base lines + 2 active subagent task rows
		// No abrupt bold ANSI codes anywhere
		for (const line of lines) {
			assert.equal(/\x1b\[1m/.test(line), false, "Should not mix bold SGR codes");
		}
		const line1 = stripVTControlCharacters(lines[0]!);
		const line2 = stripVTControlCharacters(lines[1]!);
		const line3 = stripVTControlCharacters(lines[2]!);
		const line4 = stripVTControlCharacters(lines[3]!);

		// Line 1 Left: model · thinking · context (text style 473k/500k (94.7%), calibrated wide icon gaps)
		assert.match(line1, /\uF2DB  codex\/gpt-6\.2-astra/);
		assert.match(line1, /\uF135  max/);
		assert.match(line1, /\uF1C0  473k\/500k \(94\.7%\)/);
		assert.match(line1, /\uF066   /); // trailing wide auto-compact icon gets >=3 spaces before center zone
		// Line 1 Center: lastRound · sessionTotal · tok/s grouped together between context and quota
		assert.match(line1, /\uF1DA  \uF431  18k \uF433  451 \uF1B2  21k \$0\.287/);
		assert.match(line1, /\uF155 \uE26B  1\.4M \$3\.42/);
		assert.match(line1, /\uF0E7  68\.4 tok\/s/);
		const idxContext = line1.indexOf("473k/500k");
		const idxLastRound = line1.indexOf("$0.287");
		const idxQuota = line1.indexOf("12%");
		assert.ok(idxContext < idxLastRound && idxLastRound < idxQuota, "Billing + speed should sit in Line 1 center");
		// Line 1 Right: quota + fractional block bar + reset + credits + banked reset bank icon & expiration
		assert.match(line1, /\uF0E4  codex 7d [▏▎▍▌▋▊▉█]░+ 12% \uF021  4d13h/);
		assert.match(line1, /\uF0D6  39k\b/);
		assert.doesNotMatch(line1, /credits/i);
		assert.match(line1, /\uF19C  2 \(7d1h\)/);

		// Line 2: dir · git (cleanly separated from dedicated subagent task rows)
		assert.match(line2, /\uF07C  ~\/workspace\/pi-extensions/);
		assert.match(line2, /\uE725 main/);
		assert.match(line2, /\uF457  2/); // staged icon + 2
		assert.match(line2, /\uF459  3/); // unstaged icon + 3
		assert.match(line2, /\uF128 1/); // untracked icon + 1
		assert.match(line2, /\uF062 1/); // ahead icon + 1

		// Line 3 & 4: dedicated per-subagent task rows with name, label/phase, task, tool/progress, and elapsed time
		assert.match(line3, /\uEE0D  scout \(review-auth\) · Audit OAuth token refresh.* \uF0AD  read src\/auth\.ts/);
		assert.match(line3, /\uF017  18s$/);
		assert.match(line4, /\uEE0D  reviewer \[audit\] · Check worktree concurrency.* \uF075  Found 2 lock ordering issues/);
		assert.match(line4, /\uF017  42s$/);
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

	it("caps subagent task rows at maxVisible (3) with +N overflow, stays 2 lines when idle, and renders retained completion badges", () => {
		// Idle -> strictly 2 lines (0 subagent rows, no idle cost clutter)
		const idleSnap: StatusSnapshot = {
			...RICH_SNAPSHOT,
			subagents: { activeCount: 0, attentionCount: 0, items: [] },
		};
		assert.equal(renderStatusline(DARK_THEME, idleSnap, DEFAULT_CONFIG, 140).length, 2);

		// 5 tasks -> renders top 3 rows with `+2` on row 3 (index 4)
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
		assert.equal(lines.length, 5); // 2 base + 3 capped task rows
		const row1 = stripVTControlCharacters(lines[2]!);
		const row2 = stripVTControlCharacters(lines[3]!);
		const row3 = stripVTControlCharacters(lines[4]!);

		assert.match(row1, /\uEE0D  \uF071  tester \(2\/3\).*bash waiting 2m/);
		assert.match(row2, /\uEE0D  scout \(review-auth\).*\uF0AD  read src\/auth\.ts/);
		assert.match(row3, /\uEE0D  \uF00C  worker · Refactor config parser/);
		assert.match(row3, /\uF017  40s · \+2\/5 \(1 queue, 1 fail\)$/);

		// Mid-width degrades overflow rollup cleanly to `+2/5`, narrow to `+2`
		const midRow3 = stripVTControlCharacters(renderStatusline(DARK_THEME, busySnap, DEFAULT_CONFIG, 88)[4]!);
		assert.match(midRow3, /\uF017  40s · \+2\/5$/);
		const tinyRow3 = stripVTControlCharacters(renderStatusline(DARK_THEME, busySnap, DEFAULT_CONFIG, 60)[4]!);
		assert.match(tinyRow3, /\uF017  40s · \+2$/);

		// Compact 1-line mode keeps strictly 1 row with inline summary
		const compactLines = renderStatusline(DARK_THEME, busySnap, { ...DEFAULT_CONFIG, layout: "compact", maxLines: 1 }, 140);
		assert.equal(compactLines.length, 1);
		assert.ok(visibleWidth(compactLines[0]!) <= 140);
		assert.match(stripVTControlCharacters(compactLines[0]!), /\uEE0D  3/);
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
			lastRound: { ...RICH_SNAPSHOT.lastRound!, partial: true },
		};
		const line1 = stripVTControlCharacters(renderStatusline(DARK_THEME, streamingSnap, DEFAULT_CONFIG, 184)[0]!);
		assert.match(line1, /\uF110  · /);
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
			sessionTotal: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0, subagentRuns: 0, subagentCost: 0 },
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
		assert.match(wide, /\uF0E4  \uF074  opencode-go/);
		assert.match(wide, /\uF0D6  deepseek ¥174\.44/);

		const narrow = stripVTControlCharacters(renderStatusline(DARK_THEME, groupSnap, DEFAULT_CONFIG, 70)[0]!);
		assert.ok(visibleWidth(narrow) <= 70);
		assert.match(narrow, /93%/);
	});

	it("renders worktree badges for linked worktrees (repo name, count, lock) and main repos with active worktrees", () => {
		const linkedWtSnap: StatusSnapshot = {
			...RICH_SNAPSHOT,
			cwd: "/Users/shiro/workspace/.worktrees/pi-extensions/fix-auth",
			subagents: { activeCount: 0, attentionCount: 0, items: [] },
			git: {
				...RICH_SNAPSHOT.git,
				repoRoot: "/Users/shiro/workspace/.worktrees/pi-extensions/fix-auth",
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

		// Full tier: branch · flags · worktree icon + mainRepoName (count) + lock icon
		const wideLine2 = stripVTControlCharacters(renderStatusline(DARK_THEME, linkedWtSnap, DEFAULT_CONFIG, 140)[1]!);
		assert.match(wideLine2, /\uE725 fix\/auth/);
		assert.match(wideLine2, /\uF1BB  pi-extensions \(3\) \uF023/);

		// Compact tier (when git degrades to compact while cwd collapsed to `fix-auth`): still preserves mainRepoName + lock
		const midLine2 = stripVTControlCharacters(renderStatusline(DARK_THEME, linkedWtSnap, DEFAULT_CONFIG, 58)[1]!);
		assert.ok(visibleWidth(midLine2) <= 58);
		assert.match(midLine2, /\uF1BB  pi-extensions \uF023/);

		// Minimal tier: preserves worktree icon with zero collision after dirty icon
		const tinyLine2 = stripVTControlCharacters(renderStatusline(DARK_THEME, linkedWtSnap, DEFAULT_CONFIG, 34)[1]!);
		assert.ok(visibleWidth(tinyLine2) <= 34);
		assert.match(tinyLine2, /\uF1BB/);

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
		const mainLine2 = stripVTControlCharacters(renderStatusline(DARK_THEME, mainWithWtSnap, DEFAULT_CONFIG, 120)[1]!);
		assert.match(mainLine2, /\uE725 main \uF00C  \uF1BB  2/);

		// Can be disabled cleanly via git.showWorktree = false
		const disabledCfg = { ...DEFAULT_CONFIG, git: { ...DEFAULT_CONFIG.git, showWorktree: false } };
		const hiddenLine2 = stripVTControlCharacters(renderStatusline(DARK_THEME, linkedWtSnap, disabledCfg, 140)[1]!);
		assert.doesNotMatch(hiddenLine2, /\uF1BB/);
	});

	it("renders schedules on Line 2 Right plus scheduleOrigin, amber tool-hang durations, and deadline/wrap-up/budget alerts", () => {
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

		const lines = renderStatusline(DARK_THEME, alertSnap, DEFAULT_CONFIG, 168);
		assert.equal(lines.length, 5);
		const line2 = stripVTControlCharacters(lines[1]!);
		const row1 = stripVTControlCharacters(lines[2]!);
		const row2 = stripVTControlCharacters(lines[3]!);
		const row3 = stripVTControlCharacters(lines[4]!);

		// Line 2 Right shows single active schedule with name + countdown
		assert.match(line2, /\uF073  nightly 14m$/);

		// Row 1: schedule origin, amber hung tool with duration (2m14s), amber deadline (1m30s left)
		assert.match(row1, /tester \(e2e\) \uF073  nightly/);
		assert.match(row1, /\uF0AD  bash npm test \(2m14s\)/);
		assert.ok(lines[2]!.includes(paintTone(DARK_THEME, "amber", "bash")), "Long-running tool should be amber");
		assert.ok(lines[2]!.includes(paintTone(DARK_THEME, "amber", "1m30s left")), "Deadline <=2m should be amber");

		// Row 2: normal tool (<30s, no tool duration) + amber wrap-up pill
		assert.match(row2, /\uF0AD  read src\/auth\.ts/);
		assert.doesNotMatch(row2, /\(8s\)/);
		assert.ok(lines[3]!.includes(paintTone(DARK_THEME, "amber", "wrap-up")));

		// Row 3: amber tool budget alert right-pinned before clock
		assert.match(row3, /tools 18\/20 · \uF017  40s$/);

		// Critical deadline <=30s turns red
		const critSnap: StatusSnapshot = {
			...alertSnap,
			subagents: {
				...alertSnap.subagents,
				schedules: { activeCount: 2, pausedCount: 1, runningCount: 0, nextName: "nightly", nextRunAtMs: NOW + 3 * 60_000 },
				items: [{ ...alertSnap.subagents.items[0]!, deadlineAtMs: NOW + 20_000 }],
			},
		};
		const critLines = renderStatusline(DARK_THEME, critSnap, DEFAULT_CONFIG, 150);
		assert.ok(critLines[1]!.includes(paintTone(DARK_THEME, "amber", "3m")), "Imminent schedule <=5m should be amber");
		assert.match(stripVTControlCharacters(critLines[1]!), /\uF073  2 · 3m$/);
		assert.ok(critLines[2]!.includes(paintTone(DARK_THEME, "error", "20s left")), "Deadline <=30s should be red");

		// All-paused schedules show calm dim summary, and showSchedules=false hides badge
		const pausedSnap: StatusSnapshot = {
			...alertSnap,
			subagents: {
				activeCount: 0,
				attentionCount: 0,
				items: [],
				schedules: { activeCount: 0, pausedCount: 2, runningCount: 0 },
			},
		};
		const pausedLine2 = stripVTControlCharacters(renderStatusline(DARK_THEME, pausedSnap, DEFAULT_CONFIG, 140)[1]!);
		assert.match(pausedLine2, /\uF073  2 paused$/);

		const hiddenCfg = { ...DEFAULT_CONFIG, subagents: { ...DEFAULT_CONFIG.subagents, showSchedules: false } };
		const hiddenLine2 = stripVTControlCharacters(renderStatusline(DARK_THEME, alertSnap, hiddenCfg, 168)[1]!);
		assert.doesNotMatch(hiddenLine2, /\uF073/);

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
		const line1 = stripVTControlCharacters(lines[0]!);
		const row1 = stripVTControlCharacters(lines[2]!);
		const row2 = stripVTControlCharacters(lines[3]!);

		// Last-round duration renders cleanly beside round cost
		assert.match(line1, /\$0\.287 24s/);
		// Respects lastRound.showDuration = false
		const noDurLine1 = stripVTControlCharacters(
			renderStatusline(DARK_THEME, snap, { ...DEFAULT_CONFIG, lastRound: { ...DEFAULT_CONFIG.lastRound, showDuration: false } }, 186)[0]!,
		);
		assert.doesNotMatch(noDurLine1, /\$0\.287 24s/);

		// Row 1 (different model): displays model icon + short model name
		assert.match(row1, /scout \(review-auth\) \uF2DB  claude-sonnet-4-5/);
		// Row 2 (same model as parent): management by exception hides redundant model badge
		assert.doesNotMatch(row2, /\uF2DB/);
		assert.doesNotMatch(row2, /gpt-6\.2-astra/);
	});
});
