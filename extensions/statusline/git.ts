import { createHash } from "node:crypto";
import {
	closeSync,
	type Dirent,
	existsSync,
	type FSWatcher,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	statSync,
	watch,
} from "node:fs";
import { lstat, open, readdir, readFile, readlink, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { inflateSync } from "node:zlib";
import type { GitOperationState, GitStatusSnapshot } from "./types.ts";

const MAX_COMMIT_WALK = 4_096;
const COMMIT_WALK_SLOP = 5;
const MAX_SLOP_POPS = 64;
const MAX_WORKTREE_ENTRIES = 6_000;
const MAX_SCAN_MS = 250;
const MAX_STREAM_HASH_BYTES = 64 * 1024 * 1024;
const STREAM_HASH_CHUNK_BYTES = 64 * 1024;
const MAX_BLOB_HASH_CACHE_ENTRIES = 256;
const MAX_COMMIT_HEADER_CACHE_ENTRIES = 2_048;
const TRACKED_STAT_CONCURRENCY = 32;
const EMPTY_BLOB_OID_SHA1 = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";
const EMPTY_BLOB_OID_SHA256 = "473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813";
const FLAG_LOCAL = 1;
const FLAG_UPSTREAM = 2;
const FLAG_COMMON = FLAG_LOCAL | FLAG_UPSTREAM;

export interface ResolvedGitRepo {
	repoRoot: string;
	gitDir: string;
	commonDir: string;
	isWorktree: boolean;
	worktreeName?: string;
	mainRepoName?: string;
	oidLength: 20 | 32;
	fileMode: boolean;
}

interface IndexEntry {
	path: string;
	mode: number;
	mtimeSec: number;
	mtimeNsec: number;
	fileSize: number;
	oid: string;
	stage: number;
	assumeValid: boolean;
	intentToAdd: boolean;
	skipWorktree: boolean;
}

interface ParsedIndex {
	mtimeNs: bigint;
	size: bigint;
	stage0: Map<string, IndexEntry>;
	conflictedPaths: Set<string>;
	indexedDirs: Set<string>;
}

interface TreeEntry {
	mode: number;
	oid: string;
}

export interface GitObject {
	type: "commit" | "tree" | "blob" | "tag";
	data: Buffer;
}

export interface CommitHeaderMeta {
	tree?: string;
	parents: string[];
	committerTimestamp: number;
}

export interface GitObjectReader {
	readObject(oid: string): GitObject | undefined;
	readCommitHeaders?(oid: string): CommitHeaderMeta | null;
}

export interface GitMonitorDiagnostics {
	activeWatchers: number;
	activeTimers: number;
	lastScanMs?: number;
	lastError?: string;
	blobHashCacheSize: number;
	commitHeaderCacheSize: number;
	aheadBehindCached: boolean;
	scanTruncated: boolean;
	unhashedLargeCount: number;
	aheadBehindTruncated: boolean;
}

interface TrackedEntryCheckResult {
	dirty: boolean;
	unhashedLarge: boolean;
	budgetExceeded: boolean;
}

interface PackIndex {
	idxPath: string;
	packPath: string;
	buf: Buffer;
	fanout: Uint32Array;
	count: number;
	oidLength: 20 | 32;
}

interface IgnoreRule {
	baseDir: string;
	negated: boolean;
	dirOnly: boolean;
	regex: RegExp;
}

export const EMPTY_GIT_SNAPSHOT: GitStatusSnapshot = {
	isRepo: false,
	scanned: false,
	branch: null,
	detached: false,
	isWorktree: false,
	worktreeLocked: false,
	linkedWorktreeCount: 0,
	staged: 0,
	unstaged: 0,
	untracked: 0,
	conflicted: 0,
	ahead: 0,
	behind: 0,
	aheadBehindTruncated: false,
	scanTruncated: false,
	unhashedLargeCount: 0,
	hasUpstream: false,
};

function deriveMainRepoName(commonDir: string): string | undefined {
	const base = basename(commonDir);
	if (base === ".git") return basename(dirname(commonDir)) || undefined;
	return (base.endsWith(".git") ? base.slice(0, -4) : base) || undefined;
}

/** Count active (non-prunable) linked worktrees registered under `<commonDir>/worktrees/`. */
export function countLinkedWorktrees(commonDir: string): number {
	const worktreesDir = join(commonDir, "worktrees");
	if (!existsSync(worktreesDir)) return 0;
	let count = 0;
	try {
		for (const entry of readdirSync(worktreesDir, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const entryDir = join(worktreesDir, entry.name);
			const gitdirPointer = readTextSafe(join(entryDir, "gitdir"))?.trim();
			if (!gitdirPointer) continue;
			if (existsSync(resolve(entryDir, gitdirPointer))) count += 1;
		}
	} catch {
		// Ignore unreadable worktrees directory
	}
	return count;
}

/**
 * Resolve git directories by walking up from `cwd`.
 * Supports standard `.git` directories, git worktrees (`.git` file + `commondir`, including bare repos), and submodules.
 */
export function resolveGitRepo(cwd: string): ResolvedGitRepo | null {
	let dir = resolve(cwd);
	while (true) {
		const dotGit = join(dir, ".git");
		if (existsSync(dotGit)) {
			try {
				const st = statSync(dotGit);
				let gitDir: string | undefined;
				let commonDir: string | undefined;

				if (st.isDirectory()) {
					gitDir = dotGit;
					commonDir = dotGit;
				} else if (st.isFile()) {
					const raw = readFileSync(dotGit, "utf8").trim();
					if (raw.startsWith("gitdir:")) {
						gitDir = resolve(dir, raw.slice(7).trim());
						const commondirFile = join(gitDir, "commondir");
						commonDir = existsSync(commondirFile)
							? resolve(gitDir, readFileSync(commondirFile, "utf8").trim())
							: gitDir;
					}
				}

				if (gitDir && commonDir && existsSync(join(gitDir, "HEAD"))) {
					const isWorktree = gitDir !== commonDir && existsSync(join(gitDir, "gitdir"));
					const configTexts = readRepoConfigTexts(gitDir, commonDir);
					const oidLength = parseObjectFormat(configTexts);
					const fileMode = parseCoreFileMode(configTexts);
					return {
						repoRoot: dir,
						gitDir,
						commonDir,
						isWorktree,
						worktreeName: isWorktree ? basename(gitDir) : undefined,
						mainRepoName: isWorktree ? deriveMainRepoName(commonDir) : undefined,
						oidLength,
						fileMode,
					};
				}
			} catch {
				return null;
			}
		}

		const parent = dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

function readTextSafe(filePath: string): string | undefined {
	try {
		return readFileSync(filePath, "utf8");
	} catch {
		return undefined;
	}
}

/**
 * Read effective repository config layers in Git precedence order:
 * `<commonDir>/config`, followed by `<gitDir>/config.worktree` when `extensions.worktreeConfig = true`.
 */
function readRepoConfigTexts(gitDir: string, commonDir: string): string[] {
	const texts: string[] = [];
	const commonConfig = readTextSafe(join(commonDir, "config"));
	if (commonConfig) texts.push(commonConfig);

	if (gitDir !== commonDir && parseBooleanConfig(texts, "extensions", "worktreeConfig") === true) {
		const wtConfig = readTextSafe(join(gitDir, "config.worktree"));
		if (wtConfig) texts.push(wtConfig);
	}
	return texts;
}

function readGlobalConfigTexts(): string[] | null {
	const envGlobal = process.env.GIT_CONFIG_GLOBAL;
	if (envGlobal !== undefined) {
		if (!envGlobal || envGlobal === "/dev/null") return null;
		const text = readTextSafe(envGlobal);
		return text ? [text] : [];
	}
	const texts: string[] = [];
	const xdgConfig = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "git", "config");
	const xdgText = readTextSafe(xdgConfig);
	if (xdgText) texts.push(xdgText);
	const homeText = readTextSafe(join(homedir(), ".gitconfig"));
	if (homeText) texts.push(homeText);
	return texts;
}

function expandTildePath(p: string): string {
	if (p === "~") return homedir();
	if (p.startsWith("~/")) return join(homedir(), p.slice(2));
	return p;
}

function findSectionKeyInText(configText: string, targetHeader: string, targetKey: string): string | undefined {
	let inSection = false;
	let matched: string | undefined;
	for (const rawLine of configText.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (line.startsWith("[")) {
			inSection = line.toLowerCase() === targetHeader;
			continue;
		}
		if (!inSection || line.startsWith("#") || line.startsWith(";")) continue;
		const eq = line.indexOf("=");
		if (eq >= 0 && line.slice(0, eq).trim().toLowerCase() === targetKey) {
			matched = line.slice(eq + 1).trim();
		}
	}
	return matched;
}

function findGitConfigRawValue(
	configTexts: readonly string[],
	sectionName: string,
	keyName: string,
): string | undefined {
	const targetHeader = `[${sectionName.toLowerCase()}]`;
	const targetKey = keyName.toLowerCase();
	let result: string | undefined;
	for (const configText of configTexts) {
		const matched = findSectionKeyInText(configText, targetHeader, targetKey);
		if (matched !== undefined) result = matched;
	}
	return result;
}

function parseBooleanConfig(configTexts: readonly string[], sectionName: string, keyName: string): boolean | undefined {
	const raw = findGitConfigRawValue(configTexts, sectionName, keyName)?.toLowerCase();
	if (raw === "true" || raw === "yes" || raw === "on" || raw === "1") return true;
	if (raw === "false" || raw === "no" || raw === "off" || raw === "0") return false;
	return undefined;
}

function parseStringConfig(configTexts: readonly string[], sectionName: string, keyName: string): string | undefined {
	const raw = findGitConfigRawValue(configTexts, sectionName, keyName);
	if (raw === undefined) return undefined;
	if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
		return raw.slice(1, -1);
	}
	return raw;
}

function resolveGlobalExcludesPath(repoConfigTexts: readonly string[]): string | undefined {
	const globalTexts = readGlobalConfigTexts();
	const combined = globalTexts ? [...globalTexts, ...repoConfigTexts] : [...repoConfigTexts];
	const configured = parseStringConfig(combined, "core", "excludesFile");
	if (configured !== undefined) {
		return configured.length > 0 ? expandTildePath(configured) : undefined;
	}
	if (globalTexts === null) return undefined;
	return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "git", "ignore");
}

function parseObjectFormat(configTexts: readonly string[]): 20 | 32 {
	const fmt = parseStringConfig(configTexts, "extensions", "objectformat");
	return fmt?.toLowerCase() === "sha256" ? 32 : 20;
}

function parseCoreFileMode(configTexts: readonly string[]): boolean {
	return parseBooleanConfig(configTexts, "core", "filemode") ?? process.platform !== "win32";
}

function parseBranchUpstream(
	configTexts: readonly string[],
	branch: string,
): { remote: string; mergeRef: string } | undefined {
	const targetHeader = `[branch "${branch}"]`;
	let remote: string | undefined;
	let mergeRef: string | undefined;

	for (const configText of configTexts) {
		let inSection = false;
		for (const rawLine of configText.split(/\r?\n/)) {
			const line = rawLine.trim();
			if (line.startsWith("[")) {
				inSection = line === targetHeader;
				continue;
			}
			if (!inSection || line.startsWith("#") || line.startsWith(";")) continue;
			const eq = line.indexOf("=");
			if (eq < 0) continue;
			const key = line.slice(0, eq).trim().toLowerCase();
			const value = line.slice(eq + 1).trim();
			if (key === "remote") remote = value;
			else if (key === "merge") mergeRef = value;
		}
	}

	if (!remote || !mergeRef) return undefined;
	return { remote, mergeRef };
}

function detectOperation(gitDir: string): GitOperationState | undefined {
	if (existsSync(join(gitDir, "rebase-merge")) || existsSync(join(gitDir, "rebase-apply"))) return "rebase";
	if (existsSync(join(gitDir, "MERGE_HEAD"))) return "merge";
	if (existsSync(join(gitDir, "CHERRY_PICK_HEAD"))) return "cherry-pick";
	if (existsSync(join(gitDir, "REVERT_HEAD"))) return "revert";
	if (existsSync(join(gitDir, "BISECT_LOG"))) return "bisect";
	return undefined;
}

function readHeadInfo(gitDir: string): {
	branch: string | null;
	detached: boolean;
	headRef?: string;
	directOid?: string;
} {
	const content = readTextSafe(join(gitDir, "HEAD"))?.trim();
	if (!content) return { branch: null, detached: false };
	if (content.startsWith("ref:")) {
		const ref = content.slice(4).trim();
		if (ref.startsWith("refs/heads/")) {
			return { branch: ref.slice("refs/heads/".length), detached: false, headRef: ref };
		}
		return { branch: ref, detached: false, headRef: ref };
	}
	if (/^[0-9a-f]{40,64}$/i.test(content)) {
		return { branch: content.slice(0, 7), detached: true, directOid: content.toLowerCase() };
	}
	return { branch: "detached", detached: true };
}

function resolveRef(gitDir: string, commonDir: string, refName: string, depth = 0): string | undefined {
	if (depth > 5) return undefined;
	const candidates = [join(gitDir, refName), join(commonDir, refName)];
	for (const candidate of candidates) {
		const raw = readTextSafe(candidate)?.trim();
		if (!raw) continue;
		if (raw.startsWith("ref:")) {
			return resolveRef(gitDir, commonDir, raw.slice(4).trim(), depth + 1);
		}
		if (/^[0-9a-f]{40,64}$/i.test(raw)) return raw.toLowerCase();
	}

	const packed = readTextSafe(join(commonDir, "packed-refs"));
	if (!packed) return undefined;
	for (const line of packed.split(/\r?\n/)) {
		if (!line || line.startsWith("#") || line.startsWith("^")) continue;
		const space = line.indexOf(" ");
		if (space < 40) continue;
		if (line.slice(space + 1).trim() === refName) {
			return line.slice(0, space).trim().toLowerCase();
		}
	}
	return undefined;
}

interface ParsedIndexEntry {
	entry: IndexEntry;
	nextOffset: number;
	prevPath: string;
}

function readGitIndexEntryPath(
	buf: Buffer,
	entryStart: number,
	namePos: number,
	version: number,
	prevPath: string,
): { entryPath: string; nextOffset: number; nextPrevPath: string } | undefined {
	if (version === 4) {
		let pos = namePos;
		let b = buf[pos++] ?? 0;
		let stripLen = b & 0x7f;
		while ((b & 0x80) !== 0 && pos < buf.length) {
			b = buf[pos++] ?? 0;
			stripLen = ((stripLen + 1) << 7) | (b & 0x7f);
		}
		const nul = buf.indexOf(0, pos);
		if (nul < 0) return undefined;
		const suffix = buf.toString("utf8", pos, nul);
		const prefixLen = Math.max(0, prevPath.length - stripLen);
		const entryPath = prevPath.slice(0, prefixLen) + suffix;
		return { entryPath, nextOffset: nul + 1, nextPrevPath: entryPath };
	}

	const nul = buf.indexOf(0, namePos);
	if (nul < 0) return undefined;
	const entryPath = buf.toString("utf8", namePos, nul);
	const entryLen = (nul - entryStart + 8) & ~7;
	return { entryPath, nextOffset: entryStart + entryLen, nextPrevPath: prevPath };
}

function readGitIndexEntry(
	buf: Buffer,
	offset: number,
	version: number,
	oidLength: 20 | 32,
	prevPath: string,
): ParsedIndexEntry | undefined {
	const mtimeSec = buf.readUInt32BE(offset + 8);
	const mtimeNsec = buf.readUInt32BE(offset + 12);
	const mode = buf.readUInt32BE(offset + 24);
	const fileSize = buf.readUInt32BE(offset + 36);
	const oid = buf.subarray(offset + 40, offset + 40 + oidLength).toString("hex");
	const flags = buf.readUInt16BE(offset + 40 + oidLength);

	const assumeValid = (flags & 0x8000) !== 0;
	const extended = (flags & 0x4000) !== 0;
	const stage = (flags >> 12) & 0x3;

	let namePos = offset + 42 + oidLength;
	let intentToAdd = false;
	let skipWorktree = false;

	if (version >= 3 && extended) {
		if (namePos + 2 > buf.length) return undefined;
		const extFlags = buf.readUInt16BE(namePos);
		intentToAdd = (extFlags & 0x2000) !== 0;
		skipWorktree = (extFlags & 0x4000) !== 0;
		namePos += 2;
	}

	const decoded = readGitIndexEntryPath(buf, offset, namePos, version, prevPath);
	if (!decoded) return undefined;

	return {
		entry: {
			path: decoded.entryPath,
			mode,
			mtimeSec,
			mtimeNsec,
			fileSize,
			oid,
			stage,
			assumeValid,
			intentToAdd,
			skipWorktree,
		},
		nextOffset: decoded.nextOffset,
		prevPath: decoded.nextPrevPath,
	};
}

/** Parse binary `.git/index` (versions 2, 3, and 4) in pure JS. */
export function parseGitIndexBuffer(
	buf: Buffer,
	oidLength: 20 | 32 = 20,
): {
	stage0: Map<string, IndexEntry>;
	conflictedPaths: Set<string>;
} {
	const stage0 = new Map<string, IndexEntry>();
	const conflictedPaths = new Set<string>();
	if (buf.length < 12 || buf.toString("ascii", 0, 4) !== "DIRC") {
		return { stage0, conflictedPaths };
	}

	const version = buf.readUInt32BE(4);
	const count = buf.readUInt32BE(8);
	if (version < 2 || version > 4) return { stage0, conflictedPaths };

	let offset = 12;
	let prevPath = "";

	for (let i = 0; i < count && offset + 42 + oidLength <= buf.length; i++) {
		const parsed = readGitIndexEntry(buf, offset, version, oidLength, prevPath);
		if (!parsed) break;
		offset = parsed.nextOffset;
		prevPath = parsed.prevPath;
		if (parsed.entry.stage > 0) {
			conflictedPaths.add(parsed.entry.path);
		} else {
			stage0.set(parsed.entry.path, parsed.entry);
		}
	}

	return { stage0, conflictedPaths };
}

/** Lightweight loose + packfile v2 object reader (only reads commit & tree objects, never loads whole packs). */
export class GitObjectStore implements GitObjectReader {
	private readonly objectsDir: string;
	private readonly oidLength: 20 | 32;
	private packs: PackIndex[] | undefined;
	private packsDirMtimeMs = -1;
	private readonly commitHeaderCache = new Map<string, CommitHeaderMeta | null>();

	constructor(commonDir: string, oidLength: 20 | 32) {
		this.objectsDir = join(commonDir, "objects");
		this.oidLength = oidLength;
	}

	getCommitHeaderCacheSize(): number {
		return this.commitHeaderCache.size;
	}

	invalidatePacks(): void {
		this.packs = undefined;
		this.packsDirMtimeMs = -1;
		for (const [oid, meta] of this.commitHeaderCache) {
			if (meta === null) this.commitHeaderCache.delete(oid);
		}
	}

	readCommitHeaders(oid: string): CommitHeaderMeta | null {
		if (this.commitHeaderCache.has(oid)) {
			const cached = this.commitHeaderCache.get(oid) ?? null;
			this.commitHeaderCache.delete(oid);
			this.commitHeaderCache.set(oid, cached);
			return cached;
		}
		const obj = this.readObject(oid);
		if (!obj) return null;
		const meta: CommitHeaderMeta | null = obj.type === "commit" ? parseCommitHeaders(obj.data) : null;
		this.setCommitHeaderCache(oid, meta);
		return meta;
	}

	private setCommitHeaderCache(oid: string, meta: CommitHeaderMeta | null): void {
		this.commitHeaderCache.delete(oid);
		this.commitHeaderCache.set(oid, meta);
		if (this.commitHeaderCache.size > MAX_COMMIT_HEADER_CACHE_ENTRIES) {
			const oldest = this.commitHeaderCache.keys().next().value;
			if (oldest !== undefined) this.commitHeaderCache.delete(oldest);
		}
	}

	readObject(oid: string): GitObject | undefined {
		const loose = this.readLoose(oid);
		if (loose) return loose;
		const packed = this.readFromPacks(oid);
		if (packed) return packed;
		if (this.packs !== undefined && this.hasPackDirChanged()) {
			this.packs = undefined;
			return this.readFromPacks(oid);
		}
		return undefined;
	}

	private hasPackDirChanged(): boolean {
		const packDir = join(this.objectsDir, "pack");
		try {
			return statSync(packDir).mtimeMs !== this.packsDirMtimeMs;
		} catch {
			return this.packsDirMtimeMs !== -1;
		}
	}

	private readLoose(oid: string): GitObject | undefined {
		if (oid.length < 40) return undefined;
		const filePath = join(this.objectsDir, oid.slice(0, 2), oid.slice(2));
		if (!existsSync(filePath)) return undefined;
		try {
			const inflated = inflateSync(readFileSync(filePath));
			const nul = inflated.indexOf(0);
			if (nul < 0) return undefined;
			const header = inflated.toString("ascii", 0, nul);
			const space = header.indexOf(" ");
			if (space < 0) return undefined;
			const type = header.slice(0, space) as GitObject["type"];
			return { type, data: inflated.subarray(nul + 1) };
		} catch {
			return undefined;
		}
	}

	private loadPacks(): PackIndex[] {
		if (this.packs) return this.packs;
		const packDir = join(this.objectsDir, "pack");
		const result: PackIndex[] = [];
		if (!existsSync(packDir)) {
			this.packs = result;
			this.packsDirMtimeMs = -1;
			return result;
		}
		try {
			this.packsDirMtimeMs = statSync(packDir).mtimeMs;
			for (const name of readdirSync(packDir)) {
				if (!name.endsWith(".idx")) continue;
				const idxPath = join(packDir, name);
				const packPath = `${idxPath.slice(0, -4)}.pack`;
				if (!existsSync(packPath)) continue;
				const buf = readFileSync(idxPath);
				if (buf.length < 1032) continue;
				// v2 magic: \xff t O c
				if (buf[0] !== 0xff || buf[1] !== 0x74 || buf[2] !== 0x4f || buf[3] !== 0x63) continue;
				if (buf.readUInt32BE(4) !== 2) continue;
				const fanout = new Uint32Array(256);
				for (let i = 0; i < 256; i++) {
					fanout[i] = buf.readUInt32BE(8 + i * 4);
				}
				const count = fanout[255] ?? 0;
				result.push({ idxPath, packPath, buf, fanout, count, oidLength: this.oidLength });
			}
		} catch {
			// Ignore unreadable pack directory
		}
		this.packs = result;
		return result;
	}

	private findInPack(pack: PackIndex, oidBytes: Buffer): number | undefined {
		const firstByte = oidBytes[0]!;
		let lo = firstByte === 0 ? 0 : (pack.fanout[firstByte - 1] ?? 0);
		let hi = pack.fanout[firstByte] ?? 0;
		const oidTableOffset = 1032;
		const oidLen = pack.oidLength;

		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			const pos = oidTableOffset + mid * oidLen;
			const cmp = Buffer.compare(oidBytes, pack.buf.subarray(pos, pos + oidLen));
			if (cmp === 0) {
				const offsetsBase = oidTableOffset + pack.count * oidLen + pack.count * 4;
				const rawOffset = pack.buf.readUInt32BE(offsetsBase + mid * 4);
				if ((rawOffset & 0x80000000) === 0) return rawOffset;
				const largeIdx = rawOffset & 0x7fffffff;
				const largeBase = offsetsBase + pack.count * 4;
				const hi32 = pack.buf.readUInt32BE(largeBase + largeIdx * 8);
				const lo32 = pack.buf.readUInt32BE(largeBase + largeIdx * 8 + 4);
				return hi32 * 0x100000000 + lo32;
			}
			if (cmp < 0) hi = mid;
			else lo = mid + 1;
		}
		return undefined;
	}

	private readFromPacks(oid: string): GitObject | undefined {
		const oidBytes = Buffer.from(oid, "hex");
		if (oidBytes.length !== this.oidLength) return undefined;
		for (const pack of this.loadPacks()) {
			const offset = this.findInPack(pack, oidBytes);
			if (offset === undefined) continue;
			const fd = openSync(pack.packPath, "r");
			try {
				return this.readPackEntryAt(fd, pack, offset, 0);
			} finally {
				closeSync(fd);
			}
		}
		return undefined;
	}

	private readPackEntryAt(fd: number, pack: PackIndex, offset: number, depth: number): GitObject | undefined {
		if (depth > 20) return undefined;
		// Read header + initial compressed chunk (grow if inflated object is larger)
		const hdr = Buffer.allocUnsafe(64);
		const hdrRead = readSync(fd, hdr, 0, hdr.length, offset);
		if (hdrRead < 2) return undefined;

		let pos = 0;
		let byte = hdr[pos++]!;
		const objType = (byte >> 4) & 0x7;
		let expectedSize = byte & 0x0f;
		let shift = 4;
		while ((byte & 0x80) !== 0 && pos < hdrRead) {
			byte = hdr[pos++]!;
			expectedSize += (byte & 0x7f) * 2 ** shift;
			shift += 7;
		}

		let baseOffset: number | undefined;
		let baseOid: string | undefined;

		if (objType === 6) {
			// OFS_DELTA
			byte = hdr[pos++]!;
			let negOffset = byte & 0x7f;
			while ((byte & 0x80) !== 0 && pos < hdrRead) {
				byte = hdr[pos++]!;
				negOffset = ((negOffset + 1) << 7) | (byte & 0x7f);
			}
			baseOffset = offset - negOffset;
		} else if (objType === 7) {
			// REF_DELTA
			if (pos + this.oidLength > hdrRead) return undefined;
			baseOid = hdr.subarray(pos, pos + this.oidLength).toString("hex");
			pos += this.oidLength;
		}

		const dataOffset = offset + pos;
		const inflated = this.inflatePackStream(fd, dataOffset, expectedSize);
		if (!inflated) return undefined;

		if (objType >= 1 && objType <= 4) {
			const typeMap: Record<number, GitObject["type"]> = { 1: "commit", 2: "tree", 3: "blob", 4: "tag" };
			return { type: typeMap[objType]!, data: inflated };
		}

		if (objType === 6 && baseOffset !== undefined) {
			const base = this.readPackEntryAt(fd, pack, baseOffset, depth + 1);
			if (!base) return undefined;
			const patched = applyGitDelta(base.data, inflated);
			return patched ? { type: base.type, data: patched } : undefined;
		}

		if (objType === 7 && baseOid) {
			const base = this.readObject(baseOid);
			if (!base) return undefined;
			const patched = applyGitDelta(base.data, inflated);
			return patched ? { type: base.type, data: patched } : undefined;
		}

		return undefined;
	}

	private inflatePackStream(fd: number, offset: number, expectedSize: number): Buffer | undefined {
		// Compressed stream is almost always <= expectedSize + 64, try progressively larger reads up to 4MB
		let chunkLen = Math.min(Math.max(expectedSize + 256, 4096), 4 * 1024 * 1024);
		for (let attempt = 0; attempt < 4; attempt++) {
			const slice = Buffer.allocUnsafe(chunkLen);
			const n = readSync(fd, slice, 0, chunkLen, offset);
			if (n <= 0) return undefined;
			try {
				return inflateSync(slice.subarray(0, n));
			} catch {
				if (n < chunkLen || chunkLen >= 4 * 1024 * 1024) return undefined;
				chunkLen = Math.min(chunkLen * 4, 4 * 1024 * 1024);
			}
		}
		return undefined;
	}
}

