import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	formatCompactNumber,
	formatCost,
	formatCostDisplay,
	formatCwd,
	formatDurationCompact,
	formatElapsed,
	formatModelName,
	formatPercent,
	formatResetCountdown,
	formatTokensPerSecond,
	formatTtft,
} from "../extensions/statusline/format.ts";

describe("formatters", () => {
	it("formats compact numbers cleanly", () => {
		assert.equal(formatCompactNumber(0), "0");
		assert.equal(formatCompactNumber(451), "451");
		assert.equal(formatCompactNumber(1_850), "1.9k");
		assert.equal(formatCompactNumber(2_000), "2k");
		assert.equal(formatCompactNumber(84_200), "84k");
		assert.equal(formatCompactNumber(1_450_000), "1.5M");
		assert.equal(formatCompactNumber(12_300_000), "12M");
	});

	it("formats adaptive precision costs", () => {
		assert.equal(formatCost(0), "$0");
		assert.equal(formatCost(0.0042), "$0.0042");
		assert.equal(formatCost(0.1644), "$0.164");
		assert.equal(formatCost(3.421), "$3.42");
		assert.equal(formatCost(128.44), "$128.4");
		assert.equal(formatCostDisplay(18.4, true), "~$18.40");
		assert.equal(formatCostDisplay(18.4, false), "$18.40");
		assert.equal(formatCostDisplay(0, true), "$0");
	});

	it("formats percentages and output throughput", () => {
		assert.equal(formatPercent(0), "0%");
		assert.equal(formatPercent(0.4), "<1%");
		assert.equal(formatPercent(87.6), "88%");
		assert.equal(formatPercent(120), "100%");

		assert.equal(formatTokensPerSecond(7.44), "7.4tok/s");
		assert.equal(formatTokensPerSecond(42.0), "42tok/s");
		assert.equal(formatTokensPerSecond(68.4, true), "68.4t/s");
		assert.equal(formatTokensPerSecond(128.7), "129tok/s");
	});

	it("formats reset countdowns and elapsed durations", () => {
		const now = 1_700_000_000_000;
		assert.equal(formatResetCountdown(now - 5_000, now), "now");
		assert.equal(formatResetCountdown(now + 30_000, now), "<1m");
		assert.equal(formatResetCountdown(now + 42 * 60_000, now), "42m");
		assert.equal(formatResetCountdown(now + (3 * 60 + 15) * 60_000, now), "3h15m");
		assert.equal(formatResetCountdown(now + 4 * 3_600_000, now), "4h");
		assert.equal(formatResetCountdown(now + (4 * 24 + 13) * 3_600_000, now), "4d13h");

		assert.equal(formatElapsed(now - 8_000, now), "8s");
		assert.equal(formatElapsed(now - 134_000, now), "2m14s");
		assert.equal(formatElapsed(now - 3_900_000, now), "1h05m");

		assert.equal(formatDurationCompact(0), "");
		assert.equal(formatDurationCompact(450), "0.5s");
		assert.equal(formatDurationCompact(6_593), "6.6s");
		assert.equal(formatDurationCompact(7_000), "7s");
		assert.equal(formatDurationCompact(24_400), "24s");
		assert.equal(formatDurationCompact(74_000), "1m14s");
		assert.equal(formatDurationCompact(3_900_000), "1h05m");

		assert.equal(formatTtft(0), "");
		assert.equal(formatTtft(-10), "");
		assert.equal(formatTtft(420), "420ms");
		assert.equal(formatTtft(999), "999ms");
		assert.equal(formatTtft(1_000), "1s");
		assert.equal(formatTtft(1_420), "1.4s");
		assert.equal(formatTtft(12_400), "12s");
		assert.equal(formatTtft(64_000), "1m04s");
	});

	it("formats cwd and avoids redundant magpie/vendor/model prefixes", () => {
		assert.equal(formatCwd("/Users/dev/workspace/pi-extensions", "full", "/Users/dev"), "~/workspace/pi-extensions");
		assert.equal(formatCwd("/Users/dev/a/b/c/pi-extensions", "full", "/Users/dev"), "~/.../c/pi-extensions");
		assert.equal(formatCwd("/Users/dev/workspace/pi-extensions", "compact", "/Users/dev"), "pi-extensions");

		assert.equal(formatModelName("magpie", "codex/gpt-6.2-astra", 3, "full"), "codex/gpt-6.2-astra");
		assert.equal(formatModelName("magpie", "codex/gpt-6.2-astra", 3, "compact"), "gpt-6.2-astra");
		assert.equal(formatModelName("anthropic", "claude-opus-5-5", 2, "full"), "anthropic/claude-opus-5-5");
		assert.equal(formatModelName("anthropic", "claude-opus-5-5", 1, "full"), "claude-opus-5-5");
	});
});
