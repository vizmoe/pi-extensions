#!/usr/bin/env node
/**
 * Repeatable 1x / 10x / 100x scaling benchmark for hot paths:
 *   1. UsageTracker.read() during active streaming (10 / 100 / 1,000 session turns)
 *   2. GitStatusMonitor.refresh() clean & dirty (10 / 100 / 1,000 tracked files)
 *   3. BtwWorkspacePane.render() warm streaming & cold resize (10 / 100 / 1,000 exchanges)
 *
 * Interleaves warmup and measured rounds across all three scales to control for
 * JIT warmup, GC, and thermal variance. Zero external dependencies (Node 22+ TS).
 *
 * Usage:
 *   npm run bench
 *   node scripts/perf-bench.ts
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Theme, type ThemeBg, type ThemeColor } from "@earendil-works/pi-coding-agent";
import { type OverlayOptions, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { DEFAULT_BTW_CONFIG } from "../extensions/btw/config.ts";
import type { BtwExchangeEntry, BtwThreadRecord } from "../extensions/btw/types.ts";
import { BtwWorkspacePane, type BtwWorkspaceViewState } from "../extensions/btw/workspace-ui.ts";
import { GitStatusMonitor } from "../extensions/statusline/git.ts";
import { UsageTracker } from "../extensions/statusline/usage.ts";

type ScaleFactor = 1 | 10 | 100;

interface ScaleSpec {
	factor: ScaleFactor;
	label: string;
	count: number;
}

interface BenchmarkStats {
	workload: string;
	scaleLabel: string;
	count: number;
	samples: number;
	medianMs: number;
	p95Ms: number;
	minMs: number;
	maxMs: number;
	iqrMs: number;
	opsPerSec: number;
	errors: number;
	notes: string;
}

const SCALES: readonly ScaleSpec[] = [
	{ factor: 1, label: "1x", count: 10 },
	{ factor: 10, label: "10x", count: 100 },
	{ factor: 100, label: "100x", count: 1_000 },
];

function percentile(sorted: readonly number[], p: number): number {
	if (sorted.length === 0) return 0;
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
	return sorted[idx]!;
}

function summarizeSamples(
	workload: string,
	scale: ScaleSpec,
	samplesMs: readonly number[],
	errors: number,
	notes = "",
): BenchmarkStats {
	const sorted = [...samplesMs].sort((a, b) => a - b);
	const medianMs = percentile(sorted, 50);
	const p25Ms = percentile(sorted, 25);
	const p75Ms = percentile(sorted, 75);
	const p95Ms = percentile(sorted, 95);
	const minMs = sorted[0] ?? 0;
	const maxMs = sorted[sorted.length - 1] ?? 0;
	const opsPerSec = medianMs > 0 ? 1_000 / medianMs : Number.POSITIVE_INFINITY;
	return {
		workload,
		scaleLabel: `${scale.label} (${scale.count})`,
		count: scale.count,
		samples: sorted.length,
		medianMs,
		p95Ms,
		minMs,
		maxMs,
		iqrMs: Math.max(0, p75Ms - p25Ms),
		opsPerSec,
		errors,
		notes,
	};
}

async function runInterleavedSuite<TFixture>(options: {
	workload: string;
	warmupRounds: number;
	measuredRounds: number;
	innerOps?: number;
	setup: (scale: ScaleSpec) => TFixture;
	beforeStep?: (fixture: TFixture, round: number, opIndex: number) => Promise<void> | void;
	step: (fixture: TFixture, round: number, opIndex: number) => Promise<void> | void;
	teardown?: (fixture: TFixture) => void;
	noteFor?: (fixture: TFixture) => string;
}): Promise<BenchmarkStats[]> {
	const innerOps = options.innerOps ?? 1;
	const fixtures = SCALES.map((scale) => ({ scale, fixture: options.setup(scale) }));
	const samplesByFactor = new Map<ScaleFactor, number[]>(SCALES.map((s) => [s.factor, []]));
	const errorsByFactor = new Map<ScaleFactor, number>(SCALES.map((s) => [s.factor, 0]));

	try {
		// Interleaved warmup across 1x -> 10x -> 100x
		for (let w = 0; w < options.warmupRounds; w++) {
			for (let idx = 0; idx < fixtures.length; idx++) {
				const item = fixtures[(w + idx) % fixtures.length]!;
				for (let op = 0; op < innerOps; op++) {
					await options.beforeStep?.(item.fixture, w, op);
					await options.step(item.fixture, w, op);
				}
			}
		}

		// Interleaved measured rounds with rotating order to neutralize drift/GC bias
		for (let r = 0; r < options.measuredRounds; r++) {
			for (let idx = 0; idx < fixtures.length; idx++) {
				const item = fixtures[(r + idx) % fixtures.length]!;
				const roundNum = options.warmupRounds + r;
				if (innerOps === 1) {
					await options.beforeStep?.(item.fixture, roundNum, 0);
				}
				const t0 = performance.now();
				try {
					for (let op = 0; op < innerOps; op++) {
						if (innerOps > 1) {
							await options.beforeStep?.(item.fixture, roundNum, op);
						}
						await options.step(item.fixture, roundNum, op);
					}
					const elapsedPerOp = (performance.now() - t0) / innerOps;
					samplesByFactor.get(item.scale.factor)!.push(elapsedPerOp);
				} catch {
					errorsByFactor.set(item.scale.factor, (errorsByFactor.get(item.scale.factor) ?? 0) + 1);
				}
			}
		}

		return fixtures.map(({ scale, fixture }) =>
			summarizeSamples(
				options.workload,
				scale,
				samplesByFactor.get(scale.factor)!,
				errorsByFactor.get(scale.factor) ?? 0,
				options.noteFor?.(fixture) ?? "",
			),
		);
	} finally {
		if (options.teardown) {
			for (const { fixture } of fixtures) {
				options.teardown(fixture);
			}
		}
	}
}

// ---------------------------------------------------------------------------
// 1. UsageTracker.read() during active streaming (10 / 100 / 1,000 turns)
// ---------------------------------------------------------------------------

interface UsageFixture {
	turns: number;
	tracker: UsageTracker;
	sessionManager: {
		getEntries: () => unknown[];
		getBranch: () => unknown[];
		getSessionId: () => string;
		getLeafId: () => string;
	};
	deltaSeq: number;
}

function buildUsageFixture(turns: number): UsageFixture {
	const entries: unknown[] = [];
	const baseTs = 1_796_493_600_000;
	let parentId: string | null = null;
	for (let i = 0; i < turns; i++) {
		const uId = `u-${i}`;
		const aId = `a-${i}`;
		entries.push({
			type: "message",
			id: uId,
			parentId,
			timestamp: new Date(baseTs + i * 10_000).toISOString(),
			message: { role: "user", content: `Turn ${i} prompt`, timestamp: baseTs + i * 10_000 },
		});
		entries.push({
			type: "message",
			id: aId,
			parentId: uId,
			timestamp: new Date(baseTs + i * 10_000 + 3_500).toISOString(),
			message: {
				role: "assistant",
				content: [{ type: "text", text: `Response for turn ${i}` }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-6",
				stopReason: "stop",
				timestamp: baseTs + i * 10_000 + 3_500,
				durationMs: 2_800,
				usage: {
					input: 4_000 + (i % 50) * 100,
					output: 350,
					cacheRead: 25_000,
					cacheWrite: 1_200,
					totalTokens: 30_550 + (i % 50) * 100,
					cost: { input: 0.012, output: 0.005, cacheRead: 0.007, cacheWrite: 0.004, total: 0.028 },
				},
			},
		});
		parentId = aId;
	}

	const tracker = new UsageTracker();
	const nowMono = performance.now();
	tracker.onAgentStart(nowMono, Date.now());
	tracker.onTurnStart(0, nowMono, Date.now());
	tracker.onMessageStart("assistant", nowMono);

	const leafId = `a-${turns - 1}`;
	const sessionManager = {
		getEntries: () => entries,
		getBranch: () => entries,
		getSessionId: () => `bench-sess-${turns}`,
		getLeafId: () => leafId,
	};

	return { turns, tracker, sessionManager, deltaSeq: 0 };
}

async function benchUsageTracker(): Promise<BenchmarkStats[]> {
	return runInterleavedSuite({
		workload: "UsageTracker.read() [streaming]",
		warmupRounds: 5,
		measuredRounds: 25,
		innerOps: 250,
		setup: (scale) => buildUsageFixture(scale.count),
		step: (fixture) => {
			fixture.deltaSeq += 1;
			fixture.tracker.onMessageUpdate(
				{
					type: "text_delta",
					contentIndex: 0,
					delta: "tok ",
					partial: {
						role: "assistant",
						content: [{ type: "text", text: "streaming..." }],
						api: "anthropic-messages",
						provider: "anthropic",
						model: "claude-sonnet-4-6",
						stopReason: "stop",
						timestamp: Date.now(),
						usage: {
							input: 120_000,
							output: 10 + fixture.deltaSeq,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 120_010 + fixture.deltaSeq,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					},
				},
				performance.now(),
			);
			const result = fixture.tracker.read(fixture.sessionManager as never);
			assert.equal(result.sessionTotal.userRounds, fixture.turns);
			assert.equal(result.execution?.phase, "streaming");
			assert.ok(result.sessionTotal.totalTokens > 0);
		},
		noteFor: () => "O(1) history cache",
	});
}

// ---------------------------------------------------------------------------
// 2. GitStatusMonitor.refresh() clean & dirty (10 / 100 / 1,000 tracked files)
// ---------------------------------------------------------------------------

function runGit(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_AUTHOR_NAME: "Bench",
			GIT_AUTHOR_EMAIL: "bench@example.com",
			GIT_COMMITTER_NAME: "Bench",
			GIT_COMMITTER_EMAIL: "bench@example.com",
		},
	}).trim();
}

interface GitBenchFixture {
	dir: string;
	fileCount: number;
	dirtyMode: boolean;
	dirtyFiles: string[];
	monitor: GitStatusMonitor;
	truncatedRuns: number;
}

function buildGitFixture(fileCount: number, dirtyMode: boolean): GitBenchFixture {
	const dir = mkdtempSync(join(tmpdir(), `pi-bench-git-${dirtyMode ? "dirty" : "clean"}-${fileCount}-`));
	runGit(dir, "init", "-b", "main");

	const buckets = Math.max(1, Math.min(20, Math.ceil(fileCount / 25)));
	const allFiles: string[] = [];
	for (let b = 0; b < buckets; b++) {
		mkdirSync(join(dir, `pkg-${String(b).padStart(2, "0")}`), { recursive: true });
	}
	for (let i = 0; i < fileCount; i++) {
		const bucket = `pkg-${String(i % buckets).padStart(2, "0")}`;
		const rel = join(bucket, `mod-${String(i).padStart(4, "0")}.ts`);
		const abs = join(dir, rel);
		writeFileSync(abs, `export const id_${i} = ${i};\nexport const payload_${i} = "bench-content-${i}";\n`);
		allFiles.push(abs);
	}

	runGit(dir, "add", "-A");
	runGit(dir, "commit", "-q", "-m", `seed ${fileCount} files`);

	const dirtyFiles: string[] = [];
	if (dirtyMode) {
		const dirtyTarget = Math.max(1, Math.min(20, Math.floor(fileCount / 10)));
		for (let i = 0; i < dirtyTarget; i++) {
			const filePath = allFiles[i]!;
			writeFileSync(filePath, `export const id_${i} = ${i + 1};\nexport const dirty_${i} = "modified-now";\n`);
			dirtyFiles.push(filePath);
		}
		writeFileSync(join(dir, "untracked-a.txt"), "untracked a\n");
		writeFileSync(join(dir, "untracked-b.txt"), "untracked b\n");
	}

	const monitor = new GitStatusMonitor({
		cwd: dir,
		showAheadBehind: () => true,
		showUntracked: () => true,
		refreshIntervalMs: () => 60_000,
		onChange: () => {},
	});

	return { dir, fileCount, dirtyMode, dirtyFiles, monitor, truncatedRuns: 0 };
}

async function benchGitMonitor(dirtyMode: boolean): Promise<BenchmarkStats[]> {
	const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
	process.env.GIT_CONFIG_GLOBAL = "/dev/null";
	try {
		return await runInterleavedSuite({
			workload: dirtyMode ? "GitStatusMonitor.refresh() [dirty]" : "GitStatusMonitor.refresh() [clean]",
			warmupRounds: 3,
			measuredRounds: 15,
			setup: (scale) => buildGitFixture(scale.count, dirtyMode),
			beforeStep: (fixture, round) => {
				if (fixture.dirtyMode && fixture.dirtyFiles.length > 0) {
					// Bump mtime + same-size content on one dirty file so streaming blob hash stays exercised
					const target = fixture.dirtyFiles[0]!;
					const seq = String(round).padStart(4, "0");
					writeFileSync(target, `export const id_0 = 1;\nexport const dirty_0 = "mod-${seq}";\n`);
					const sec = Math.floor(Date.now() / 1000) + round + 10;
					utimesSync(target, sec, sec);
				}
			},
			step: async (fixture) => {
				const snap = await fixture.monitor.refresh();
				assert.equal(snap.isRepo, true);
				assert.equal(snap.scanned, true);
				if (snap.scanTruncated) {
					fixture.truncatedRuns += 1;
				} else if (fixture.dirtyMode) {
					assert.equal(snap.unstaged, fixture.dirtyFiles.length);
					assert.equal(snap.untracked, 2);
				} else {
					assert.equal(snap.staged, 0);
					assert.equal(snap.unstaged, 0);
					assert.equal(snap.untracked, 0);
				}
			},
			teardown: (fixture) => {
				fixture.monitor.dispose();
				rmSync(fixture.dir, { recursive: true, force: true });
			},
			noteFor: (fixture) => (fixture.truncatedRuns > 0 ? `truncated=${fixture.truncatedRuns}` : "exact"),
		});
	} finally {
		if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
		else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
	}
}

// ---------------------------------------------------------------------------
// 3. BtwWorkspacePane.render() warm streaming & cold resize (10 / 100 / 1,000)
// ---------------------------------------------------------------------------

function loadDarkTheme(): Theme {
	const raw = JSON.parse(
		readFileSync(
			join(process.cwd(), "node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/dark.json"),
			"utf8",
		),
	) as { vars?: Record<string, string>; colors: Record<string, string> };
	const vars = raw.vars ?? {};
	const resolveVar = (val: string): string => (val in vars ? resolveVar(vars[val]!) : val);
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
		if (bgKeys.has(k)) bgColors[k as ThemeBg] = resolveVar(v);
		else fgColors[k as ThemeColor] = resolveVar(v);
	}
	return new Theme(fgColors, bgColors, "truecolor", { name: "dark", appearance: "dark" });
}

interface BtwBenchFixture {
	pane: BtwWorkspacePane;
	baseState: BtwWorkspaceViewState;
	exchangesCount: number;
}

function buildBtwFixture(exchangesCount: number, theme: Theme): BtwBenchFixture {
	const exchanges: BtwExchangeEntry[] = [];
	const baseTs = 1_796_493_600_000;
	for (let i = 0; i < exchangesCount; i++) {
		const isUser = i % 2 === 0;
		exchanges.push(
			isUser
				? {
						id: `ex-${i}`,
						timestamp: baseTs + i * 1_000,
						role: "user",
						text: `Question #${i}: how does module_${i} interact with cache invalidation and bounded retry loops?`,
					}
				: {
						id: `ex-${i}`,
						timestamp: baseTs + i * 1_000,
						role: "assistant",
						provider: "anthropic",
						model: "claude-sonnet-4-6",
						cacheHitRatio: 0.92,
						toolCalls: [{ id: `tc-${i}`, name: "read", status: "ok", summary: `src/module_${i}.ts` }],
						text: `Answer #${i}: module_${i} preserves prefix invariance by reusing cached line buffers across frames.\nBounded checks keep latency predictable.`,
					},
		);
	}

	const thread: BtwThreadRecord = {
		version: 1,
		id: `btw-bench-${exchangesCount}`,
		title: `Benchmark thread (${exchangesCount} exchanges)`,
		cwd: "/repo/bench",
		lifecycle: "saved",
		mode: "readonly",
		createdAtMs: baseTs,
		updatedAtMs: baseTs + exchangesCount * 1_000,
		lastCacheHitRatio: 0.92,
		anchor: {
			parentSessionId: "bench-parent",
			parentSessionFile: null,
			anchorLeafId: "leaf-bench",
			forkedAtMs: baseTs,
			parentMessageCount: 24,
		},
		exchanges,
		localUsage: {
			input: 50_000,
			output: 12_000,
			cacheRead: 200_000,
			cacheWrite: 5_000,
			cost: 0.42,
			turns: exchangesCount,
		},
	};

	const fakeTui = {
		mode: "fullscreen",
		terminal: { columns: 160, rows: 36, write() {} },
		requestRender() {},
	} as unknown as TUI;

	const baseState: BtwWorkspaceViewState = {
		thread,
		drift: {
			state: "aligned",
			driftTurns: 0,
			currentLeafId: "leaf-bench",
			compactedAfterAnchor: false,
			parentTouchedFiles: [],
		},
		parentCache: { state: "warm", remainingMs: 240_000, label: "main 4m" },
		streaming: true,
		streamingText: "Streaming partial response...",
		streamingTools: [],
		layoutMode: "center",
		modelProvider: "anthropic",
		modelId: "claude-sonnet-4-6",
		availableProviderCount: 2,
		sameModelCache: true,
	};

	const overlayOptions: OverlayOptions = {};
	const pane = new BtwWorkspacePane({
		tui: fakeTui,
		theme,
		config: DEFAULT_BTW_CONFIG,
		overlayOptions,
		initialState: baseState,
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
			searchThreads: () => [],
		},
	});

	return { pane, baseState, exchangesCount };
}

async function benchBtwRender(theme: Theme, mode: "warm" | "cold"): Promise<BenchmarkStats[]> {
	return runInterleavedSuite({
		workload: mode === "warm" ? "BtwWorkspacePane.render() [warm]" : "BtwWorkspacePane.render() [cold resize]",
		warmupRounds: 3,
		measuredRounds: mode === "warm" ? 20 : 12,
		innerOps: mode === "warm" ? 10 : 1,
		setup: (scale) => buildBtwFixture(scale.count, theme),
		step: (fixture, round, op) => {
			const width = mode === "cold" ? (round % 2 === 0 ? 118 : 114) : 118;
			fixture.pane.setState({
				...fixture.baseState,
				streamingText: `Streaming frame r=${round} op=${op}: validating prefix cache hit stability.`,
			});
			const lines = fixture.pane.render(width);
			assert.ok(lines.length >= 10);
			for (const line of lines) {
				assert.ok(visibleWidth(line) <= width, `Overflow at width=${width}`);
			}
		},
		noteFor: () => (mode === "warm" ? "committedLineCache hit" : "full re-wrap"),
	});
}

// ---------------------------------------------------------------------------
// Table Formatting & Entrypoint
// ---------------------------------------------------------------------------

function formatMs(ms: number): string {
	if (ms < 0.01) return ms.toFixed(4);
	if (ms < 1) return ms.toFixed(3);
	return ms.toFixed(2);
}

function formatOps(ops: number): string {
	if (!Number.isFinite(ops)) return "inf";
	if (ops >= 10_000) return `${(ops / 1_000).toFixed(1)}k`;
	if (ops >= 100) return Math.round(ops).toString();
	return ops.toFixed(1);
}

function printMarkdownReport(groups: readonly (readonly BenchmarkStats[])[]): void {
	console.log(`# pi-extensions Performance Benchmark (1x / 10x / 100x)\n`);
	console.log(`- Runtime: Node ${process.version} (${process.platform}/${process.arch})`);
	console.log(
		`- Methodology: interleaved warmup + rotating-order measured rounds across 1x (10), 10x (100), 100x (1,000)\n`,
	);
	console.log(
		"| Workload | Scale | N | Median (ms) | p95 (ms) | Spread IQR / Min..Max (ms) | Ops/sec | 100x / 1x | Errors | Notes |",
	);
	console.log("| --- | --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | --- |");

	let totalErrors = 0;
	for (const group of groups) {
		const baseMedian = group[0]?.medianMs ?? 0;
		const fullMedian = group[group.length - 1]?.medianMs ?? 0;
		const ratio = baseMedian > 0 ? `${(fullMedian / baseMedian).toFixed(2)}x` : "n/a";
		for (let i = 0; i < group.length; i++) {
			const row = group[i]!;
			totalErrors += row.errors;
			const ratioCell = i === group.length - 1 ? ratio : "-";
			const spreadCell = `${formatMs(row.iqrMs)} (${formatMs(row.minMs)}..${formatMs(row.maxMs)})`;
			console.log(
				`| ${row.workload} | ${row.scaleLabel} | ${row.samples} | ${formatMs(row.medianMs)} | ${formatMs(row.p95Ms)} | ${spreadCell} | ${formatOps(row.opsPerSec)} | ${ratioCell} | ${row.errors} | ${row.notes} |`,
			);
		}
	}

	console.log(`\nTotal errors: ${totalErrors}`);
	if (totalErrors > 0) {
		process.exitCode = 1;
	}
}

async function main(): Promise<void> {
	const theme = loadDarkTheme();
	const results = [
		await benchUsageTracker(),
		await benchGitMonitor(false),
		await benchGitMonitor(true),
		await benchBtwRender(theme, "warm"),
		await benchBtwRender(theme, "cold"),
	];
	printMarkdownReport(results);
}

await main();