function applyGitDelta(base: Buffer, delta: Buffer): Buffer | undefined {
	let pos = 0;
	const readVarint = (): number => {
		let val = 0;
		let shift = 0;
		while (pos < delta.length) {
			const b = delta[pos++]!;
			val |= (b & 0x7f) << shift;
			if ((b & 0x80) === 0) break;
			shift += 7;
		}
		return val;
	};

	const srcSize = readVarint();
	const dstSize = readVarint();
	if (srcSize !== base.length || dstSize > 16 * 1024 * 1024) return undefined;

	const out = Buffer.allocUnsafe(dstSize);
	let outPos = 0;

	while (pos < delta.length) {
		const cmd = delta[pos++]!;
		if ((cmd & 0x80) !== 0) {
			let cpOff = 0;
			let cpSize = 0;
			if (cmd & 0x01) cpOff |= delta[pos++]! << 0;
			if (cmd & 0x02) cpOff |= delta[pos++]! << 8;
			if (cmd & 0x04) cpOff |= delta[pos++]! << 16;
			if (cmd & 0x08) cpOff |= delta[pos++]! << 24;
			if (cmd & 0x10) cpSize |= delta[pos++]! << 0;
			if (cmd & 0x20) cpSize |= delta[pos++]! << 8;
			if (cmd & 0x40) cpSize |= delta[pos++]! << 16;
			if (cpSize === 0) cpSize = 0x10000;
			if (cpOff + cpSize > base.length || outPos + cpSize > dstSize) return undefined;
			base.copy(out, outPos, cpOff, cpOff + cpSize);
			outPos += cpSize;
		} else if (cmd > 0) {
			if (pos + cmd > delta.length || outPos + cmd > dstSize) return undefined;
			delta.copy(out, outPos, pos, pos + cmd);
			pos += cmd;
			outPos += cmd;
		} else {
			return undefined;
		}
	}

	return outPos === dstSize ? out : undefined;
}

