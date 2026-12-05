import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { Theme, type ThemeBg, type ThemeColor } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { DEFAULT_CONFIG } from "../extensions/statusline/config.ts";
import { renderStatusline } from "../extensions/statusline/layout.ts";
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
		tokens: 84_200,
		contextWindow: 200_000,
		percent: 42.1,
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
		balance: "39k cr",
		resetCards: 2,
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
		activeNames: ["explorer", "reviewer"],
		attentionCount: 0,
		oldestStartedAtMs: NOW - 14_000,
		completedCount: 2,
		completedCost: 0.14,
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
			for (const w of widths) {
				const lines = renderStatusline(DARK_THEME, RICH_SNAPSHOT, cfg, w);
				assert.ok(lines.length >= 1 && lines.length <= cfg.maxLines, `mode=${mode} width=${w} lines=${lines.length}`);
				for (const line of lines) {
					const vw = visibleWidth(line);
					assert.ok(vw <= w, `Overflow at mode=${mode} width=${w}: visibleWidth=${vw} line=${stripVTControlCharacters(line)}`);
				}
			}
		}
	});

	it("displays all required telemetry prominently at standard desktop width (140 cols)", () => {
		const lines = renderStatusline(DARK_THEME, RICH_SNAPSHOT, DEFAULT_CONFIG, 140);
		assert.equal(lines.length, 2);
		const plain = lines.map((l) => stripVTControlCharacters(l)).join("\n");

		assert.match(plain, /codex\/gpt-6\.2-astra/);
		assert.match(plain, /max/);
		assert.match(plain, /42%/);
		assert.match(plain, /84k\/200k/);
		assert.match(plain, /\uF066/); // auto-compact icon
		assert.match(plain, /12%/);
		assert.match(plain, /4d13h/);
		assert.match(plain, /68\.4 tok\/s/);
		assert.match(plain, /\$0\.287/);
		assert.match(plain, /\$3\.42/);
		assert.match(plain, /\uF07C/); // folder icon
		assert.match(plain, /main/);
		assert.match(plain, /\uF4572/); // staged icon + 2
		assert.match(plain, /\uF4593/); // unstaged icon + 3
		assert.match(plain, /\uF1281/); // untracked icon + 1
		assert.match(plain, /\uF0621/); // ahead icon + 1
		assert.match(plain, /2 active/);
		assert.match(plain, /explorer, reviewer/);
	});

	it("preserves critical segments and folder icon when squeezed to 52 cols", () => {
		const lines = renderStatusline(DARK_THEME, RICH_SNAPSHOT, DEFAULT_CONFIG, 52);
		const plain = lines.map((l) => stripVTControlCharacters(l)).join("\n");

		assert.match(plain, /gpt-6\.2-astra/);
		assert.match(plain, /42%/);
		assert.match(plain, /12%/);
		assert.match(plain, /main/);
		assert.match(plain, /\b2\b/); // active subagent count preserved
		assert.match(plain, /\uF07C/); // folder icon kept even in narrow view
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
			const plain = stripVTControlCharacters(renderStatusline(DARK_THEME, snap, DEFAULT_CONFIG, 140)[0]!);
			assert.ok(plain.includes(`${icon} ${label}`), `Expected "${icon} ${label}" in "${plain}"`);
		}
	});
});
