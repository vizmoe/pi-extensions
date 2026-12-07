import { isAbsolute, normalize, relative, resolve } from "node:path";
import type { BtwThreadMode } from "./types.ts";

export interface ToolGateDecision {
	allowed: boolean;
	reason?: string;
}

const MUTATING_FILE_TOOLS = new Set(["write", "edit", "multi_edit", "patch", "delete", "move", "rename"]);
const SHELL_TOOLS = new Set(["bash", "powershell", "shell", "codemode"]);

/**
 * Execution-Boundary Capability Attenuation:
 * Keeps parent tool declarations unchanged in the wire request (preserving Prompt Cache
 * Prefix Invariance), while enforcing the read-only allowlist when the model attempts a call.
 */
export function evaluateBtwToolCall(
	toolName: string,
	mode: BtwThreadMode,
	readonlyTools: readonly string[],
): ToolGateDecision {
	const normalized = toolName.trim();
	if (mode !== "readonly") {
		return { allowed: true };
	}

	const allowSet = new Set(readonlyTools.map((t) => t.trim().toLowerCase()));
	if (allowSet.has(normalized.toLowerCase())) {
		return { allowed: true };
	}

	const allowedLabel = readonlyTools.length > 0 ? readonlyTools.join(", ") : "none";
	return {
		allowed: false,
		reason:
			`Blocked by BTW read-only capability gate: tool "${normalized}" is not executable in a read-only BTW sidechain ` +
			`(allowed: ${allowedLabel}). Tool declarations are kept verbatim to reuse the parent prompt cache. ` +
			`Answer read-only or instruct the user to run /btw:promote to hand off to a write-capable subagent.`,
	};
}