export function parseCommitHeaders(data: Buffer): CommitHeaderMeta {
	const text = data.toString("utf8");
	const headerEnd = text.indexOf("\n\n");
	const header = headerEnd >= 0 ? text.slice(0, headerEnd) : text;
	let tree: string | undefined;
	const parents: string[] = [];
	let committerTimestamp = 0;

	for (const rawLine of header.split("\n")) {
		const line = rawLine.trimEnd();
		if (line.startsWith("tree ")) tree = line.slice(5).trim();
		else if (line.startsWith("parent ")) parents.push(line.slice(7).trim());
		else if (line.startsWith("committer ")) {
			const match = /^committer .* (\d+) [+-]\d{4}$/.exec(line);
			if (match?.[1]) {
				const ts = Number(match[1]);
				if (Number.isFinite(ts)) committerTimestamp = ts;
			}
		}
	}
	return { tree, parents, committerTimestamp };
}

function flattenTree(
	store: GitObjectStore,
	treeOid: string,
	oidLength: 20 | 32,
	prefix: string,
	out: Map<string, TreeEntry>,
): void {
	const obj = store.readObject(treeOid);
	if (obj?.type !== "tree") return;
	const data = obj.data;
	let pos = 0;

	while (pos < data.length) {
		const space = data.indexOf(0x20, pos);
		if (space < 0) break;
		const modeStr = data.toString("ascii", pos, space);
		const nul = data.indexOf(0, space + 1);
		if (nul < 0 || nul + 1 + oidLength > data.length) break;

		const name = data.toString("utf8", space + 1, nul);
		const oid = data.subarray(nul + 1, nul + 1 + oidLength).toString("hex");
		pos = nul + 1 + oidLength;

		const mode = Number.parseInt(modeStr, 8);
		const fullPath = prefix ? `${prefix}/${name}` : name;

		if (mode === 0o40000) {
			flattenTree(store, oid, oidLength, fullPath, out);
		} else {
			out.set(fullPath, { mode, oid });
		}
	}
}

