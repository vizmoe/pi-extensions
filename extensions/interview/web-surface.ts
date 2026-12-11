import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { hostname, userInfo } from "node:os";
import {
	buildGlimpseHostPayload,
	buildGlimpseHtml,
	type GlimpseGuestMessage,
	parseGlimpseGuestMessage,
} from "./glimpse-html.ts";
import type { InterviewModel } from "./state.ts";

export interface WebSurfaceCallbacks {
	onGuestMessage: (msg: GlimpseGuestMessage, clientId?: string) => void;
	onError: (errorMessage: string) => void;
}

export interface WebSurfaceStartInfo {
	port: number;
	url: string;
	token: string;
	sshHint?: string;
}

const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost)(?::([1-9]\d{0,4}))?$/i;
export const MAX_POST_BODY_BYTES = 16 * 1024 * 1024; // Headroom for single question's 4x 2MiB base64 image attachments

export function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
	if (typeof hostHeader !== "string") return false;
	const match = LOOPBACK_HOST_RE.exec(hostHeader);
	if (!match) return false;
	if (match[1] !== undefined) {
		const port = Number(match[1]);
		if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
	}
	return true;
}

function buildSshTunnelHint(port: number, env: NodeJS.ProcessEnv = process.env): string {
	let user = env.USER?.trim() || "";
	if (!user) {
		try {
			user = userInfo().username;
		} catch {
			user = "user";
		}
	}
	const host = hostname() || "remote-host";
	return `ssh -L ${port}:127.0.0.1:${port} ${user}@${host}`;
}

function listenOnPort(server: Server, port: number): Promise<number> {
	return new Promise<number>((resolve, reject) => {
		const onError = (err: NodeJS.ErrnoException) => {
			server.off("listening", onListening);
			reject(err);
		};
		const onListening = () => {
			server.off("error", onError);
			const addr = server.address();
			if (!addr || typeof addr === "string") {
				reject(new Error("Unexpected server address"));
				return;
			}
			resolve(addr.port);
		};
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(port, "127.0.0.1");
	});
}

class BodyTooLargeError extends Error {
	constructor() {
		super("Payload too large");
		this.name = "BodyTooLargeError";
	}
}

function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let total = 0;
		let tooLarge = false;
		let settled = false;

		const cleanup = () => {
			req.off("data", onData);
			req.off("end", onEnd);
			req.off("error", onError);
		};

		const onData = (chunk: Buffer) => {
			if (tooLarge) return;
			total += chunk.length;
			if (total > maxBytes) {
				tooLarge = true;
				chunks.length = 0;
				req.pause();
				if (!settled) {
					settled = true;
					cleanup();
					req.on("error", () => {});
					reject(new BodyTooLargeError());
				}
				return;
			}
			chunks.push(chunk);
		};

		const onEnd = () => {
			if (settled) return;
			settled = true;
			cleanup();
			try {
				const raw = Buffer.concat(chunks).toString("utf8");
				resolve(raw ? JSON.parse(raw) : undefined);
			} catch (err) {
				reject(err);
			}
		};

		const onError = (err: Error) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(err);
		};

		req.on("data", onData);
		req.on("end", onEnd);
		req.on("error", onError);
	});
}

/**
 * Pure-Node zero-subprocess loopback HTTP + SSE browser surface for `pi-interview`.
 *
 * Security boundaries:
 * - Binds strictly to `127.0.0.1`
 * - Rejects non-loopback `Host` headers (`403`) to prevent DNS rebinding
 * - Requires per-session cryptographic token (`401` on missing/invalid token)
 * - Serves the exact same CSP-hardened HTML projection as Glimpse
 */
export class LoopbackWebSurface {
	private server: Server | undefined;
	private disposed = false;
	private currentModel: InterviewModel | undefined;
	private lastPushedRevision = -1;
	private readonly token: string;
	private readonly sseClients = new Map<ServerResponse, string | undefined>();
	private readonly callbacks: WebSurfaceCallbacks;
	private readonly appearance: "dark" | "light";
	private readonly preferredPort: number;
	private readonly isRemote: boolean;
	private readonly env: NodeJS.ProcessEnv;
	private startInfo: WebSurfaceStartInfo | undefined;

