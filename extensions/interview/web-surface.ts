import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { hostname, userInfo } from "node:os";
import {
	buildGlimpseHostPayload,
	buildGlimpseHtml,
	type GlimpseGuestMessage,
	parseGlimpseGuestMessage,
	validateIncomingAttachment,
} from "./glimpse-html.ts";
import { type InterviewAttachment, MAX_ATTACHMENTS_PER_QUESTION, MAX_TOTAL_ATTACHMENT_BYTES } from "./schema.ts";
import { decodedBase64Bytes, type InterviewModel } from "./state.ts";

export interface WebSurfaceCallbacks {
	onGuestMessage: (msg: GlimpseGuestMessage, clientId?: string) => void;
	onAttachmentAdd?: (questionId: string, attachment: InterviewAttachment, clientId?: string) => void;
	onAttachmentRemove?: (questionId: string, attachmentId: string, clientId?: string) => void;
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
export const MAX_ATTACHMENT_UPLOAD_BODY_BYTES = 4 * 1024 * 1024; // Headroom for single 2MiB base64 upload + JSON wrapper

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
	private readonly uploadedAttachments = new Map<string, { questionId: string; attachment: InterviewAttachment }>();
	private readonly removedAttachmentIds = new Set<string>();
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
		const prevModel = this.currentModel;
		this.currentModel = model;

		// Reconcile uploadedAttachments when an attachment previously present in model is removed via TUI/Glimpse/sync.
		if (prevModel) {
			const presentInNext = new Set<string>();
			for (const d of Object.values(model.drafts)) {
				for (const att of d.attachments) {
					presentInNext.add(att.id);
					this.removedAttachmentIds.delete(att.id);
				}
			}
			for (const d of Object.values(prevModel.drafts)) {
				for (const att of d.attachments) {
					if (!presentInNext.has(att.id)) {
						this.uploadedAttachments.delete(att.id);
					}
				}
			}
		}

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

	private getEffectiveAttachmentMap(): Map<string, { questionId: string; attachment: InterviewAttachment }> {
		const map = new Map<string, { questionId: string; attachment: InterviewAttachment }>();
		if (this.currentModel) {
			for (const [qid, draft] of Object.entries(this.currentModel.drafts)) {
				for (const att of draft.attachments) {
					if (!this.removedAttachmentIds.has(att.id)) {
						map.set(att.id, { questionId: qid, attachment: att });
					}
				}
			}
		}
		for (const [id, entry] of this.uploadedAttachments) {
			map.set(id, entry);
		}
		return map;
	}

	private computeEffectiveTotalBytes(excludeId?: string): number {
		let total = 0;
		for (const [id, entry] of this.getEffectiveAttachmentMap()) {
			if (excludeId && id === excludeId) continue;
			total += Math.max(entry.attachment.bytes, decodedBase64Bytes(entry.attachment.dataBase64));
		}
		return total;
	}

	private countEffectiveAttachmentsForQuestion(questionId: string, excludeId?: string): number {
		let count = 0;
		for (const [id, entry] of this.getEffectiveAttachmentMap()) {
			if (excludeId && id === excludeId) continue;
			if (entry.questionId === questionId) count += 1;
		}
		return count;
	}

	private extractOriginClientId(req: IncomingMessage): string | undefined {
		const rawOrigin =
			typeof req.headers["x-interview-client-id"] === "string"
				? req.headers["x-interview-client-id"].trim()
				: undefined;
		return rawOrigin ? rawOrigin.slice(0, 64) : undefined;
	}

	private async readJsonBodyOrRespondError(
		req: IncomingMessage,
		res: ServerResponse,
		maxBytes: number,
	): Promise<{ ok: true; body: unknown } | { ok: false }> {
		try {
			const body = await readJsonBody(req, maxBytes);
			return { ok: true, body };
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
			return { ok: false };
		}
	}