interface CommitHeapItem {
	oid: string;
	timestamp: number;
	seq: number;
}

class CommitMaxHeap {
	private readonly items: CommitHeapItem[] = [];

	get size(): number {
		return this.items.length;
	}

	push(item: CommitHeapItem): void {
		const items = this.items;
		items.push(item);
		let idx = items.length - 1;
		while (idx > 0) {
			const parentIdx = (idx - 1) >> 1;
			if (!this.isHigher(items[idx]!, items[parentIdx]!)) break;
			const tmp = items[parentIdx]!;
			items[parentIdx] = items[idx]!;
			items[idx] = tmp;
			idx = parentIdx;
		}
	}

	pop(): CommitHeapItem | undefined {
		const items = this.items;
		if (items.length === 0) return undefined;
		const top = items[0]!;
		const last = items.pop()!;
		if (items.length > 0) {
			items[0] = last;
			let idx = 0;
			const len = items.length;
			while (true) {
				const left = (idx << 1) + 1;
				const right = left + 1;
				let best = idx;
				if (left < len && this.isHigher(items[left]!, items[best]!)) best = left;
				if (right < len && this.isHigher(items[right]!, items[best]!)) best = right;
				if (best === idx) break;
				const tmp = items[best]!;
				items[best] = items[idx]!;
				items[idx] = tmp;
				idx = best;
			}
		}
		return top;
	}

	private isHigher(a: CommitHeapItem, b: CommitHeapItem): boolean {
		if (a.timestamp !== b.timestamp) return a.timestamp > b.timestamp;
		return a.seq < b.seq;
	}
}

/**
 * Bidirectional committer-timestamp-ordered paint walk (`paint_down_to_common`) computing exact
 * ahead/behind counts. Returns `truncated: true` with zeroed counts if `maxWalk` is exceeded
 * before all non-common branches converge (never fabricating partial counts).
 */