	constructor(options: {
		callbacks: WebSurfaceCallbacks;
		appearance?: "dark" | "light";
		preferredPort?: number;
		isRemote?: boolean;
		env?: NodeJS.ProcessEnv;
	}) {
		this.callbacks = options.callbacks;
		this.appearance = options.appearance ?? "dark";
		this.preferredPort = options.preferredPort ?? 8377;
		this.isRemote = Boolean(options.isRemote);
		this.env = options.env ?? process.env;
		this.token = randomBytes(24).toString("base64url");
	}

	async start(initialModel: InterviewModel): Promise<WebSurfaceStartInfo> {
		if (this.startInfo && !this.disposed) {
			this.pushModel(initialModel);
			return this.startInfo;
		}
		this.currentModel = initialModel;
		this.lastPushedRevision = initialModel.revision;

		const server = createServer((req, res) => {
			void this.handleRequest(req, res).catch((err) => {
				const msg = err instanceof Error ? err.message : String(err);
				if (!res.headersSent && !res.writableEnded && !res.destroyed) {
					try {
						res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
						res.end(JSON.stringify({ ok: false, error: "Internal server error" }));
					} catch {
						res.destroy();
					}
				} else if (!res.destroyed) {
					res.destroy();
				}
				if (!this.disposed) {
					this.callbacks.onError(`HTTP request error: ${msg}`);
				}
			});
		});
		this.server = server;

		let boundPort: number | undefined;
		const startPort = this.preferredPort;
		if (startPort === 0) {
			boundPort = await listenOnPort(server, 0);
		} else {
			for (let offset = 0; offset < 20; offset++) {
				const candidate = startPort + offset;
				if (candidate > 65535) break;
				try {
					boundPort = await listenOnPort(server, candidate);
					break;
				} catch (err) {
					const code = (err as NodeJS.ErrnoException).code;
					if (code !== "EADDRINUSE") throw err;
				}
			}
			if (boundPort === undefined) {
				boundPort = await listenOnPort(server, 0);
			}
		}

		const url = `http://127.0.0.1:${boundPort}/?token=${this.token}`;
		const info: WebSurfaceStartInfo = {
			port: boundPort,
			url,
			token: this.token,
			...(this.isRemote ? { sshHint: buildSshTunnelHint(boundPort, this.env) } : {}),
		};
		this.startInfo = info;
		return info;
	}

	isListening(): boolean {
		return Boolean(this.server && this.startInfo && !this.disposed);
	}

	getInfo(): WebSurfaceStartInfo | undefined {
		return this.startInfo;
	}

	pushModel(model: InterviewModel, force = false, excludeClientId?: string): void {
		if (this.disposed) return;
		this.currentModel = model;
		if (!force && model.revision === this.lastPushedRevision) return;
		this.lastPushedRevision = model.revision;

		const payload = JSON.stringify(buildGlimpseHostPayload(model));
		const frame = `event: state\ndata: ${payload}\n\n`;
		for (const [client, clientId] of this.sseClients) {
			if (excludeClientId && clientId === excludeClientId) continue;
			try {
				client.write(frame);
			} catch {
				this.sseClients.delete(client);
			}
		}
	}

	notifySettled(action: string): void {
		const frame = `event: settled\ndata: ${action}\n\n`;
		for (const client of this.sseClients.keys()) {
			try {
				client.write(frame);
				client.end();
			} catch {
				// Ignore broken pipe
			}
		}
		this.sseClients.clear();
	}