	private resolveAttachmentReferences(parsed: Extract<GlimpseGuestMessage, { type: "sync" | "submit" }>): void {
		if (!this.currentModel) return;
		for (const [qid, patch] of Object.entries(parsed.drafts)) {
			const question = this.currentModel.request.questions.find((q) => q.id === qid);
			if (!question?.allowAttachments) {
				delete patch.attachmentIds;
				continue;
			}
			if (!Array.isArray(patch.attachmentIds)) continue;

			const resolved: InterviewAttachment[] = [];
			const seen = new Set<string>();
			const currentDraftAtts = this.currentModel.drafts[qid]?.attachments ?? [];
			for (const id of patch.attachmentIds) {
				if (resolved.length >= MAX_ATTACHMENTS_PER_QUESTION) break;
				if (seen.has(id)) continue;
				const uploaded = this.uploadedAttachments.get(id);
				const match =
					uploaded && uploaded.questionId === qid
						? uploaded.attachment
						: this.removedAttachmentIds.has(id)
							? undefined
							: currentDraftAtts.find((a) => a.id === id);
				if (match) {
					seen.add(match.id);
					resolved.push(match);
				}
			}
			if (Array.isArray(patch.attachments)) {
				for (const inlineAtt of patch.attachments) {
					if (resolved.length >= MAX_ATTACHMENTS_PER_QUESTION) break;
					if (!seen.has(inlineAtt.id)) {
						seen.add(inlineAtt.id);
						resolved.push(inlineAtt);
					}
				}
			}
			patch.attachments = resolved;
			delete patch.attachmentIds;
		}
	}

	private async handleAttachmentUpload(req: IncomingMessage, res: ServerResponse): Promise<void> {
		if (!this.currentModel) return;
		const read = await this.readJsonBodyOrRespondError(req, res, MAX_ATTACHMENT_UPLOAD_BODY_BYTES);
		if (!read.ok) return;

		const rec =
			read.body !== null && typeof read.body === "object" && !Array.isArray(read.body)
				? (read.body as Record<string, unknown>)
				: undefined;
		if (!rec || typeof rec.questionId !== "string") {
			res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
			res.end(JSON.stringify({ ok: false, error: "Missing questionId" }));
			return;
		}

		const question = this.currentModel.request.questions.find((q) => q.id === rec.questionId);
		if (!question) {
			res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
			res.end(JSON.stringify({ ok: false, error: "Unknown questionId" }));
			return;
		}
		if (!question.allowAttachments) {
			res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
			res.end(JSON.stringify({ ok: false, error: "Attachments are not enabled for this question" }));
			return;
		}

		const validated = validateIncomingAttachment(rec.attachment, { generateIdIfMissing: true });
		if (!validated.ok) {
			res.writeHead(validated.status, { "Content-Type": "application/json; charset=utf-8" });
			res.end(JSON.stringify({ ok: false, error: validated.error }));
			return;
		}
		const clean = validated.attachment;

		const existing = this.getEffectiveAttachmentMap().get(clean.id);
		if (existing && existing.questionId !== question.id) {
			res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
			res.end(JSON.stringify({ ok: false, error: "Attachment ID already belongs to another question" }));
			return;
		}

		const qCount = this.countEffectiveAttachmentsForQuestion(question.id, clean.id);
		if (qCount >= MAX_ATTACHMENTS_PER_QUESTION) {
			res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
			res.end(JSON.stringify({ ok: false, error: `At most ${MAX_ATTACHMENTS_PER_QUESTION} images per question.` }));
			return;
		}

		const existingTotalBytes = this.computeEffectiveTotalBytes(clean.id);
		if (existingTotalBytes + clean.bytes > MAX_TOTAL_ATTACHMENT_BYTES) {
			const maxMiB = Math.round(MAX_TOTAL_ATTACHMENT_BYTES / (1024 * 1024));
			res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
			res.end(
				JSON.stringify({
					ok: false,
					error: `Total attachment budget exceeded (max ${maxMiB} MiB across all questions).`,
					totalBytes: existingTotalBytes,
					maxTotalBytes: MAX_TOTAL_ATTACHMENT_BYTES,
				}),
			);
			return;
		}

		const originClientId = this.extractOriginClientId(req);
		this.removedAttachmentIds.delete(clean.id);
		this.uploadedAttachments.set(clean.id, { questionId: question.id, attachment: clean });
		if (!this.disposed) {
			this.callbacks.onAttachmentAdd?.(question.id, clean, originClientId);
		}

		const totalBytes = this.computeEffectiveTotalBytes();
		res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
		res.end(
			JSON.stringify({
				ok: true,
				id: clean.id,
				bytes: clean.bytes,
				totalBytes,
				maxTotalBytes: MAX_TOTAL_ATTACHMENT_BYTES,
				revision: this.currentModel.revision,
			}),
		);
	}