export function computeAheadBehind(
	store: GitObjectReader,
	localOid: string,
	upstreamOid: string,
	maxWalk = MAX_COMMIT_WALK,
): { ahead: number; behind: number; truncated: boolean } {
	if (localOid === upstreamOid) return { ahead: 0, behind: 0, truncated: false };
	if (maxWalk <= 0) return { ahead: 0, behind: 0, truncated: true };

	const commitCache = new Map<string, { parents: string[]; committerTimestamp: number } | null>();
	const getCommit = (oid: string): { parents: string[]; committerTimestamp: number } | null => {
		const cached = commitCache.get(oid);
		if (cached !== undefined) return cached;
		if (store.readCommitHeaders) {
			const headers = store.readCommitHeaders(oid);
			const meta = headers ? { parents: headers.parents, committerTimestamp: headers.committerTimestamp } : null;
			commitCache.set(oid, meta);
			return meta;
		}
		const obj = store.readObject(oid);
		if (obj?.type !== "commit") {
			commitCache.set(oid, null);
			return null;
		}
		const parsed = parseCommitHeaders(obj.data);
		const meta = { parents: parsed.parents, committerTimestamp: parsed.committerTimestamp };
		commitCache.set(oid, meta);
		return meta;
	};

	if (!getCommit(localOid) || !getCommit(upstreamOid)) {
		return { ahead: 0, behind: 0, truncated: true };
	}

	const flags = new Map<string, number>();
	const inQueue = new Set<string>();
	const heap = new CommitMaxHeap();
	let nonCommonInQueue = 0;
	let seq = 0;

	const paint = (oid: string, addFlags: number): void => {
		const prev = flags.get(oid) ?? 0;
		const next = prev | addFlags;
		if (next === prev) return;
		flags.set(oid, next);

		if (inQueue.has(oid)) {
			if (prev !== FLAG_COMMON && next === FLAG_COMMON) {
				nonCommonInQueue -= 1;
			}
			return;
		}

		const meta = getCommit(oid);
		inQueue.add(oid);
		heap.push({ oid, timestamp: meta?.committerTimestamp ?? 0, seq: seq++ });
		if (next !== FLAG_COMMON) {
			nonCommonInQueue += 1;
		}
	};

	paint(localOid, FLAG_LOCAL);
	paint(upstreamOid, FLAG_UPSTREAM);

	let walked = 0;
	while (nonCommonInQueue > 0 && walked < maxWalk) {
		const item = heap.pop();
		if (!item) break;
		inQueue.delete(item.oid);
		const curFlags = flags.get(item.oid) ?? 0;
		if (curFlags !== FLAG_COMMON) {
			nonCommonInQueue -= 1;
		}
		walked += 1;

		const meta = getCommit(item.oid);
		if (!meta) continue;
		for (const parent of meta.parents) {
			paint(parent, curFlags);
		}
	}

	if (nonCommonInQueue > 0) {
		return { ahead: 0, behind: 0, truncated: true };
	}

	// Finish propagating COMMON across minor clock-skew chains via bounded slop pops
	let slop = COMMIT_WALK_SLOP;
	let slopPops = 0;
	while (slop > 0 && slopPops < MAX_SLOP_POPS && heap.size > 0) {
		const item = heap.pop();
		if (!item) break;
		inQueue.delete(item.oid);
		slop -= 1;
		slopPops += 1;

		const meta = getCommit(item.oid);
		if (!meta) continue;
		for (const parent of meta.parents) {
			const prev = flags.get(parent) ?? 0;
			if (prev !== FLAG_COMMON) {
				const repaintedExisting = prev !== 0;
				paint(parent, FLAG_COMMON);
				const parentMeta = commitCache.get(parent);
				if (repaintedExisting || (parentMeta && parentMeta.committerTimestamp > item.timestamp)) {
					slop = COMMIT_WALK_SLOP;
				}
			}
		}
	}

	// Drain remaining COMMON marks strictly across already-discovered non-common commits (zero new object reads)
	const drainStack: string[] = [];
	while (heap.size > 0) {
		const item = heap.pop()!;
		inQueue.delete(item.oid);
		drainStack.push(item.oid);
	}
	while (drainStack.length > 0) {
		const oid = drainStack.pop()!;
		const meta = commitCache.get(oid);
		if (!meta) continue;
		for (const parent of meta.parents) {
			const prev = flags.get(parent);
			if (prev !== undefined && prev !== FLAG_COMMON) {
				flags.set(parent, FLAG_COMMON);
				drainStack.push(parent);
			}
		}
	}

	let ahead = 0;
	let behind = 0;
	for (const flag of flags.values()) {
		if (flag === FLAG_LOCAL) ahead += 1;
		else if (flag === FLAG_UPSTREAM) behind += 1;
	}

	return { ahead, behind, truncated: false };
}

function compileIgnorePattern(rawPattern: string, baseDir: string): IgnoreRule | undefined {
	let line = rawPattern.replace(/\r$/, "");
	if (!line || line.startsWith("#")) return undefined;

	// Strip unescaped trailing spaces
	line = line.replace(/(?<!\\) +$/, "");
	if (!line) return undefined;

	let negated = false;
	if (line.startsWith("!")) {
		negated = true;
		line = line.slice(1);
	} else if (line.startsWith("\\#") || line.startsWith("\\!")) {
		line = line.slice(1);
	}
	if (!line) return undefined;

	let dirOnly = false;
	if (line.endsWith("/")) {
		dirOnly = true;
		line = line.slice(0, -1);
	}
	if (!line) return undefined;

	const anchored = line.startsWith("/") || line.includes("/");
	if (line.startsWith("/")) line = line.slice(1);

	// Convert gitignore glob to RegExp
	let rx = "";
	for (let i = 0; i < line.length; i++) {
		const ch = line[i]!;
		if (ch === "*") {
			if (line[i + 1] === "*") {
				if (line[i + 2] === "/") {
					rx += "(?:.*/)?";
					i += 2;
				} else {
					rx += ".*";
					i += 1;
				}
			} else {
				rx += "[^/]*";
			}
		} else if (ch === "?") {
			rx += "[^/]";
		} else if (ch === "[") {
			const close = line.indexOf("]", i + 1);
			if (close > i + 1) {
				const body = line.slice(i + 1, close).replace(/^!/, "^");
				rx += `[${body}]`;
				i = close;
			} else {
				rx += "\\[";
			}
		} else if (String.raw`.+^$()|\{}`.includes(ch)) {
			rx += `\\${ch}`;
		} else {
			rx += ch;
		}
	}

	const fullRx = anchored ? `^${rx}$` : `(?:^|/)${rx}$`;
	try {
		return { baseDir, negated, dirOnly, regex: new RegExp(fullRx) };
	} catch {
		return undefined;
	}
}

function parseIgnoreFile(filePath: string, baseDir: string): IgnoreRule[] {
	const text = readTextSafe(filePath);
	if (!text) return [];
	const rules: IgnoreRule[] = [];
	for (const line of text.split("\n")) {
		const compiled = compileIgnorePattern(line, baseDir);
		if (compiled) rules.push(compiled);
	}
	return rules;
}

function isIgnored(relPath: string, isDir: boolean, rules: readonly IgnoreRule[]): boolean {
	let ignored = false;
	for (const rule of rules) {
		let candidate = relPath;
		if (rule.baseDir) {
			if (!relPath.startsWith(`${rule.baseDir}/`)) continue;
			candidate = relPath.slice(rule.baseDir.length + 1);
		}
		if (rule.dirOnly && !isDir) {
			// A dir-only rule matches a file if any ancestor dir matches; since we prune dirs early,
			// we only test the path itself for directories.
			continue;
		}
		if (rule.regex.test(candidate)) {
			ignored = !rule.negated;
		}
	}
	return ignored;
}

function hashGitBlob(content: Buffer, oidLength: 20 | 32): string {
	const algo = oidLength === 32 ? "sha256" : "sha1";
	const hash = createHash(algo);
	hash.update(`blob ${content.length}\0`);
	hash.update(content);
	return hash.digest("hex");
}

async function hashGitBlobFile(
	filePath: string,
	expectedSize: bigint,
	oidLength: 20 | 32,
	deadlineMs?: number,
): Promise<{ oid: string } | "budget_exceeded" | "size_changed"> {
	const algo = oidLength === 32 ? "sha256" : "sha1";
	const hash = createHash(algo);
	hash.update(`blob ${expectedSize}\0`);
	const chunk = Buffer.allocUnsafe(STREAM_HASH_CHUNK_BYTES);
	let totalRead = 0n;
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		handle = await open(filePath, "r");
		while (true) {
			if (deadlineMs !== undefined && totalRead > 0n && performance.now() >= deadlineMs) {
				return "budget_exceeded";
			}
			const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
			if (bytesRead === 0) break;
			totalRead += BigInt(bytesRead);
			if (totalRead > expectedSize) return "size_changed";
			hash.update(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
		}
		if (totalRead !== expectedSize) return "size_changed";
		return { oid: hash.digest("hex") };
	} finally {
		await handle?.close().catch(() => {});
	}
}

function isExecutableMode(mode: number): boolean {
	return (mode & 0o100) !== 0;
}

/**
 * Pure TypeScript, zero-subprocess Git status scanner with caching and filesystem watching.
 */
