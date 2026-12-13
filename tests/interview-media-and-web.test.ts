import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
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
import interviewExtension from "../extensions/interview/index.ts";
import {
	renderMediaBlockToTuiLines,
	resolveLocalImageToDataUri,
	resolveRequestMedia,
} from "../extensions/interview/media.ts";
import {
	extractImageContentsFromOutcome,
	type InterviewOutcome,
	MAX_ATTACHMENT_BYTES,
	MAX_TOTAL_ATTACHMENT_BYTES,
	normalizeInterviewRequest,
} from "../extensions/interview/schema.ts";
import {
	countAnswerableQuestions,
	countAnsweredQuestions,
	createInitialModel,
	reduceInterview,
} from "../extensions/interview/state.ts";
import { InterviewTuiComponent } from "../extensions/interview/tui-surface.ts";
import { isLoopbackHostHeader, LoopbackWebSurface, MAX_POST_BODY_BYTES } from "../extensions/interview/web-surface.ts";

// Minimal valid 1x1 transparent PNG
const TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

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
							{
								kind: "markdown",
								title: "Summary",
								content: "## Goals\n- Keep zero subprocess\n- Support **offline** diagrams",
							},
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
			assert.ok(
				imgBlock && imgBlock.kind === "image" && imgBlock.resolvedDataUri?.startsWith("data:image/png;base64,"),
			);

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
				tui: {
					mode: "fullscreen",
					terminal: { columns: 100, rows: 32, write() {} },
					requestRender() {},
				} as unknown as TUI,
				theme: DARK_THEME,
				initialModel: model,
				callbacks: { dispatch() {}, onOpenGlimpse() {}, onOpenWeb() {} },
			});
			const rendered = comp.render(100);
			for (const l of rendered) {
				assert.ok(visibleWidth(l) <= 100);
				assert.equal(/\x1b\[(?:1|0?;\s*1|1;\d+)m/.test(l), false);
			}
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
	});
});