	private handleAttachmentDelete(req: IncomingMessage, res: ServerResponse, rawIdSegment: string): void {
		if (!this.currentModel) return;
		if (!rawIdSegment || rawIdSegment.includes("/")) {
			res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
			res.end(JSON.stringify({ ok: false, error: "Invalid attachment id" }));
			return;
		}
		let attachmentId: string;
		try {
			attachmentId = decodeURIComponent(rawIdSegment).trim();
		} catch {
			res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
			res.end(JSON.stringify({ ok: false, error: "Invalid attachment id" }));
			return;
		}
		if (!attachmentId) {
			res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
			res.end(JSON.stringify({ ok: false, error: "Invalid attachment id" }));
			return;
		}

		const questionId =
			this.uploadedAttachments.get(attachmentId)?.questionId ??
			this.getEffectiveAttachmentMap().get(attachmentId)?.questionId;
		this.uploadedAttachments.delete(attachmentId);
		this.removedAttachmentIds.add(attachmentId);

		const originClientId = this.extractOriginClientId(req);
		if (questionId && !this.disposed) {
			this.callbacks.onAttachmentRemove?.(questionId, attachmentId, originClientId);
		}

		const totalBytes = this.computeEffectiveTotalBytes();
		res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
		res.end(
			JSON.stringify({
				ok: true,
				id: attachmentId,
				totalBytes,
				maxTotalBytes: MAX_TOTAL_ATTACHMENT_BYTES,
				revision: this.currentModel.revision,
			}),
		);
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
		this.uploadedAttachments.clear();
		this.removedAttachmentIds.clear();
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

		if (req.method === "POST" && parsedUrl.pathname === "/api/attachments") {
			await this.handleAttachmentUpload(req, res);
			return;
		}

		if (req.method === "DELETE" && parsedUrl.pathname.startsWith("/api/attachments/")) {
			this.handleAttachmentDelete(req, res, parsedUrl.pathname.slice("/api/attachments/".length));
			return;
		}

		if (req.method === "POST" && parsedUrl.pathname === "/api/message") {
			const read = await this.readJsonBodyOrRespondError(req, res, MAX_POST_BODY_BYTES);
			if (!read.ok) return;

			const parsed = parseGlimpseGuestMessage(read.body, this.currentModel.request);
			if (!parsed) {
				res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
				res.end(JSON.stringify({ ok: false, error: "Invalid message payload" }));
				return;
			}

			const originClientId = this.extractOriginClientId(req);

			if (parsed.type === "sync" || parsed.type === "submit") {
				this.resolveAttachmentReferences(parsed);
			}

			if (parsed.type === "sync" && parsed.baseRevision !== undefined && originClientId) {
				const conflictQuestionIds: string[] = [];
				for (const qid of Object.keys(parsed.drafts)) {
					const revInfo = this.currentModel.questionRevisions?.[qid];
					if (revInfo && revInfo.revision > parsed.baseRevision && revInfo.clientId !== originClientId) {
						conflictQuestionIds.push(qid);
					}
				}
				if (conflictQuestionIds.length > 0) {
					res.writeHead(409, { "Content-Type": "application/json; charset=utf-8" });
					res.end(
						JSON.stringify({
							ok: false,
							error: "Concurrent edit conflict from another tab; synced latest state.",
							conflict: true,
							conflictQuestionIds,
							state: buildGlimpseHostPayload(this.currentModel),
						}),
					);
					return;
				}
			}

			const isTerminal = parsed.type === "submit" || parsed.type === "cancel" || parsed.type === "decline";

			if (!isTerminal && parsed.type !== "ready" && !this.disposed) {
				this.callbacks.onGuestMessage(parsed, originClientId);
			}

			res.writeHead(200, {
				"Content-Type": "application/json; charset=utf-8",
				...(isTerminal ? { Connection: "close" } : {}),
			});
			res.end(JSON.stringify({ ok: true, revision: this.currentModel.revision }), () => {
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
		this.uploadedAttachments.clear();
		this.removedAttachmentIds.clear();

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