export class GitStatusMonitor {
	private cwd: string;
	private repo: ResolvedGitRepo | null = null;
	private store: GitObjectStore | undefined;
	private storeObjectsDir: string | undefined;
	private cachedIndex: ParsedIndex | undefined;
	private cachedHeadOid: string | undefined;
	private cachedHeadTree: Map<string, TreeEntry> | undefined;
	private cachedAheadBehind:
		| {
				headOid: string;
				upstreamOid: string;
				ahead: number;
				behind: number;
				truncated: boolean;
		  }
		| undefined;
	private readonly blobHashCache = new Map<string, { mtimeNs: bigint; size: bigint; oid: string }>();
	private snapshot: GitStatusSnapshot = EMPTY_GIT_SNAPSHOT;
	private lastScanMs: number | undefined;
	private lastError: string | undefined;

	private watchers: FSWatcher[] = [];
	private watchingWorktreesDir = false;
	private debounceTimer: ReturnType<typeof setTimeout> | undefined;
	private pollTimer: ReturnType<typeof setInterval> | undefined;
	private activeScan: Promise<GitStatusSnapshot> | undefined;
	private rescanPending = false;
	private generation = 0;
	private started = false;
	private disposed = false;

	private readonly showAheadBehind: () => boolean;
	private readonly showUntracked: () => boolean;
	private readonly refreshIntervalMs: () => number;
	private readonly onChange: (snapshot: GitStatusSnapshot) => void;
	private readonly maxScanMs: number;
	private readonly maxWorktreeEntries: number;
	private readonly maxStreamHashBytes: number;

	constructor(options: {
		cwd: string;
		showAheadBehind: () => boolean;
		showUntracked: () => boolean;
		refreshIntervalMs: () => number;
		onChange: (snapshot: GitStatusSnapshot) => void;
		maxScanMs?: number;
		maxWorktreeEntries?: number;
		maxStreamHashBytes?: number;
	}) {
		this.cwd = options.cwd;
		this.showAheadBehind = options.showAheadBehind;
		this.showUntracked = options.showUntracked;
		this.refreshIntervalMs = options.refreshIntervalMs;
		this.onChange = options.onChange;
		this.maxScanMs = options.maxScanMs ?? MAX_SCAN_MS;
		this.maxWorktreeEntries = options.maxWorktreeEntries ?? MAX_WORKTREE_ENTRIES;
		this.maxStreamHashBytes = options.maxStreamHashBytes ?? MAX_STREAM_HASH_BYTES;
		this.initRepo(options.cwd);
	}

	getSnapshot(): GitStatusSnapshot {
		return this.snapshot;
	}

	getDiagnostics(): GitMonitorDiagnostics {
		return {
			activeWatchers: this.watchers.length,
			activeTimers: (this.pollTimer ? 1 : 0) + (this.debounceTimer ? 1 : 0),
			...(this.lastScanMs !== undefined ? { lastScanMs: this.lastScanMs } : {}),
			...(this.lastError ? { lastError: this.lastError } : {}),
			blobHashCacheSize: this.blobHashCache.size,
			commitHeaderCacheSize: this.store?.getCommitHeaderCacheSize() ?? 0,
			aheadBehindCached: this.cachedAheadBehind !== undefined,
			scanTruncated: Boolean(this.snapshot.scanTruncated),
			unhashedLargeCount: this.snapshot.unhashedLargeCount ?? 0,
			aheadBehindTruncated: Boolean(this.snapshot.aheadBehindTruncated),
		};
	}

	start(): void {
		if (this.disposed) return;
		this.started = true;
		if (!this.repo) return;
		this.setupWatchers();
		this.setupPollTimer();
		void this.refresh();
	}

	setCwd(cwd: string): void {
		if (cwd === this.cwd) return;
		this.cwd = cwd;
		this.generation += 1;
		this.closeWatchers();
		if (this.debounceTimer) {
			clearTimeout(this.debounceTimer);
			this.debounceTimer = undefined;
		}
		this.store = undefined;
		this.storeObjectsDir = undefined;
		this.cachedIndex = undefined;
		this.cachedHeadOid = undefined;
		this.cachedHeadTree = undefined;
		this.cachedAheadBehind = undefined;
		this.lastScanMs = undefined;
		this.lastError = undefined;
		this.blobHashCache.clear();
		this.initRepo(cwd);
		if (!this.disposed && this.repo) {
			if (this.started) {
				this.setupWatchers();
				this.setupPollTimer();
				void this.refresh();
			}
		} else {
			if (this.pollTimer) {
				clearInterval(this.pollTimer);
				this.pollTimer = undefined;
			}
			this.updateSnapshot(EMPTY_GIT_SNAPSHOT);
		}
	}

	scheduleRefresh(delayMs = 200): void {
		if (this.disposed || !this.repo) return;
		if (this.debounceTimer) clearTimeout(this.debounceTimer);
		this.debounceTimer = setTimeout(() => {
			this.debounceTimer = undefined;
			void this.refresh();
		}, delayMs);
		this.debounceTimer.unref?.();
	}

	async refresh(): Promise<GitStatusSnapshot> {
		if (this.disposed || !this.repo) return this.snapshot;
		if (this.activeScan) {
			this.rescanPending = true;
			await this.activeScan;
			if (this.disposed || !this.repo) return this.snapshot;
			if (!this.rescanPending) return this.snapshot;
		}

		const gen = this.generation;
		const repo = this.repo;
		this.rescanPending = false;

		let run: Promise<GitStatusSnapshot> | undefined;
		run = (async (): Promise<GitStatusSnapshot> => {
			const startedAt = performance.now();
			try {
				const next = await this.scan(repo);
				if (!this.disposed && this.generation === gen) {
					this.lastScanMs = performance.now() - startedAt;
					this.lastError = undefined;
					this.updateSnapshot(next);
				}
				return this.snapshot;
			} catch (err) {
				if (!this.disposed && this.generation === gen) {
					this.lastScanMs = performance.now() - startedAt;
					this.lastError = err instanceof Error ? err.message : String(err);
				}
				return this.snapshot;
			} finally {
				if (this.activeScan === run) this.activeScan = undefined;
				if (this.rescanPending && !this.disposed && this.generation === gen) {
					this.rescanPending = false;
					this.scheduleRefresh(150);
				}
			}
		})();

		this.activeScan = run;
		return run;
	}

	dispose(): void {
		this.disposed = true;
		if (this.debounceTimer) {
			clearTimeout(this.debounceTimer);
			this.debounceTimer = undefined;
		}
		if (this.pollTimer) {
			clearInterval(this.pollTimer);
			this.pollTimer = undefined;
		}
		this.closeWatchers();
	}

	private initRepo(cwd: string): void {
		this.repo = resolveGitRepo(cwd);
		if (this.repo) {
			const nextObjectsDir = join(this.repo.commonDir, "objects");
			if (!this.store || this.storeObjectsDir !== nextObjectsDir) {
				this.store = new GitObjectStore(this.repo.commonDir, this.repo.oidLength);
				this.storeObjectsDir = nextObjectsDir;
			}
			const head = readHeadInfo(this.repo.gitDir);
			this.snapshot = {
				...EMPTY_GIT_SNAPSHOT,
				isRepo: true,
				repoRoot: this.repo.repoRoot,
				branch: head.branch,
				detached: head.detached,
				operation: detectOperation(this.repo.gitDir),
				isWorktree: this.repo.isWorktree,
				worktreeName: this.repo.worktreeName,
				worktreeLocked: this.repo.isWorktree && existsSync(join(this.repo.gitDir, "locked")),
				mainRepoName: this.repo.mainRepoName,
				linkedWorktreeCount: countLinkedWorktrees(this.repo.commonDir),
			};
		} else {
			this.store = undefined;
			this.storeObjectsDir = undefined;
			this.snapshot = EMPTY_GIT_SNAPSHOT;
		}
	}

	private attachWatcher(dir: string, recursive: boolean): boolean {
		if (!existsSync(dir)) return false;
		const onEvent = (_event: string, filename: string | Buffer | null) => {
			const name = typeof filename === "string" ? filename : filename?.toString("utf8");
			if (name?.endsWith(".lock")) return;
			this.scheduleRefresh(200);
		};
		try {
			const watcher = watch(dir, { persistent: false, recursive }, onEvent);
			watcher.on("error", () => {
				// Watcher errors are non-fatal; periodic fallback poll remains active.
			});
			this.watchers.push(watcher);
			return true;
		} catch {
			if (!recursive) return false;
			try {
				const watcher = watch(dir, { persistent: false }, onEvent);
				watcher.on("error", () => {});
				this.watchers.push(watcher);
				return true;
			} catch {
				return false;
			}
		}
	}