export interface TouchedFileRecord {
	path: string;
	toolName: string;
	lastTouchedAtMs: number;
	inFlight: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function normalizeRepoPath(rawPath: string, cwd: string): string | undefined {
	const trimmed = rawPath.trim().replace(/^["'`]|["'`]$/g, "");
	if (!trimmed || trimmed.startsWith("-")) return undefined;
	const abs = isAbsolute(trimmed) ? normalize(trimmed) : resolve(cwd, trimmed);
	const rel = relative(cwd, abs);
	return rel && !rel.startsWith("..") ? rel : abs;
}

function readShellToken(command: string, start: number): { token: string; quoted: boolean; next: number } | undefined {
	let i = start;
	while (i < command.length && (command[i] === " " || command[i] === "\t")) i++;
	if (i >= command.length) return undefined;
	const ch = command[i]!;
	if (ch === '"' || ch === "'") {
		const end = command.indexOf(ch, i + 1);
		if (end < 0) return undefined;
		return { token: command.slice(i, end + 1), quoted: true, next: end + 1 };
	}
	let j = i;
	while (j < command.length && !/[\s|;&]/.test(command[j]!)) j++;
	if (j === i) return undefined;
	return { token: command.slice(i, j), quoted: false, next: j };
}

function addMutatedPath(raw: string | undefined, cwd: string, found: Set<string>, skipDevNull = false): void {
	if (!raw || (skipDevNull && raw === "/dev/null")) return;
	const norm = normalizeRepoPath(raw, cwd);
	if (norm) found.add(norm);
}

/**
 * Heuristic extraction of file paths likely mutated by a shell command (`>`, `>>`, `tee`, `rm`, `mv`, `cp`, `sed -i`, `touch`).
 */
export function extractShellMutatedPaths(command: string, cwd: string): string[] {
	const found = new Set<string>();

	for (const match of command.matchAll(/(?:^|[^0-9])>>?\s*/g)) {
		const tok = readShellToken(command, match.index + match[0].length);
		addMutatedPath(tok?.token, cwd, found, true);
	}

	for (const match of command.matchAll(/\b(?:tee(?:\s+-a)?|touch|rm(?:\s+-[rf]+)?)\s+/g)) {
		const tok = readShellToken(command, match.index + match[0].length);
		addMutatedPath(tok?.token, cwd, found);
	}

	for (const match of command.matchAll(/\bsed\s+-i\S*\s+/g)) {
		const first = readShellToken(command, match.index + match[0].length);
		const second = first ? readShellToken(command, first.next) : undefined;
		const third = first?.quoted && second?.quoted ? readShellToken(command, second.next) : undefined;
		addMutatedPath((third ?? second)?.token, cwd, found);
	}

	for (const match of command.matchAll(/\b(?:mv|cp)(?:\s+-[a-zA-Z]+)*\s+/g)) {
		const src = readShellToken(command, match.index + match[0].length);
		const dst = src ? readShellToken(command, src.next) : undefined;
		addMutatedPath(dst?.token, cwd, found);
	}

	return [...found];
}

export function extractMutatedPathsFromToolInput(toolName: string, input: unknown, cwd: string): string[] {
	const lower = toolName.trim().toLowerCase();
	const rec = asRecord(input);
	if (!rec) return [];

	if (MUTATING_FILE_TOOLS.has(lower)) {
		const paths: string[] = [];
		for (const key of ["path", "file_path", "filePath", "target", "destination", "dest"]) {
			const val = rec[key];
			if (typeof val === "string" && val.trim().length > 0) {
				const norm = normalizeRepoPath(val, cwd);
				if (norm) paths.push(norm);
			}
		}
		if (Array.isArray(rec.files)) {
			for (const f of rec.files) {
				if (typeof f === "string") {
					const norm = normalizeRepoPath(f, cwd);
					if (norm) paths.push(norm);
				}
			}
		}
		return [...new Set(paths)];
	}

	if (SHELL_TOOLS.has(lower)) {
		const cmd = typeof rec.command === "string" ? rec.command : typeof rec.cmd === "string" ? rec.cmd : undefined;
		return cmd ? extractShellMutatedPaths(cmd, cwd) : [];
	}

	return [];
}

/**
 * Tracks files mutated by the parent session so BTW promotion can detect concurrent write overlap
 * and recommend or enable managed `git worktree` isolation via `pi-subagents`.
 */
export class FileOverlapTracker {
	private readonly touched = new Map<string, TouchedFileRecord>();
	private readonly inFlightByCallId = new Map<string, string[]>();
	private activeMutationCalls = 0;

	onParentToolStart(toolCallId: string, toolName: string, input: unknown, cwd: string, nowMs = Date.now()): void {
		const lower = toolName.trim().toLowerCase();
		const isMutating = MUTATING_FILE_TOOLS.has(lower) || SHELL_TOOLS.has(lower);
		if (!isMutating) return;

		this.activeMutationCalls += 1;
		const paths = extractMutatedPathsFromToolInput(toolName, input, cwd);
		this.inFlightByCallId.set(toolCallId, paths);
		for (const p of paths) {
			this.touched.set(p, {
				path: p,
				toolName,
				lastTouchedAtMs: nowMs,
				inFlight: true,
			});
		}
	}

	onParentToolEnd(toolCallId: string, nowMs = Date.now()): void {
		const paths = this.inFlightByCallId.get(toolCallId);
		if (paths === undefined) return;
		this.inFlightByCallId.delete(toolCallId);
		this.activeMutationCalls = Math.max(0, this.activeMutationCalls - 1);
		for (const p of paths) {
			const existing = this.touched.get(p);
			if (existing) {
				existing.inFlight = false;
				existing.lastTouchedAtMs = nowMs;
			}
		}
	}

	hasActiveParentMutations(): boolean {
		return this.activeMutationCalls > 0;
	}

	getTouchedFilesSince(sinceMs: number): string[] {
		const out: string[] = [];
		for (const rec of this.touched.values()) {
			if (rec.inFlight || rec.lastTouchedAtMs >= sinceMs) {
				out.push(rec.path);
			}
		}
		return out.sort((a, b) => a.localeCompare(b));
	}

	getAllTouchedFiles(): string[] {
		return [...this.touched.keys()].sort((a, b) => a.localeCompare(b));
	}

	shouldIsolateWorktree(sinceMs: number): { isolate: boolean; reason?: string; touchedFiles: string[] } {
		const touchedSinceFork = this.getTouchedFilesSince(sinceMs);
		if (this.activeMutationCalls > 0) {
			return {
				isolate: true,
				reason: "main session is actively executing mutating tools",
				touchedFiles: touchedSinceFork,
			};
		}
		if (touchedSinceFork.length > 0) {
			return {
				isolate: true,
				reason: `main session modified ${touchedSinceFork.length} file(s) since BTW fork`,
				touchedFiles: touchedSinceFork,
			};
		}
		return { isolate: false, touchedFiles: [] };
	}

	reset(): void {
		this.touched.clear();
		this.inFlightByCallId.clear();
		this.activeMutationCalls = 0;
	}
}
