import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import {
	type ExtensionAPI,
	type ExtensionContext,
	Theme,
	type ThemeBg,
	type ThemeColor,
} from "@earendil-works/pi-coding-agent";
import { type Component, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import {
	DEFAULT_INTERVIEW_CONFIG,
	type GlimpseModuleLike,
	type GlimpseOpenOptions,
	type GlimpseWindowLike,
	probeInterviewCapabilities,
} from "../extensions/interview/config.ts";
import { runInterview } from "../extensions/interview/controller.ts";
import { parseGlimpseGuestMessage } from "../extensions/interview/glimpse-html.ts";
import { GlimpseSurface } from "../extensions/interview/glimpse-surface.ts";
import interviewExtension, { saveInterviewSnapshotFile } from "../extensions/interview/index.ts";
import {
	buildStandaloneSnapshotHtml,
	renderMediaBlockToTuiLines,
	resolveLocalImageToDataUri,
	resolveRequestMedia,
} from "../extensions/interview/media.ts";
import {
	extractImageContentsFromOutcome,
	type InterviewOutcome,
	normalizeInterviewRequest,
} from "../extensions/interview/schema.ts";
import {
	countAnswerableQuestions,
	countAnsweredQuestions,
	createInitialModel,
	reduceInterview,
} from "../extensions/interview/state.ts";
import { InterviewTuiComponent } from "../extensions/interview/tui-surface.ts";
import { LoopbackWebSurface } from "../extensions/interview/web-surface.ts";

// Minimal valid 1x1 transparent PNG
const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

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

function rawHttpRequest(options: {
	port: number;
	path: string;
	method?: string;
	headers?: Record<string, string>;
	body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
	return new Promise((resolve, reject) => {
		const req = http.request(
			{
				hostname: "127.0.0.1",
				port: options.port,
				path: options.path,
				method: options.method ?? "GET",
				headers: options.headers,
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (c: Buffer) => chunks.push(c));
				res.on("end", () =>
					resolve({
						status: res.statusCode ?? 0,
						headers: res.headers,
						body: Buffer.concat(chunks).toString("utf8"),
					}),
				);
			},
		);
		req.on("error", reject);
		if (options.body) req.write(options.body);
		req.end();
	});
}

describe("Glimpse floating/noDock window defaults, rich media resolution, and multimodal ImageContent", () => {
	it("passes floating=true and noDock=true by default to glimpseui.open()", () => {
		assert.equal(DEFAULT_INTERVIEW_CONFIG.glimpseFloating, true);
		assert.equal(DEFAULT_INTERVIEW_CONFIG.glimpseNoDock, true);
		assert.equal(DEFAULT_INTERVIEW_CONFIG.glimpseFrameless, false);

		let capturedOpts: GlimpseOpenOptions | undefined;
		const mod: GlimpseModuleLike = {
			open(_html, opts) {
				capturedOpts = opts;
				const win = new EventEmitter() as EventEmitter & GlimpseWindowLike;
				win.send = () => {};
				win.close = () => {};
				return win;
			},
		};
		const req = normalizeInterviewRequest({
			title: "Float Check",
			questions: [{ id: "ok", type: "confirm", question: "Continue?" }],
		});
		const model = createInitialModel(req, { glimpseAvailable: true });
		const surface = new GlimpseSurface(mod, DEFAULT_INTERVIEW_CONFIG, {
			onGuestMessage() {},
			onWindowClosed() {},
			onError() {},
		});
		surface.open(model);
		assert.equal(capturedOpts?.floating, true);
		assert.equal(capturedOpts?.noDock, true);
		assert.equal(capturedOpts?.frameless, false);
		assert.equal(capturedOpts?.openLinks, false);
		surface.dispose();
	});

	it("resolves all 8 rich media kinds (local PNG, Mermaid via lovely-mermaid, chart, table, diff, code, markdown, sandboxed html) and renders zero-overflow TUI", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-interview-media-"));
		try {
			const pngPath = join(dir, "mockup.png");
			writeFileSync(pngPath, Buffer.from(TINY_PNG_BASE64, "base64"));
			const fakePngPath = join(dir, "fake.png");
			writeFileSync(fakePngPath, "not-actually-a-png", "utf8");

			// Security check on local image loader
			assert.ok(resolveLocalImageToDataUri(pngPath, dir).dataUri?.startsWith("data:image/png;base64,"));
			assert.ok(resolveLocalImageToDataUri("https://evil.example/x.png", dir).error);
			assert.ok(resolveLocalImageToDataUri(fakePngPath, dir).error);

			const req = normalizeInterviewRequest({
				title: "Rich Media Review",
				questions: [
					{
						id: "overview",
						type: "info",
						label: "Overview",
						question: "System architecture and benchmark context",
						media: [
							{ kind: "markdown", title: "Summary", content: "## Goals\n- Keep zero subprocess\n- Support **offline** diagrams" },
							{ kind: "mermaid", title: "Flow", content: "graph LR\n  Client[Client] --> Cache[Cache] --> DB[DB]" },
							{
								kind: "table",
								title: "Comparison",
								headers: ["Backend", "P95", "Deps"],
								rows: [
									["LRU", "1ms", "0"],
									["Disk", "8ms", "0"],
								],
							},
							{
								kind: "chart",
								title: "Latency",
								chartType: "bar",
								labels: ["Direct", "Cached"],
								series: [{ name: "P95", values: [120, 2] }],
								unit: "ms",
							},
							{ kind: "diff", title: "Patch", content: "@@ -1 +1,2 @@\n-old();\n+new();\n+verify();" },
							{ kind: "code", title: "Config", language: "ts", content: "export const limit = 50;" },
							{ kind: "image", title: "Mockup", src: pngPath, alt: "UI Mockup" },
							{ kind: "html", title: "Widget", content: "<div style='padding:8px'>Sandboxed card</div>" },
						],
					},
					{
						id: "pick",
						type: "single",
						label: "Pick",
						question: "Choose implementation",
						options: [{ label: "LRU" }, { label: "Disk" }],
					},
				],
			});

			const resolved = await resolveRequestMedia(req, dir);
			const overviewMedia = resolved.questions[0]!.media!;
			const mermaidBlock = overviewMedia.find((m) => m.kind === "mermaid");
			assert.ok(mermaidBlock && mermaidBlock.kind === "mermaid" && (mermaidBlock.asciiLines?.length ?? 0) > 0);
			const imgBlock = overviewMedia.find((m) => m.kind === "image");
			assert.ok(imgBlock && imgBlock.kind === "image" && imgBlock.resolvedDataUri?.startsWith("data:image/png;base64,"));

			// Info panel does not count toward answerable questions
			assert.equal(countAnswerableQuestions(resolved), 1);
			const model = createInitialModel(resolved, { glimpseAvailable: true, webAvailable: true });
			assert.equal(countAnsweredQuestions(model), 0);

			// Every media block renders in TUI with zero overflow, zero bold SGR, zero U+2026
			for (const width of [60, 100]) {
				for (const block of overviewMedia) {
					const lines = renderMediaBlockToTuiLines(block, DARK_THEME, width);
					for (const line of lines) {
						assert.ok(visibleWidth(line) <= width, `${block.kind} overflowed ${width}: ${visibleWidth(line)}`);
						assert.equal(/\x1b\[(?:1|0?;\s*1|1;\d+)m/.test(line), false, `${block.kind} had bold SGR`);
						assert.equal(stripVTControlCharacters(line).includes("\u2026"), false);
					}
				}
			}

			// Full TUI component renders info tab + media cleanly
			const comp = new InterviewTuiComponent({
				tui: { mode: "fullscreen", terminal: { columns: 100, rows: 32, write() {} }, requestRender() {} } as unknown as TUI,
				theme: DARK_THEME,
				initialModel: model,
				callbacks: { dispatch() {}, onOpenGlimpse() {}, onOpenWeb() {} },
			});
			const rendered = comp.render(100);
			for (const l of rendered) {
				assert.ok(visibleWidth(l) <= 100);
				assert.equal(/\x1b\[(?:1|0?;\s*1|1;\d+)m/.test(l), false);
			}

			// Standalone HTML snapshot contains table, resolved PNG, and sandbox="" iframe
			const snapHtml = buildStandaloneSnapshotHtml(resolved, undefined);
			assert.ok(snapHtml.includes("data:image/png;base64,"));
			assert.ok(snapHtml.includes('<iframe sandbox=""'));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("sanitizes image attachments and emits native Pi ImageContent blocks from interview tool execute()", async () => {
		const req = normalizeInterviewRequest({
			title: "Attachment Check",
			questions: [{ id: "bug", type: "text", label: "Bug", question: "Describe or paste screenshot" }],
		});

		// Reject disallowed MIME (SVG/HTML) and accept valid PNG
		const parsed = parseGlimpseGuestMessage(
			{
				v: 1,
				type: "submit",
				drafts: {
					bug: {
						textValue: "See screenshot",
						attachments: [
							{ id: "bad1", name: "x.svg", mimeType: "image/svg+xml", dataBase64: "PHN2Zz4=", bytes: 5 },
							{ id: "ok1", name: "shot.png", mimeType: "image/png", dataBase64: TINY_PNG_BASE64, bytes: 68 },
						],
					},
				},
			},
			req,
		);
		assert.ok(parsed && parsed.type === "submit");
		assert.equal(parsed.drafts.bug?.attachments?.length, 1);
		assert.equal(parsed.drafts.bug?.attachments?.[0]?.id, "ok1");

		let model = createInitialModel(req);
		model = reduceInterview(model, { type: "apply_external_draft", drafts: parsed.drafts });
		model = reduceInterview(model, { type: "submit", surface: "glimpse" });
		assert.equal(model.settled?.action, "accept");

		const outcome: InterviewOutcome = {
			action: "accept",
			surface: "glimpse",
			answers: {
				bug: {
					type: "text",
					value: "See screenshot",
					attachments: parsed.drafts.bug!.attachments,
				},
			},
			elapsedMs: 120,
		};
		const images = extractImageContentsFromOutcome(outcome);
		assert.equal(images.length, 1);
		assert.equal(images[0]!.type, "image");
		assert.equal(images[0]!.mimeType, "image/png");
		assert.equal(images[0]!.data, TINY_PNG_BASE64);

		// Verify snapshot file export writes valid offline HTML
		const dir = mkdtempSync(join(tmpdir(), "pi-interview-snap-"));
		try {
			const outPath = saveInterviewSnapshotFile(req, outcome, { snapshotDir: dir });
			const saved = readFileSync(outPath, "utf8");
			assert.ok(saved.includes("Attachment Check"));
			assert.ok(saved.includes(TINY_PNG_BASE64));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("Pure-Node loopback HTTP/SSE Web surface and remote SSH tunnel support", () => {
	it("enforces loopback Host header (403) and bearer token (401), streams SSE, serves /snapshot, and settles runInterview", async () => {
		const req = normalizeInterviewRequest({
			title: "Remote Web Test",
			questions: [
				{
					id: "choice",
					type: "single",
					label: "Choice",
					question: "Pick via browser",
					options: [
						{ label: "Fast", value: "fast" },
						{ label: "Safe", value: "safe" },
					],
				},
			],
		});

		// Capability probe in SSH mode with web="auto" auto-starts Web and skips Glimpse
		const sshCaps = await probeInterviewCapabilities({
			mode: "tui",
			hasUI: true,
			config: { ...DEFAULT_INTERVIEW_CONFIG, web: "auto" },
			env: { SSH_CONNECTION: "10.0.0.1 51234 10.0.0.2 22", USER: "dev" },
			platform: "darwin",
		});
		assert.equal(sshCaps.isRemote, true);
		assert.equal(sshCaps.glimpseAvailable, false);
		assert.equal(sshCaps.webAvailable, true);
		assert.equal(sshCaps.shouldAutoStartWeb, true);
		assert.equal(sshCaps.recommendedTransport, "tui+web");

		let mounted: (Component & { handleInput?(d: string): void; dispose?(): void }) | undefined;
		let webInfo: { port: number; url: string; token: string; sshHint?: string } | undefined;
		const fakeTui = {
			mode: "fullscreen",
			terminal: { columns: 100, rows: 32, write() {} },
			requestRender() {},
		} as unknown as TUI;
		const fakeCtx = {
			mode: "tui" as const,
			hasUI: true,
			ui: {
				theme: DARK_THEME,
				custom<T>(factory: (tui: TUI, theme: Theme, kb: unknown, done: (res: T) => void) => Component & { dispose?(): void }): Promise<T> {
					return new Promise<T>((resolve) => {
						mounted = factory(fakeTui, DARK_THEME, {}, (res) => {
							mounted?.dispose?.();
							mounted = undefined;
							resolve(res);
						});
					});
				},
			},
		} as unknown as Pick<ExtensionContext, "mode" | "hasUI" | "ui">;

		const interviewPromise = runInterview(req, fakeCtx, {
			config: { ...DEFAULT_INTERVIEW_CONFIG, glimpse: "off", web: "auto", webPort: 0, emitBell: false },
			env: { SSH_CONNECTION: "10.0.0.1 51234 10.0.0.2 22", USER: "dev" },
			onWebStarted: (info) => {
				webInfo = info;
			},
		});

		// Wait for ephemeral loopback HTTP server to bind
		for (let i = 0; i < 40 && !webInfo; i++) {
			await new Promise((r) => setTimeout(r, 15));
		}
		assert.ok(webInfo, "Expected loopback web server to start automatically in remote SSH web=auto mode");
		assert.match(webInfo.sshHint ?? "", new RegExp(`ssh -L ${webInfo.port}:127\\.0\\.0\\.1:${webInfo.port}`));

		// 1. Non-loopback Host header rejected with 403
		const rebindRes = await rawHttpRequest({
			port: webInfo.port,
			path: `/?token=${webInfo.token}`,
			headers: { Host: "attacker.evil:8377" },
		});
		assert.equal(rebindRes.status, 403);

		// 2. Missing token rejected with 401
		const unauthRes = await rawHttpRequest({
			port: webInfo.port,
			path: "/",
			headers: { Host: `127.0.0.1:${webInfo.port}` },
		});
		assert.equal(unauthRes.status, 401);

		// 3. Valid GET / returns CSP-hardened HTML with web transport
		const okHtml = await rawHttpRequest({
			port: webInfo.port,
			path: `/?token=${webInfo.token}`,
			headers: { Host: `127.0.0.1:${webInfo.port}` },
		});
		assert.equal(okHtml.status, 200);
		assert.ok(String(okHtml.headers["content-security-policy"] ?? "").includes("connect-src 'self'"));
		assert.ok(okHtml.body.includes("Remote Web Test"));

		// 4. Valid GET /snapshot returns downloadable offline HTML
		const snapRes = await rawHttpRequest({
			port: webInfo.port,
			path: `/snapshot?token=${webInfo.token}`,
			headers: { Host: `127.0.0.1:${webInfo.port}` },
		});
		assert.equal(snapRes.status, 200);
		assert.match(String(snapRes.headers["content-disposition"] ?? ""), /attachment; filename=/);

		// 5. POST /api/message submit settles runInterview atomically and closes TUI + HTTP server
		const submitRes = await rawHttpRequest({
			port: webInfo.port,
			path: `/api/message?token=${webInfo.token}`,
			method: "POST",
			headers: {
				Host: `127.0.0.1:${webInfo.port}`,
				"Content-Type": "application/json",
				"X-Interview-Token": webInfo.token,
			},
			body: JSON.stringify({
				v: 1,
				type: "submit",
				drafts: { choice: { singleSelected: "safe" } },
			}),
		});
		assert.equal(submitRes.status, 200);

		const outcome = await interviewPromise;
		assert.equal(outcome.action, "accept");
		assert.equal(outcome.surface, "web");
		assert.equal(mounted, undefined);
		if (outcome.action === "accept") {
			assert.equal(outcome.answers.choice?.type === "single" && outcome.answers.choice.selected, "safe");
		}
	});

	it("pushes live state snapshots over SSE and cleans up cleanly on dispose()", async () => {
		const req = normalizeInterviewRequest({
			title: "SSE Test",
			questions: [{ id: "q1", type: "text", question: "Say hi" }],
		});
		const model = createInitialModel(req, { webAvailable: true });
		const web = new LoopbackWebSurface({
			preferredPort: 0,
			callbacks: { onGuestMessage() {}, onError() {} },
		});
		try {
			const info = await web.start(model);
			const received = await new Promise<string>((resolve, reject) => {
				const client = http.get(
					{
						hostname: "127.0.0.1",
						port: info.port,
						path: `/api/events?token=${info.token}`,
						headers: { Host: `127.0.0.1:${info.port}` },
					},
					(res) => {
						let buf = "";
						res.on("data", (chunk: Buffer) => {
							buf += chunk.toString("utf8");
							if (buf.includes("hello-sse")) {
								client.destroy();
								resolve(buf);
							}
						});
						setTimeout(() => {
							const updated = reduceInterview(model, { type: "set_text", questionId: "q1", value: "hello-sse" });
							web.pushModel(updated);
						}, 30);
					},
				);
				client.on("error", reject);
			});
			assert.ok(received.includes("event: state"));
			assert.ok(received.includes("hello-sse"));
		} finally {
			web.dispose();
		}

		// Verify /interview float, nodock, web commands register cleanly
		const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
		const notes: string[] = [];
		interviewExtension({
			events: { on() {}, emit() {} },
			on() {},
			registerTool() {},
			registerCommand(name: string, opts: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
				commands.set(name, opts);
			},
		} as unknown as ExtensionAPI);
		const ctx = {
			mode: "tui" as const,
			hasUI: true,
			cwd: process.cwd(),
			sessionManager: { getCwd: () => process.cwd() },
			ui: {
				notify(m: string) {
					notes.push(m);
				},
			},
		} as unknown as ExtensionContext;
		await commands.get("interview")!.handler("float off", ctx);
		await commands.get("interview")!.handler("nodock off", ctx);
		await commands.get("interview")!.handler("web auto", ctx);
		assert.ok(notes.some((n) => n.includes("floating -> off")));
		assert.ok(notes.some((n) => n.includes("noDock -> off")));
		assert.ok(notes.some((n) => n.includes("web mode -> auto")));
	});
});