	private setupWatchers(): void {
		this.closeWatchers();
		if (!this.repo) return;

		// Watch per-worktree gitDir (HEAD, index, MERGE_HEAD, rebase-*, locked, config.worktree)
		this.attachWatcher(this.repo.gitDir, false);

		// Watch shared commonDir (config, packed-refs, creation of worktrees/)
		if (this.repo.commonDir !== this.repo.gitDir) {
			this.attachWatcher(this.repo.commonDir, false);
		}

		// Recursively watch refs/ so slash-containing branches (feat/foo) and refs/remotes/* fire immediately
		const refsDir = join(this.repo.commonDir, "refs");
		if (!this.attachWatcher(refsDir, true)) {
			this.attachWatcher(join(refsDir, "heads"), false);
			this.attachWatcher(join(refsDir, "remotes"), false);
		}

		// Watch worktrees/ metadata for live add/remove/lock/unlock updates
		this.watchingWorktreesDir = this.attachWatcher(join(this.repo.commonDir, "worktrees"), true);
	}

	private setupPollTimer(): void {
		if (this.pollTimer) {
			clearInterval(this.pollTimer);
			this.pollTimer = undefined;
		}
		const interval = Math.max(3_000, this.refreshIntervalMs());
		this.pollTimer = setInterval(() => {
			if (!this.disposed && this.repo) void this.refresh();
		}, interval);
		this.pollTimer.unref?.();
	}

	private closeWatchers(): void {
		for (const watcher of this.watchers) {
			try {
				watcher.close();
			} catch {
				// ignore
			}
		}
		this.watchers = [];
		this.watchingWorktreesDir = false;
	}

	private updateSnapshot(next: GitStatusSnapshot): void {
		const prev = this.snapshot;
		const changed =
			prev.isRepo !== next.isRepo ||
			prev.scanned !== next.scanned ||
			prev.branch !== next.branch ||
			prev.detached !== next.detached ||
			prev.operation !== next.operation ||
			prev.isWorktree !== next.isWorktree ||
			prev.worktreeName !== next.worktreeName ||
			prev.worktreeLocked !== next.worktreeLocked ||
			prev.mainRepoName !== next.mainRepoName ||
			prev.linkedWorktreeCount !== next.linkedWorktreeCount ||
			prev.staged !== next.staged ||
			prev.unstaged !== next.unstaged ||
			prev.untracked !== next.untracked ||
			prev.conflicted !== next.conflicted ||
			prev.ahead !== next.ahead ||
			prev.behind !== next.behind ||
			Boolean(prev.aheadBehindTruncated) !== Boolean(next.aheadBehindTruncated) ||
			Boolean(prev.scanTruncated) !== Boolean(next.scanTruncated) ||
			(prev.unhashedLargeCount ?? 0) !== (next.unhashedLargeCount ?? 0) ||
			prev.hasUpstream !== next.hasUpstream;
		this.snapshot = next;
		if (changed) this.onChange(next);
	}

	private setBlobHashCache(path: string, entry: { mtimeNs: bigint; size: bigint; oid: string }): void {
		this.blobHashCache.delete(path);
		this.blobHashCache.set(path, entry);
		if (this.blobHashCache.size > MAX_BLOB_HASH_CACHE_ENTRIES) {
			const oldest = this.blobHashCache.keys().next().value;
			if (oldest !== undefined) this.blobHashCache.delete(oldest);
		}
	}

	private async loadIndex(repo: ResolvedGitRepo): Promise<ParsedIndex> {
		const indexPath = join(repo.gitDir, "index");
		try {
			const st = await stat(indexPath, { bigint: true });
			if (this.cachedIndex && this.cachedIndex.mtimeNs === st.mtimeNs && this.cachedIndex.size === st.size) {
				return this.cachedIndex;
			}
			const buf = await readFile(indexPath);
			const parsed = parseGitIndexBuffer(buf, repo.oidLength);
			const indexedDirs = new Set<string>();
			const addAncestors = (entryPath: string) => {
				let slash = entryPath.indexOf("/");
				while (slash > 0) {
					indexedDirs.add(entryPath.slice(0, slash));
					slash = entryPath.indexOf("/", slash + 1);
				}
			};
			for (const entryPath of parsed.stage0.keys()) addAncestors(entryPath);
			for (const entryPath of parsed.conflictedPaths) addAncestors(entryPath);
			this.cachedIndex = { mtimeNs: st.mtimeNs, size: st.size, ...parsed, indexedDirs };
			return this.cachedIndex;
		} catch {
			return { mtimeNs: 0n, size: 0n, stage0: new Map(), conflictedPaths: new Set(), indexedDirs: new Set() };
		}
	}

	private loadHeadTree(repo: ResolvedGitRepo, headOid: string | undefined): Map<string, TreeEntry> {
		if (!headOid || !this.store) {
			this.cachedHeadOid = undefined;
			this.cachedHeadTree = undefined;
			return new Map();
		}
		if (this.cachedHeadOid === headOid && this.cachedHeadTree) {
			return this.cachedHeadTree;
		}
		let headers = this.store.readCommitHeaders(headOid);
		if (!headers) {
			// Packs may have been repacked since startup
			this.store.invalidatePacks();
			headers = this.store.readCommitHeaders(headOid);
		}
		const tree = new Map<string, TreeEntry>();
		if (headers?.tree) {
			flattenTree(this.store, headers.tree, repo.oidLength, "", tree);
		}
		this.cachedHeadOid = headOid;
		this.cachedHeadTree = tree;
		return tree;
	}

	private async scan(repo: ResolvedGitRepo): Promise<GitStatusSnapshot> {
		const head = readHeadInfo(repo.gitDir);
		const operation = detectOperation(repo.gitDir);
		const headOid =
			head.directOid ?? (head.headRef ? resolveRef(repo.gitDir, repo.commonDir, head.headRef) : undefined);
		const configTexts = readRepoConfigTexts(repo.gitDir, repo.commonDir);
		const fileMode = parseCoreFileMode(configTexts);
		const worktreeLocked = repo.isWorktree && existsSync(join(repo.gitDir, "locked"));
		const linkedWorktreeCount = countLinkedWorktrees(repo.commonDir);
		if (linkedWorktreeCount > 0 && !this.watchingWorktreesDir) {
			this.watchingWorktreesDir = this.attachWatcher(join(repo.commonDir, "worktrees"), true);
		}

		// 1. Ahead / Behind upstream (supports both remote tracking and local branch tracking `remote = .`)
		let ahead = 0;
		let behind = 0;
		let aheadBehindTruncated = false;
		let hasUpstream = false;
		if (this.showAheadBehind() && !head.detached && head.branch && headOid && this.store) {
			const upstream = parseBranchUpstream(configTexts, head.branch);
			if (upstream) {
				let upstreamRef: string;
				if (upstream.remote === ".") {
					upstreamRef = upstream.mergeRef.startsWith("refs/") ? upstream.mergeRef : `refs/heads/${upstream.mergeRef}`;
				} else {
					const remoteBranch = upstream.mergeRef.startsWith("refs/heads/")
						? upstream.mergeRef.slice("refs/heads/".length)
						: upstream.mergeRef;
					upstreamRef = `refs/remotes/${upstream.remote}/${remoteBranch}`;
				}
				const upstreamOid = resolveRef(repo.gitDir, repo.commonDir, upstreamRef);
				if (upstreamOid) {
					hasUpstream = true;
					if (
						this.cachedAheadBehind &&
						this.cachedAheadBehind.headOid === headOid &&
						this.cachedAheadBehind.upstreamOid === upstreamOid
					) {
						ahead = this.cachedAheadBehind.ahead;
						behind = this.cachedAheadBehind.behind;
						aheadBehindTruncated = this.cachedAheadBehind.truncated;
					} else {
						const ab = computeAheadBehind(this.store, headOid, upstreamOid);
						ahead = ab.ahead;
						behind = ab.behind;
						aheadBehindTruncated = ab.truncated;
						this.cachedAheadBehind = {
							headOid,
							upstreamOid,
							ahead: ab.ahead,
							behind: ab.behind,
							truncated: ab.truncated,
						};
					}
				}
			}
		}

		// 2. Index + HEAD tree -> staged & conflicted
		const index = await this.loadIndex(repo);
		const headTree = this.loadHeadTree(repo, headOid);
		const conflicted = index.conflictedPaths.size;

		let staged = 0;
		for (const [entryPath, entry] of index.stage0) {
			if (entry.intentToAdd || index.conflictedPaths.has(entryPath)) continue;
			const headEntry = headTree.get(entryPath);
			if (!headEntry) {
				staged += 1;
			} else if (
				headEntry.oid !== entry.oid ||
				(fileMode && isExecutableMode(headEntry.mode) !== isExecutableMode(entry.mode))
			) {
				staged += 1;
			}
		}
		for (const headPath of headTree.keys()) {
			if (!index.stage0.has(headPath) && !index.conflictedPaths.has(headPath)) {
				staged += 1;
			}
		}

		// 3. Worktree vs Index -> unstaged (batched with shared scan budget)
		const scanStartedAt = performance.now();
		let unstaged = 0;
		let scanTruncated = false;
		let unhashedLargeCount = 0;
		const trackedEntries: IndexEntry[] = [];
		for (const [entryPath, entry] of index.stage0) {
			if (entry.assumeValid || entry.skipWorktree || index.conflictedPaths.has(entryPath)) continue;
			if (entry.mode === 0o160000) continue; // skip gitlink submodules
			if (entry.intentToAdd) {
				unstaged += 1;
				continue;
			}
			trackedEntries.push(entry);
		}

		for (let i = 0; i < trackedEntries.length; i += TRACKED_STAT_CONCURRENCY) {
			if (performance.now() - scanStartedAt >= this.maxScanMs) {
				scanTruncated = true;
				break;
			}
			const batch = trackedEntries.slice(i, i + TRACKED_STAT_CONCURRENCY);
			const results = await Promise.all(
				batch.map((entry) => this.isTrackedEntryUnstaged(repo, index, entry, fileMode, scanStartedAt)),
			);
			for (const res of results) {
				if (res.dirty) unstaged += 1;
				if (res.unhashedLarge) unhashedLargeCount += 1;
				if (res.budgetExceeded) scanTruncated = true;
			}
		}

		// 4. Untracked files (respecting global excludes, .git/info/exclude & .gitignore, shared time/count budget)
		let untracked = 0;
		if (this.showUntracked()) {
			if (performance.now() - scanStartedAt < this.maxScanMs) {
				const globalExcludes = resolveGlobalExcludesPath(configTexts);
				const baseRules: IgnoreRule[] = [
					...(globalExcludes ? parseIgnoreFile(globalExcludes, "") : []),
					...parseIgnoreFile(join(repo.commonDir, "info", "exclude"), ""),
					...parseIgnoreFile(join(repo.repoRoot, ".gitignore"), ""),
				];
				const untrackedResult = await this.countUntracked(
					repo.repoRoot,
					index,
					index.indexedDirs,
					baseRules,
					scanStartedAt,
				);
				untracked = untrackedResult.count;
				if (untrackedResult.truncated) scanTruncated = true;
			} else {
				scanTruncated = true;
			}
		}

		return {
			isRepo: true,
			scanned: true,
			repoRoot: repo.repoRoot,
			branch: head.branch,
			detached: head.detached,
			operation,
			isWorktree: repo.isWorktree,
			worktreeName: repo.worktreeName,
			worktreeLocked,
			mainRepoName: repo.mainRepoName,
			linkedWorktreeCount,
			staged,
			unstaged,
			untracked,
			conflicted,
			ahead,
			behind,
			aheadBehindTruncated,
			scanTruncated,
			unhashedLargeCount,
			hasUpstream,
		};
	}