	private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
		if (this.disposed || !this.currentModel) {
			res.writeHead(410, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Interview session ended.");
			return;
		}

		if (!isLoopbackHostHeader(req.headers.host)) {
			res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Forbidden: non-loopback Host header rejected.");
			return;
		}

		let parsedUrl: URL;
		try {
			parsedUrl = new URL(req.url ?? "/", `http://${req.headers.host}`);
		} catch {
			res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Bad Request: Invalid request URL.");
			return;
		}
		if (parsedUrl.hostname !== "127.0.0.1" && parsedUrl.hostname !== "localhost") {
			res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Bad Request: Invalid request URL.");
			return;
		}

		const providedToken =
			(typeof req.headers["x-interview-token"] === "string" ? req.headers["x-interview-token"] : undefined) ??
			parsedUrl.searchParams.get("token") ??
			undefined;

		if (providedToken !== this.token) {
			res.writeHead(401, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Unauthorized: missing or invalid interview token.");
			return;
		}

		if (req.method === "GET" && parsedUrl.pathname === "/") {
			const { html, csp } = buildGlimpseHtml(this.currentModel, {
				appearance: this.appearance,
				transport: "web",
				webToken: this.token,
			});
			res.writeHead(200, {
				"Content-Type": "text/html; charset=utf-8",
				"Cache-Control": "no-store",
				"Content-Security-Policy": csp,
				"X-Content-Type-Options": "nosniff",
			});
			res.end(html);
			return;
		}

		if (req.method === "GET" && parsedUrl.pathname === "/api/events") {
			const rawClientId = parsedUrl.searchParams.get("clientId")?.trim();
			const clientId = rawClientId ? rawClientId.slice(0, 64) : undefined;
			res.writeHead(200, {
				"Content-Type": "text/event-stream; charset=utf-8",
				"Cache-Control": "no-cache, no-transform",
				Connection: "keep-alive",
			});
			res.write(`event: state\ndata: ${JSON.stringify(buildGlimpseHostPayload(this.currentModel))}\n\n`);
			this.sseClients.set(res, clientId);
			req.on("close", () => {
				this.sseClients.delete(res);
			});
			return;
		}

		if (req.method === "POST" && parsedUrl.pathname === "/api/message") {
			let raw: unknown;
			try {
				raw = await readJsonBody(req, MAX_POST_BODY_BYTES);
			} catch (err) {
				const isTooLarge = err instanceof BodyTooLargeError;
				const msg = err instanceof Error ? err.message : "Bad request";
				const sock = res.socket ?? req.socket;
				res.writeHead(isTooLarge ? 413 : 400, {
					"Content-Type": "application/json; charset=utf-8",
					...(isTooLarge ? { Connection: "close" } : {}),
				});
				res.end(JSON.stringify({ ok: false, error: msg }), () => {
					if (isTooLarge && sock && !sock.destroyed) {
						sock.destroy();
					}
				});
				return;
			}

			const parsed = parseGlimpseGuestMessage(raw, this.currentModel.request);
			if (!parsed) {
				res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
				res.end(JSON.stringify({ ok: false, error: "Invalid message payload" }));
				return;
			}

			const rawOrigin =
				typeof req.headers["x-interview-client-id"] === "string"
					? req.headers["x-interview-client-id"].trim()
					: undefined;
			const originClientId = rawOrigin ? rawOrigin.slice(0, 64) : undefined;
			const isTerminal = parsed.type === "submit" || parsed.type === "cancel" || parsed.type === "decline";

			if (!isTerminal && parsed.type !== "ready" && !this.disposed) {
				this.callbacks.onGuestMessage(parsed, originClientId);
			}

			res.writeHead(200, {
				"Content-Type": "application/json; charset=utf-8",
				...(isTerminal ? { Connection: "close" } : {}),
			});
			res.end(JSON.stringify({ ok: true }), () => {
				if (isTerminal && !this.disposed) {
					try {
						this.callbacks.onGuestMessage(parsed, originClientId);
					} catch (err) {
						if (!this.disposed) {
							this.callbacks.onError(`HTTP callback error: ${err instanceof Error ? err.message : String(err)}`);
						}
					}
				}
			});
			return;
		}

		res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
		res.end("Not found");
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		for (const client of this.sseClients.keys()) {
			try {
				client.end();
			} catch {
				// Ignore
			}
		}
		this.sseClients.clear();

		const server = this.server;
		this.server = undefined;
		this.startInfo = undefined;
		if (!server) return;
		try {
			server.close();
			server.closeIdleConnections?.();
			const forceCloseTimer = setTimeout(() => {
				try {
					server.closeAllConnections?.();
				} catch {
					// Ignore close errors
				}
			}, 150);
			forceCloseTimer.unref();
		} catch {
			// Ignore close errors
		}
	}
}