describe("Pure-Node loopback HTTP/SSE Web surface and remote SSH tunnel support", () => {
	it("enforces loopback Host header (403) and bearer token (401), streams SSE, and settles runInterview", async () => {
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
				custom<T>(
					factory: (tui: TUI, theme: Theme, kb: unknown, done: (res: T) => void) => Component & { dispose?(): void },
				): Promise<T> {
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

		// 4. POST /api/message submit settles runInterview atomically and closes TUI + HTTP server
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

	it("rejects out-of-range Host ports, whitespace-padded Hosts, malformed request URLs, and oversized POSTs cleanly", async () => {
		// Direct unit checks for strict isLoopbackHostHeader
		assert.equal(isLoopbackHostHeader("127.0.0.1"), true);
		assert.equal(isLoopbackHostHeader("127.0.0.1:1"), true);
		assert.equal(isLoopbackHostHeader("localhost:65535"), true);
		assert.equal(isLoopbackHostHeader("127.0.0.1:0"), false);
		assert.equal(isLoopbackHostHeader("127.0.0.1:65536"), false);
		assert.equal(isLoopbackHostHeader("127.0.0.1:99999"), false);
		assert.equal(isLoopbackHostHeader(" 127.0.0.1:8377"), false);
		assert.equal(isLoopbackHostHeader("127.0.0.1:8377 "), false);
		assert.equal(isLoopbackHostHeader("127.0.0.1 :8377"), false);
		assert.equal(isLoopbackHostHeader(undefined), false);

		const req = normalizeInterviewRequest({
			title: "Hardening Check",
			questions: [{ id: "q1", type: "text", question: "Input?" }],
		});
		const model = createInitialModel(req, { webAvailable: true });
		const serverErrors: string[] = [];
		const web = new LoopbackWebSurface({
			preferredPort: 0,
			callbacks: {
				onGuestMessage() {},
				onError(err) {
					serverErrors.push(err);
				},
			},
		});

		const rawTcpExchange = (port: number, payload: string): Promise<string> =>
			new Promise((resolve, reject) => {
				const sock = net.createConnection({ host: "127.0.0.1", port }, () => {
					sock.write(payload);
				});
				const chunks: Buffer[] = [];
				sock.on("data", (c: Buffer) => chunks.push(c));
				sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
				sock.on("error", reject);
			});

		try {
			const info = await web.start(model);

			// 1. Out-of-range Host port -> 403
			const badPort = await rawHttpRequest({
				port: info.port,
				path: `/?token=${info.token}`,
				headers: { Host: "127.0.0.1:99999" },
			});
			assert.equal(badPort.status, 403);

			// 2. Whitespace-padded Host -> 403
			const paddedHost = await rawTcpExchange(
				info.port,
				`GET /?token=${info.token} HTTP/1.1\r\nHost: 127.0.0.1 :${info.port}\r\nConnection: close\r\n\r\n`,
			);
			assert.match(paddedHost, /^HTTP\/1\.1 403 /);

			// 3. Malformed request targets -> 400 Bad Request before token check
			const badUrl1 = await rawTcpExchange(
				info.port,
				`GET //evil:99999/ HTTP/1.1\r\nHost: 127.0.0.1:${info.port}\r\nConnection: close\r\n\r\n`,
			);
			assert.match(badUrl1, /^HTTP\/1\.1 400 /);
			assert.match(badUrl1, /Invalid request URL/);

			const badUrl2 = await rawTcpExchange(
				info.port,
				`GET http://[invalid HTTP/1.1\r\nHost: 127.0.0.1:${info.port}\r\nConnection: close\r\n\r\n`,
			);
			assert.match(badUrl2, /^HTTP\/1\.1 400 /);
			assert.match(badUrl2, /Invalid request URL/);

			// 4. Oversized POST (> MAX_POST_BODY_BYTES) -> clean 413 JSON response via real fetch() without socket reset before headers
			const hugeBody = `{"v":1,"type":"sync","drafts":{"q1":{"textValue":"${"a".repeat(MAX_POST_BODY_BYTES + 64 * 1024)}"}}}`;
			const fetchRes413 = await fetch(`http://127.0.0.1:${info.port}/api/message?token=${info.token}`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Interview-Token": info.token,
				},
				body: hugeBody,
			});
			assert.equal(fetchRes413.status, 413);
			assert.deepEqual(await fetchRes413.json(), { ok: false, error: "Payload too large" });

			// 5. Server remains healthy and serves valid requests with zero unhandled errors
			const healthy = await rawHttpRequest({
				port: info.port,
				path: `/?token=${info.token}`,
				headers: { Host: `127.0.0.1:${info.port}` },
			});
			assert.equal(healthy.status, 200);
			assert.deepEqual(serverErrors, []);
		} finally {
			web.dispose();
		}

		// 6. Unexpected async error inside handleRequest returns 500 JSON and reports via onError without crashing
		const boomErrors: string[] = [];
		const boomWeb = new LoopbackWebSurface({
			preferredPort: 0,
			callbacks: {
				onGuestMessage() {
					throw new Error("boom in callback");
				},
				onError(err) {
					boomErrors.push(err);
				},
			},
		});
		try {
			const boomInfo = await boomWeb.start(model);
			const res500 = await rawHttpRequest({
				port: boomInfo.port,
				path: `/api/message?token=${boomInfo.token}`,
				method: "POST",
				headers: {
					Host: `127.0.0.1:${boomInfo.port}`,
					"Content-Type": "application/json",
					"X-Interview-Token": boomInfo.token,
				},
				body: JSON.stringify({ v: 1, type: "sync", drafts: { q1: { textValue: "trigger" } } }),
			});
			assert.equal(res500.status, 500);
			assert.deepEqual(JSON.parse(res500.body), { ok: false, error: "Internal server error" });
			assert.ok(boomErrors.some((e) => e.includes("boom in callback")));
		} finally {
			boomWeb.dispose();
		}
	});

	it("synchronizes multiple Web SSE tabs without self-echo or sibling clobber and supports >12 MiB multi-question attachments", async () => {
		const req = normalizeInterviewRequest({
			title: "Multi-Tab & Large Attachments",
			questions: [
				{ id: "q1", type: "text", label: "Q1", question: "First?" },
				{ id: "q2", type: "text", label: "Q2", question: "Second?" },
			],
		});

		let webInfo: { port: number; url: string; token: string } | undefined;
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
				custom<T>(
					factory: (tui: TUI, theme: Theme, kb: unknown, done: (res: T) => void) => Component & { dispose?(): void },
				): Promise<T> {
					return new Promise<T>((resolve) => {
						const mounted = factory(fakeTui, DARK_THEME, {}, (res) => {
							mounted.dispose?.();
							resolve(res);
						});
					});
				},
			},
		} as unknown as Pick<ExtensionContext, "mode" | "hasUI" | "ui">;

		const interviewPromise = runInterview(req, fakeCtx, {
			config: { ...DEFAULT_INTERVIEW_CONFIG, glimpse: "off", web: "always", webPort: 0, emitBell: false },
			onWebStarted: (info) => {
				webInfo = info;
			},
		});

		for (let i = 0; i < 40 && !webInfo; i++) {
			await new Promise((r) => setTimeout(r, 15));
		}
		assert.ok(webInfo);

		const openSseClient = (clientId: string) =>
			new Promise<{ events: Array<{ event: string; data: string }>; close: () => void }>((resolve, reject) => {
				const events: Array<{ event: string; data: string }> = [];
				let buf = "";
				let settledInit = false;
				const clientReq = http.get(
					{
						hostname: "127.0.0.1",
						port: webInfo!.port,
						path: `/api/events?token=${webInfo!.token}&clientId=${clientId}`,
						headers: { Host: `127.0.0.1:${webInfo!.port}` },
					},
					(res) => {
						res.on("data", (chunk: Buffer) => {
							buf += chunk.toString("utf8");
							while (buf.includes("\n\n")) {
								const idx = buf.indexOf("\n\n");
								const rawFrame = buf.slice(0, idx);
								buf = buf.slice(idx + 2);
								let event = "message";
								let data = "";
								for (const line of rawFrame.split("\n")) {
									if (line.startsWith("event: ")) event = line.slice(7);
									else if (line.startsWith("data: ")) data = line.slice(6);
								}
								events.push({ event, data });
							}
							if (!settledInit && events.length >= 1) {
								settledInit = true;
								resolve({ events, close: () => clientReq.destroy() });
							}
						});
					},
				);
				clientReq.on("error", (err) => {
					if (!settledInit) reject(err);
				});
			});

		const tab1 = await openSseClient("tab-1");
		const tab2 = await openSseClient("tab-2");
		try {
			const tab1InitCount = tab1.events.length;
			const tab2InitCount = tab2.events.length;

			// 1. tab-1 edits q1 -> tab-2 gets state broadcast, tab-1 gets NO self-echo
			const r1 = await rawHttpRequest({
				port: webInfo.port,
				path: `/api/message?token=${webInfo.token}`,
				method: "POST",
				headers: {
					Host: `127.0.0.1:${webInfo.port}`,
					"Content-Type": "application/json",
					"X-Interview-Token": webInfo.token,
					"X-Interview-Client-Id": "tab-1",
				},
				body: JSON.stringify({ v: 1, type: "sync", drafts: { q1: { textValue: "from-tab-1" } } }),
			});
			assert.equal(r1.status, 200);
			await new Promise((r) => setTimeout(r, 40));
			assert.equal(tab1.events.length, tab1InitCount, "Originating tab-1 must not receive self-echo");
			assert.equal(tab2.events.length, tab2InitCount + 1, "Peer tab-2 must receive q1 update");
			const tab2State1 = JSON.parse(tab2.events.at(-1)!.data) as { drafts: Record<string, { textValue: string }> };
			assert.equal(tab2State1.drafts.q1?.textValue, "from-tab-1");

			// 2. tab-2 edits q2 -> tab-1 gets state broadcast preserving BOTH q1 and q2, tab-2 gets NO self-echo
			const r2 = await rawHttpRequest({
				port: webInfo.port,
				path: `/api/message?token=${webInfo.token}`,
				method: "POST",
				headers: {
					Host: `127.0.0.1:${webInfo.port}`,
					"Content-Type": "application/json",
					"X-Interview-Token": webInfo.token,
					"X-Interview-Client-Id": "tab-2",
				},
				body: JSON.stringify({ v: 1, type: "sync", drafts: { q2: { textValue: "from-tab-2" } } }),
			});
			assert.equal(r2.status, 200);
			await new Promise((r) => setTimeout(r, 40));
			assert.equal(tab2.events.length, tab2InitCount + 1, "Originating tab-2 must not receive self-echo");
			assert.equal(tab1.events.length, tab1InitCount + 1, "Peer tab-1 must receive q2 update");
			const tab1State2 = JSON.parse(tab1.events.at(-1)!.data) as { drafts: Record<string, { textValue: string }> };
			assert.equal(tab1State2.drafts.q1?.textValue, "from-tab-1");
			assert.equal(tab1State2.drafts.q2?.textValue, "from-tab-2");

			// 3. Per-question attachment sync totaling >12 MiB across q1 + q2, followed by attachment-elided submit
			// Each attachment is ~1.5 MiB raw (~2 MiB base64); 4 per question = ~8 MiB per POST, >16 MiB combined!
			const chunkB64 = Buffer.alloc(1500 * 1024, 0x42).toString("base64");
			const makeAtts = (prefix: string) =>
				[1, 2, 3, 4].map((n) => ({
					id: `${prefix}-${n}`,
					name: `${prefix}-${n}.png`,
					mimeType: "image/png",
					dataBase64: chunkB64,
					bytes: 1500 * 1024,
				}));

			const attRes1 = await rawHttpRequest({
				port: webInfo.port,
				path: `/api/message?token=${webInfo.token}`,
				method: "POST",
				headers: {
					Host: `127.0.0.1:${webInfo.port}`,
					"Content-Type": "application/json",
					"X-Interview-Token": webInfo.token,
					"X-Interview-Client-Id": "tab-1",
				},
				body: JSON.stringify({ v: 1, type: "sync", drafts: { q1: { attachments: makeAtts("q1") } } }),
			});
			assert.equal(attRes1.status, 200);

			const attRes2 = await rawHttpRequest({
				port: webInfo.port,
				path: `/api/message?token=${webInfo.token}`,
				method: "POST",
				headers: {
					Host: `127.0.0.1:${webInfo.port}`,
					"Content-Type": "application/json",
					"X-Interview-Token": webInfo.token,
					"X-Interview-Client-Id": "tab-2",
				},
				body: JSON.stringify({ v: 1, type: "sync", drafts: { q2: { attachments: makeAtts("q2") } } }),
			});
			assert.equal(attRes2.status, 200);

			// Submit omits already-synced attachments -> tiny payload succeeds and preserves all 8 images!
			const submitRes = await rawHttpRequest({
				port: webInfo.port,
				path: `/api/message?token=${webInfo.token}`,
				method: "POST",
				headers: {
					Host: `127.0.0.1:${webInfo.port}`,
					"Content-Type": "application/json",
					"X-Interview-Token": webInfo.token,
					"X-Interview-Client-Id": "tab-1",
				},
				body: JSON.stringify({
					v: 1,
					type: "submit",
					drafts: {
						q1: { textValue: "from-tab-1" },
						q2: { textValue: "from-tab-2" },
					},
				}),
			});
			assert.equal(submitRes.status, 200);

			const outcome = await interviewPromise;
			assert.equal(outcome.action, "accept");
			assert.equal(outcome.surface, "web");
			if (outcome.action === "accept") {
				assert.equal(outcome.answers.q1?.type === "text" && outcome.answers.q1.value, "from-tab-1");
				assert.equal(outcome.answers.q2?.type === "text" && outcome.answers.q2.value, "from-tab-2");
				assert.equal(outcome.answers.q1?.type === "text" ? outcome.answers.q1.attachments?.length : 0, 4);
				assert.equal(outcome.answers.q2?.type === "text" ? outcome.answers.q2.attachments?.length : 0, 4);
			}
		} finally {
			tab1.close();
			tab2.close();
		}
	});

	it("supports dedicated POST /api/attachments, DELETE /api/attachments/:id, attachmentIds resolution, and 24 MiB total byte budget (413)", async () => {
		const req = normalizeInterviewRequest({
			title: "Dedicated Attachments & Budget",
			questions: [
				{ id: "q1", type: "text", label: "Q1", question: "Q1?", required: false },
				{ id: "q2", type: "text", label: "Q2", question: "Q2?", required: false },
				{ id: "q3", type: "text", label: "Q3", question: "Q3?", required: false },
				{ id: "q4", type: "text", label: "Q4", question: "Q4?", required: false },
			],
		});

		let webInfo: { port: number; url: string; token: string } | undefined;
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
				custom<T>(
					factory: (tui: TUI, theme: Theme, kb: unknown, done: (res: T) => void) => Component & { dispose?(): void },
				): Promise<T> {
					return new Promise<T>((resolve) => {
						const mounted = factory(fakeTui, DARK_THEME, {}, (res) => {
							mounted.dispose?.();
							resolve(res);
						});
					});
				},
			},
		} as unknown as Pick<ExtensionContext, "mode" | "hasUI" | "ui">;

		const interviewPromise = runInterview(req, fakeCtx, {
			config: { ...DEFAULT_INTERVIEW_CONFIG, glimpse: "off", web: "always", webPort: 0, emitBell: false },
			onWebStarted: (info) => {
				webInfo = info;
			},
		});

		for (let i = 0; i < 40 && !webInfo; i++) {
			await new Promise((r) => setTimeout(r, 15));
		}
		assert.ok(webInfo);

		const openSse = (clientId: string) =>
			new Promise<{ events: Array<{ event: string; data: string }>; close: () => void }>((resolve, reject) => {
				const events: Array<{ event: string; data: string }> = [];
				let buf = "";
				let settledInit = false;
				const clientReq = http.get(
					{
						hostname: "127.0.0.1",
						port: webInfo!.port,
						path: `/api/events?token=${webInfo!.token}&clientId=${clientId}`,
						headers: { Host: `127.0.0.1:${webInfo!.port}` },
					},
					(res) => {
						res.on("data", (chunk: Buffer) => {
							buf += chunk.toString("utf8");
							while (buf.includes("\n\n")) {
								const idx = buf.indexOf("\n\n");
								const rawFrame = buf.slice(0, idx);
								buf = buf.slice(idx + 2);
								let event = "message";
								let data = "";
								for (const line of rawFrame.split("\n")) {
									if (line.startsWith("event: ")) event = line.slice(7);
									else if (line.startsWith("data: ")) data = line.slice(6);
								}
								events.push({ event, data });
							}
							if (!settledInit && events.length >= 1) {
								settledInit = true;
								resolve({ events, close: () => clientReq.destroy() });
							}
						});
					},
				);
				clientReq.on("error", (err) => {
					if (!settledInit) reject(err);
				});
			});

		const tab1 = await openSse("tab-1");
		const tab2 = await openSse("tab-2");
		try {
			const postAtt = (body: unknown, clientId = "tab-1", tokenOverride?: string, hostOverride?: string) =>
				rawHttpRequest({
					port: webInfo!.port,
					path: tokenOverride === undefined ? `/api/attachments?token=${webInfo!.token}` : `/api/attachments`,
					method: "POST",
					headers: {
						Host: hostOverride ?? `127.0.0.1:${webInfo!.port}`,
						"Content-Type": "application/json",
						...(tokenOverride === undefined ? { "X-Interview-Token": webInfo!.token } : {}),
						"X-Interview-Client-Id": clientId,
					},
					body: JSON.stringify(body),
				});

			// 1. Auth & validation checks
			assert.equal((await postAtt({ questionId: "q1", attachment: {} }, "tab-1", "")).status, 401);
			assert.equal(
				(await postAtt({ questionId: "q1", attachment: {} }, "tab-1", undefined, "evil.example:8377")).status,
				403,
			);
			assert.equal(
				(
					await postAtt({
						questionId: "no_such_q",
						attachment: { name: "a.png", mimeType: "image/png", data: TINY_PNG_BASE64 },
					})
				).status,
				400,
			);
			assert.equal(
				(
					await postAtt({
						questionId: "q1",
						attachment: { name: "a.svg", mimeType: "image/svg+xml", data: "PHN2Zz4=" },
					})
				).status,
				400,
			);
			const over2MiB = Buffer.alloc(MAX_ATTACHMENT_BYTES + 128, 0x55).toString("base64");
			assert.equal(
				(
					await postAtt({
						questionId: "q1",
						attachment: { name: "too-big.png", mimeType: "image/png", data: over2MiB },
					})
				).status,
				413,
			);

			// 2. Upload 12 x 2 MiB across q1, q2, q3 = exact 24 MiB (MAX_TOTAL_ATTACHMENT_BYTES)
			const twoMiBB64 = Buffer.alloc(MAX_ATTACHMENT_BYTES, 0x2a).toString("base64");
			const uploadedIds: Record<string, string[]> = { q1: [], q2: [], q3: [], q4: [] };

			const tab1EventsBefore = tab1.events.length;
			const tab2EventsBefore = tab2.events.length;

			for (const qid of ["q1", "q2", "q3"] as const) {
				for (let n = 1; n <= 4; n++) {
					const explicitId = n === 1 && qid === "q1" ? undefined : `${qid}-att-${n}`;
					const res = await postAtt({
						questionId: qid,
						attachment: {
							...(explicitId ? { id: explicitId } : {}),
							name: `${qid}-${n}.png`,
							mimeType: "image/png",
							data: twoMiBB64,
						},
					});
					assert.equal(res.status, 200);
					const json = JSON.parse(res.body) as {
						ok: boolean;
						id: string;
						bytes: number;
						totalBytes: number;
						maxTotalBytes: number;
					};
					assert.equal(json.ok, true);
					assert.ok(json.id.length > 0);
					assert.equal(json.bytes, MAX_ATTACHMENT_BYTES);
					assert.equal(json.maxTotalBytes, MAX_TOTAL_ATTACHMENT_BYTES);
					uploadedIds[qid]!.push(json.id);
				}
			}

			await new Promise((r) => setTimeout(r, 40));
			assert.equal(tab1.events.length, tab1EventsBefore, "Uploading tab must not receive SSE self-echo");
			assert.ok(tab2.events.length > tab2EventsBefore, "Peer tab must receive SSE update for uploaded attachments");

			// 3. Per-question limit (5th on q1) returns 400; 13th across interview on q4 returns 413 (budget exceeded)
			const fifthQ1 = await postAtt({
				questionId: "q1",
				attachment: { name: "q1-5.png", mimeType: "image/png", data: TINY_PNG_BASE64 },
			});
			assert.equal(fifthQ1.status, 400);

			const overTotalRes = await postAtt({
				questionId: "q4",
				attachment: { id: "q4-over", name: "q4.png", mimeType: "image/png", data: TINY_PNG_BASE64 },
			});
			assert.equal(overTotalRes.status, 413);
			const overTotalJson = JSON.parse(overTotalRes.body) as {
				ok: boolean;
				error: string;
				totalBytes: number;
				maxTotalBytes: number;
			};
			assert.equal(overTotalJson.ok, false);
			assert.match(overTotalJson.error, /budget/i);
			assert.equal(overTotalJson.totalBytes, MAX_TOTAL_ATTACHMENT_BYTES);
			assert.equal(overTotalJson.maxTotalBytes, MAX_TOTAL_ATTACHMENT_BYTES);

			// 4. DELETE one 2 MiB attachment from q1 -> frees budget -> upload on q4 succeeds (200 OK)
			const deletedId = uploadedIds.q1!.shift()!;
			const delRes = await rawHttpRequest({
				port: webInfo.port,
				path: `/api/attachments/${encodeURIComponent(deletedId)}?token=${webInfo.token}`,
				method: "DELETE",
				headers: {
					Host: `127.0.0.1:${webInfo.port}`,
					"X-Interview-Token": webInfo.token,
					"X-Interview-Client-Id": "tab-1",
				},
			});
			assert.equal(delRes.status, 200);
			const delJson = JSON.parse(delRes.body) as { ok: boolean; id: string; totalBytes: number };
			assert.equal(delJson.ok, true);
			assert.equal(delJson.id, deletedId);
			assert.equal(delJson.totalBytes, 22 * 1024 * 1024);

			const q4Upload = await postAtt({
				questionId: "q4",
				attachment: { id: "q4-shot", name: "q4-shot.png", mimeType: "image/png", data: TINY_PNG_BASE64 },
			});
			assert.equal(q4Upload.status, 200);
			const q4Json = JSON.parse(q4Upload.body) as { ok: boolean; id: string; bytes: number; totalBytes: number };
			assert.equal(q4Json.ok, true);
			assert.equal(q4Json.id, "q4-shot");
			assert.equal(q4Json.totalBytes, 22 * 1024 * 1024 + q4Json.bytes);
			uploadedIds.q4!.push("q4-shot");

			// 5. Submit with attachmentIds (including unknown ID + cross-question ID that must be ignored!)
			const submitRes = await rawHttpRequest({
				port: webInfo.port,
				path: `/api/message?token=${webInfo.token}`,
				method: "POST",
				headers: {
					Host: `127.0.0.1:${webInfo.port}`,
					"Content-Type": "application/json",
					"X-Interview-Token": webInfo.token,
					"X-Interview-Client-Id": "tab-1",
				},
				body: JSON.stringify({
					v: 1,
					type: "submit",
					drafts: {
						q1: {
							textValue: "q1 done",
							attachmentIds: [...uploadedIds.q1!, "unknown-id", uploadedIds.q2![0]!],
						},
						q2: { textValue: "q2 done", attachmentIds: uploadedIds.q2! },
						q3: { textValue: "q3 done", attachmentIds: uploadedIds.q3! },
						q4: { textValue: "q4 done", attachmentIds: uploadedIds.q4! },
					},
				}),
			});
			assert.equal(submitRes.status, 200);

			const outcome = await interviewPromise;
			assert.equal(outcome.action, "accept");
			assert.equal(outcome.surface, "web");
			if (outcome.action === "accept") {
				assert.equal(outcome.answers.q1?.type === "text" ? outcome.answers.q1.attachments?.length : 0, 3);
				assert.equal(outcome.answers.q2?.type === "text" ? outcome.answers.q2.attachments?.length : 0, 4);
				assert.equal(outcome.answers.q3?.type === "text" ? outcome.answers.q3.attachments?.length : 0, 4);
				assert.equal(outcome.answers.q4?.type === "text" ? outcome.answers.q4.attachments?.length : 0, 1);
				assert.equal(
					outcome.answers.q4?.type === "text" ? outcome.answers.q4.attachments?.[0]?.dataBase64 : "",
					TINY_PNG_BASE64,
				);
			}
		} finally {
			tab1.close();
			tab2.close();
		}
	});

	it("returns 409 Conflict when a peer tab edits the same question with stale baseRevision while allowing edits to different questions", async () => {
		const req = normalizeInterviewRequest({
			title: "Optimistic Concurrency",
			questions: [
				{ id: "q1", type: "text", label: "First", question: "First?" },
				{ id: "q2", type: "text", label: "Second", question: "Second?" },
			],
		});

		let webInfo: { port: number; url: string; token: string } | undefined;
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
				custom<T>(
					factory: (tui: TUI, theme: Theme, kb: unknown, done: (res: T) => void) => Component & { dispose?(): void },
				): Promise<T> {
					return new Promise<T>((resolve) => {
						const mounted = factory(fakeTui, DARK_THEME, {}, (res) => {
							mounted.dispose?.();
							resolve(res);
						});
					});
				},
			},
		} as unknown as Pick<ExtensionContext, "mode" | "hasUI" | "ui">;

		const interviewPromise = runInterview(req, fakeCtx, {
			config: { ...DEFAULT_INTERVIEW_CONFIG, glimpse: "off", web: "always", webPort: 0, emitBell: false },
			onWebStarted: (info) => {
				webInfo = info;
			},
		});

		for (let i = 0; i < 40 && !webInfo; i++) {
			await new Promise((r) => setTimeout(r, 15));
		}
		assert.ok(webInfo);

		const postMsg = (clientId: string, body: unknown) =>
			rawHttpRequest({
				port: webInfo!.port,
				path: `/api/message?token=${webInfo!.token}`,
				method: "POST",
				headers: {
					Host: `127.0.0.1:${webInfo!.port}`,
					"Content-Type": "application/json",
					"X-Interview-Token": webInfo!.token,
					"X-Interview-Client-Id": clientId,
				},
				body: JSON.stringify(body),
			});

		// 1. Tab 1 edits q1 at baseRevision 0 -> 200 OK
		const r1 = await postMsg("tab-1", {
			v: 1,
			type: "sync",
			baseRevision: 0,
			drafts: { q1: { textValue: "tab-1-wins" } },
		});
		assert.equal(r1.status, 200);
		const j1 = JSON.parse(r1.body) as { ok: boolean; revision: number };
		assert.equal(j1.ok, true);
		assert.ok(j1.revision >= 1);

		// 2. Tab 2 edits SAME question q1 with stale baseRevision 0 -> 409 Conflict, preserves Tab 1's answer!
		const rConflict = await postMsg("tab-2", {
			v: 1,
			type: "sync",
			baseRevision: 0,
			drafts: { q1: { textValue: "tab-2-stale-overwrite" } },
		});
		assert.equal(rConflict.status, 409);
		const jConflict = JSON.parse(rConflict.body) as {
			ok: boolean;
			conflict: boolean;
			conflictQuestionIds: string[];
			state: { revision: number; drafts: Record<string, { textValue: string }> };
		};
		assert.equal(jConflict.ok, false);
		assert.equal(jConflict.conflict, true);
		assert.deepEqual(jConflict.conflictQuestionIds, ["q1"]);
		assert.equal(jConflict.state.drafts.q1?.textValue, "tab-1-wins");

		// 3. Tab 2 edits DIFFERENT question q2 STILL with stale baseRevision 0 -> 200 OK!
		const rDiffQ = await postMsg("tab-2", {
			v: 1,
			type: "sync",
			baseRevision: 0,
			drafts: { q2: { textValue: "tab-2-on-q2" } },
		});
		assert.equal(rDiffQ.status, 200);

		// 4. Tab 1 editing q1 again with baseRevision 0 must NOT self-conflict
		const rSelf = await postMsg("tab-1", {
			v: 1,
			type: "sync",
			baseRevision: 0,
			drafts: { q1: { textValue: "tab-1-refined" } },
		});
		assert.equal(rSelf.status, 200);

		// 5. Submit preserves Tab 1's q1 and Tab 2's q2
		const rSubmit = await postMsg("tab-1", {
			v: 1,
			type: "submit",
			drafts: {},
		});
		assert.equal(rSubmit.status, 200);

		const outcome = await interviewPromise;
		assert.equal(outcome.action, "accept");
		if (outcome.action === "accept") {
			assert.equal(outcome.answers.q1?.type === "text" && outcome.answers.q1.value, "tab-1-refined");
			assert.equal(outcome.answers.q2?.type === "text" && outcome.answers.q2.value, "tab-2-on-q2");
		}
	});
});