	private async isTrackedEntryUnstaged(
		repo: ResolvedGitRepo,
		index: ParsedIndex,
		entry: IndexEntry,
		fileMode: boolean,
		scanStartedAt: number,
	): Promise<TrackedEntryCheckResult> {
		const clean: TrackedEntryCheckResult = { dirty: false, unhashedLarge: false, budgetExceeded: false };
		const dirty: TrackedEntryCheckResult = { dirty: true, unhashedLarge: false, budgetExceeded: false };
		const fullPath = join(repo.repoRoot, entry.path);
		try {
			const st = await lstat(fullPath, { bigint: true });
			const isSymlinkEntry = (entry.mode & 0o170000) === 0o120000;
			if (isSymlinkEntry) {
				if (!st.isSymbolicLink()) return dirty;
				const target = await readlink(fullPath);
				const oid = hashGitBlob(Buffer.from(target, "utf8"), repo.oidLength);
				return oid !== entry.oid ? dirty : clean;
			}
			if (!st.isFile()) return dirty;
			if (fileMode && isExecutableMode(Number(st.mode)) !== isExecutableMode(entry.mode)) {
				return dirty;
			}

			const emptyBlobOid = repo.oidLength === 32 ? EMPTY_BLOB_OID_SHA256 : EMPTY_BLOB_OID_SHA1;
			if (st.size === 0n) {
				return entry.oid !== emptyBlobOid ? dirty : clean;
			}
			if (entry.oid === emptyBlobOid) {
				return dirty;
			}

			const isSmudged = entry.fileSize === 0;
			if (!isSmudged && Number(st.size & 0xffffffffn) !== entry.fileSize) {
				return dirty;
			}

			const entryMtimeNs = BigInt(entry.mtimeSec) * 1_000_000_000n + BigInt(entry.mtimeNsec);
			const mtimeChanged = st.mtimeNs !== entryMtimeNs;
			const isRacy =
				entryMtimeNs >= index.mtimeNs ||
				(entry.mtimeNsec === 0 && BigInt(entry.mtimeSec) >= index.mtimeNs / 1_000_000_000n);

			if (!isSmudged && !mtimeChanged && !isRacy) {
				return clean;
			}

			const nowNs = BigInt(Date.now()) * 1_000_000n;
			const inRacyWindow = isRacy && st.mtimeNs >= nowNs - 2_000_000_000n && st.mtimeNs <= nowNs + 2_000_000_000n;
			if (!inRacyWindow) {
				const cached = this.blobHashCache.get(entry.path);
				if (cached && cached.mtimeNs === st.mtimeNs && cached.size === st.size) {
					this.blobHashCache.delete(entry.path);
					this.blobHashCache.set(entry.path, cached);
					return cached.oid !== entry.oid ? dirty : clean;
				}
			}

			if (st.size > BigInt(this.maxStreamHashBytes)) {
				const conservativeDirty = mtimeChanged || isSmudged;
				return { dirty: conservativeDirty, unhashedLarge: conservativeDirty, budgetExceeded: false };
			}

			const deadlineMs = scanStartedAt + this.maxScanMs;
			if (performance.now() >= deadlineMs) {
				const conservativeDirty = mtimeChanged || isSmudged;
				return { dirty: conservativeDirty, unhashedLarge: conservativeDirty, budgetExceeded: true };
			}

			const hashed = await hashGitBlobFile(fullPath, st.size, repo.oidLength, deadlineMs);
			if (hashed === "size_changed") return dirty;
			if (hashed === "budget_exceeded") {
				const conservativeDirty = mtimeChanged || isSmudged;
				return { dirty: conservativeDirty, unhashedLarge: conservativeDirty, budgetExceeded: true };
			}

			if (!inRacyWindow) {
				this.setBlobHashCache(entry.path, { mtimeNs: st.mtimeNs, size: st.size, oid: hashed.oid });
			}
			return hashed.oid !== entry.oid ? dirty : clean;
		} catch {
			// File deleted in worktree
			return dirty;
		}
	}

	private async countUntracked(
		repoRoot: string,
		index: ParsedIndex,
		indexedDirs: ReadonlySet<string>,
		rootRules: IgnoreRule[],
		startedAt: number,
	): Promise<{ count: number; truncated: boolean }> {
		let untracked = 0;
		let visited = 0;
		let truncated = false;

		const walk = async (relDir: string, rules: IgnoreRule[]): Promise<void> => {
			if (visited >= this.maxWorktreeEntries || performance.now() - startedAt >= this.maxScanMs) {
				truncated = true;
				return;
			}
			const absDir = relDir ? join(repoRoot, relDir) : repoRoot;
			let entries: Dirent[];
			try {
				entries = await readdir(absDir, { withFileTypes: true });
			} catch {
				return;
			}

			let localRules = rules;
			if (relDir) {
				const nestedIgnore = join(absDir, ".gitignore");
				if (existsSync(nestedIgnore)) {
					const added = parseIgnoreFile(nestedIgnore, relDir);
					if (added.length > 0) localRules = [...rules, ...added];
				}
			}

			for (const entry of entries) {
				if (visited >= this.maxWorktreeEntries || performance.now() - startedAt >= this.maxScanMs) {
					truncated = true;
					return;
				}
				visited += 1;
				if (entry.name === ".git") continue;
				const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;

				if (entry.isDirectory()) {
					if (!indexedDirs.has(relPath) && isIgnored(relPath, true, localRules)) continue;
					// Skip embedded nested git repos (untouched submodules/nested checkouts)
					if (existsSync(join(absDir, entry.name, ".git"))) continue;
					await walk(relPath, localRules);
				} else {
					if (index.stage0.has(relPath) || index.conflictedPaths.has(relPath)) continue;
					if (isIgnored(relPath, false, localRules)) continue;
					untracked += 1;
				}
			}
		};

		await walk("", rootRules);
		return { count: untracked, truncated };
	}
}
