import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	computeAheadBehind,
	type GitObjectReader,
	GitObjectStore,
	GitStatusMonitor,
	parseGitIndexBuffer,
	resolveGitRepo,
} from "../extensions/statusline/git.ts";

function runGit(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
	}).trim();
}

async function scanOnce(cwd: string) {
	const monitor = new GitStatusMonitor({
		cwd,
		showAheadBehind: () => true,
		showUntracked: () => true,
		refreshIntervalMs: () => 60_000,
		onChange: () => {},
	});
	try {
		return await monitor.refresh();
	} finally {
		monitor.dispose();
	}
}

describe("pure-TS zero-subprocess GitStatusMonitor", () => {
	it("contains zero child_process imports across the entire extension source", () => {
		const root = join(process.cwd(), "extensions");
		const checkDir = (dir: string) => {
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				const full = join(dir, entry.name);
				if (entry.isDirectory()) {
					checkDir(full);
				} else if (entry.name.endsWith(".ts")) {
					const src = readFileSync(full, "utf8");
					assert.equal(
						/child_process|spawnSync|execFile|execSync/.test(src),
						false,
						`Found subprocess reference in ${full}`,
					);
				}
			}
		};
		checkDir(root);
	});

	it("handles unborn branch, staged, unstaged, deleted, untracked, and .gitignore rules accurately", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-sl-git-"));
		try {
			runGit(dir, "init", "-b", "main");

			// Unborn branch with 1 staged and 1 untracked
			writeFileSync(join(dir, ".gitignore"), "*.log\n!keep.log\nignored_dir/\n");
			writeFileSync(join(dir, "a.txt"), "hello\n");
			writeFileSync(join(dir, "untracked.txt"), "u\n");
			writeFileSync(join(dir, "debug.log"), "noise\n");
			writeFileSync(join(dir, "keep.log"), "important\n");
			mkdirSync(join(dir, "ignored_dir"));
			writeFileSync(join(dir, "ignored_dir", "secret.txt"), "skip\n");
			runGit(dir, "add", "a.txt", ".gitignore");

			const s1 = await scanOnce(dir);
			assert.equal(s1.isRepo, true);
			assert.equal(s1.branch, "main");
			assert.equal(s1.detached, false);
			assert.equal(s1.staged, 2); // a.txt + .gitignore
			assert.equal(s1.unstaged, 0);
			assert.equal(s1.untracked, 2); // untracked.txt + keep.log (debug.log & ignored_dir ignored)

			// Commit everything and confirm clean state
			runGit(dir, "add", "-A");
			runGit(dir, "commit", "-m", "initial");
			const s2 = await scanOnce(dir);
			assert.equal(s2.staged, 0);
			assert.equal(s2.unstaged, 0);
			assert.equal(s2.untracked, 0);
			assert.equal(s2.conflicted, 0);

			// Modify 1 file (unstaged), stage 1 new file, delete 1 tracked file in worktree, add 1 untracked
			writeFileSync(join(dir, "a.txt"), "hello modified longer\n");
			writeFileSync(join(dir, "staged.txt"), "new staged\n");
			runGit(dir, "add", "staged.txt");
			unlinkSync(join(dir, "untracked.txt"));
			writeFileSync(join(dir, "fresh.txt"), "brand new\n");

			const s3 = await scanOnce(dir);
			assert.equal(s3.staged, 1); // staged.txt
			assert.equal(s3.unstaged, 2); // a.txt modified + untracked.txt deleted
			assert.equal(s3.untracked, 1); // fresh.txt

			// Detached HEAD
			runGit(dir, "add", "-A");
			runGit(dir, "commit", "-m", "second");
			const sha = runGit(dir, "rev-parse", "HEAD");
			runGit(dir, "checkout", "--detach", sha);
			const s4 = await scanOnce(dir);
			assert.equal(s4.detached, true);
			assert.equal(s4.branch, sha.slice(0, 7));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("handles index v4, git worktrees, packfiles, ahead/behind, and merge conflicts", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-sl-git2-"));
		const bare = join(root, "remote.git");
		const repo = join(root, "repo");
		const wt = join(root, "wt");
		try {
			runGit(root, "init", "--bare", bare);
			runGit(root, "clone", bare, repo);
			runGit(repo, "checkout", "-b", "main");
			writeFileSync(join(repo, "file.txt"), "v1\n");
			runGit(repo, "add", "file.txt");
			runGit(repo, "commit", "-m", "c1");
			runGit(repo, "push", "-u", "origin", "main");

			// Switch to index v4 and repack objects into packfile v2
			runGit(repo, "update-index", "--index-version", "4");
			writeFileSync(join(repo, "file.txt"), "v2\n");
			runGit(repo, "add", "file.txt");
			runGit(repo, "commit", "-m", "c2");
			writeFileSync(join(repo, "file.txt"), "v3\n");
			runGit(repo, "add", "file.txt");
			runGit(repo, "commit", "-m", "c3");
			runGit(repo, "gc", "--aggressive");

			const sAhead = await scanOnce(repo);
			assert.equal(sAhead.branch, "main");
			assert.equal(sAhead.hasUpstream, true);
			assert.equal(sAhead.ahead, 2);
			assert.equal(sAhead.behind, 0);
			assert.equal(sAhead.staged, 0);
			assert.equal(sAhead.unstaged, 0);

			// Create a linked worktree and verify .git file + commondir handling
			runGit(repo, "worktree", "add", "-b", "feat/wt", wt, "origin/main");
			writeFileSync(join(wt, "wt-new.txt"), "in worktree\n");
			const sWt = await scanOnce(wt);
			assert.equal(sWt.isRepo, true);
			assert.equal(sWt.branch, "feat/wt");
			assert.equal(sWt.isWorktree, true);
			assert.equal(sWt.worktreeName, "wt");
			assert.equal(sWt.mainRepoName, "repo");
			assert.equal(sWt.worktreeLocked, false);
			assert.equal(sWt.linkedWorktreeCount, 1);
			assert.equal(sWt.untracked, 1);

			// Main repo sees 1 active linked worktree
			const sMainWithWt = await scanOnce(repo);
			assert.equal(sMainWithWt.isWorktree, false);
			assert.equal(sMainWithWt.linkedWorktreeCount, 1);

			// Create a real merge conflict in the worktree
			writeFileSync(join(wt, "file.txt"), "worktree edit\n");
			runGit(wt, "add", "file.txt");
			runGit(wt, "commit", "-m", "wt diverge");
			try {
				runGit(wt, "merge", "main");
			} catch {
				// Expected merge conflict
			}
			const sConflict = await scanOnce(wt);
			assert.equal(sConflict.operation, "merge");
			assert.equal(sConflict.conflicted, 1);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("handles local-tracking worktree ahead/behind, lock state, pruned worktrees, config.worktree, bare worktrees, and live setCwd", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-sl-wt-"));
		const mainDir = join(root, "alpha-repo");
		const wt1 = join(root, "wt-one");
		const wt2 = join(root, "wt-two");
		const bareDir = join(root, "bare-proj.git");
		const bareWt = join(root, "bare-wt");
		try {
			// Ensure hermetic global gitignore during test
			const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
			process.env.GIT_CONFIG_GLOBAL = "/dev/null";
			try {
				mkdirSync(mainDir);
				runGit(mainDir, "init", "-b", "main");
				writeFileSync(join(mainDir, "run.sh"), "#!/bin/sh\necho hi\n");
				runGit(mainDir, "add", "run.sh");
				runGit(mainDir, "commit", "-m", "base");

				// 1. Worktree tracking local branch (`remote = .`, `merge = refs/heads/main`)
				runGit(mainDir, "worktree", "add", "-b", "feat/local-track", "--track", wt1, "main");
				writeFileSync(join(wt1, "wt1.txt"), "ahead 1\n");
				runGit(wt1, "add", "wt1.txt");
				runGit(wt1, "commit", "-m", "wt1 commit");

				// Advance main by 2 commits -> wt1 should be ahead 1, behind 2
				writeFileSync(join(mainDir, "m1.txt"), "m1\n");
				runGit(mainDir, "add", "m1.txt");
				runGit(mainDir, "commit", "-m", "main +1");
				writeFileSync(join(mainDir, "m2.txt"), "m2\n");
				runGit(mainDir, "add", "m2.txt");
				runGit(mainDir, "commit", "-m", "main +2");

				// 2. Second worktree + lock state + stale/prunable filtering
				runGit(mainDir, "worktree", "add", "-b", "feat/second", wt2, "main");
				runGit(mainDir, "worktree", "lock", wt1);

				const sWt1Locked = await scanOnce(wt1);
				assert.equal(sWt1Locked.isWorktree, true);
				assert.equal(sWt1Locked.mainRepoName, "alpha-repo");
				assert.equal(sWt1Locked.worktreeLocked, true);
				assert.equal(sWt1Locked.linkedWorktreeCount, 2);
				assert.equal(sWt1Locked.hasUpstream, true);
				assert.equal(sWt1Locked.ahead, 1);
				assert.equal(sWt1Locked.behind, 2);

				// Delete wt2 directory without `git worktree prune` -> count should drop to 1
				rmSync(wt2, { recursive: true, force: true });
				runGit(mainDir, "worktree", "unlock", wt1);
				const sWt1After = await scanOnce(wt1);
				assert.equal(sWt1After.worktreeLocked, false);
				assert.equal(sWt1After.linkedWorktreeCount, 1);

				// 3. Per-worktree `config.worktree` override (core.fileMode = false only in wt1)
				runGit(mainDir, "config", "extensions.worktreeConfig", "true");
				runGit(mainDir, "config", "core.fileMode", "true");
				runGit(wt1, "config", "--worktree", "core.fileMode", "false");
				chmodSync(join(wt1, "run.sh"), 0o755);
				chmodSync(join(mainDir, "run.sh"), 0o755);

				const sWt1FileMode = await scanOnce(wt1);
				const sMainFileMode = await scanOnce(mainDir);
				assert.equal(sWt1FileMode.unstaged, 0, "config.worktree core.fileMode=false should ignore chmod in wt1");
				assert.equal(sMainFileMode.unstaged, 1, "main repo core.fileMode=true should detect chmod");

				// 4. Bare repository worktree strips `.git` suffix cleanly for mainRepoName
				runGit(root, "clone", "--bare", mainDir, bareDir);
				runGit(bareDir, "worktree", "add", "-b", "feat/bare", bareWt, "main");
				const sBareWt = await scanOnce(bareWt);
				assert.equal(sBareWt.isRepo, true);
				assert.equal(sBareWt.isWorktree, true);
				assert.equal(sBareWt.branch, "feat/bare");
				assert.equal(sBareWt.mainRepoName, "bare-proj");
				assert.equal(sBareWt.linkedWorktreeCount, 1);

				// 5. Dynamic setCwd switches monitor from main repo to linked worktree seamlessly + live fs.watch updates on slash branch
				let watchTriggered = false;
				let resolveWatch: (() => void) | undefined;
				const watchedBehind3 = new Promise<void>((resolve) => {
					resolveWatch = resolve;
				});
				const monitor = new GitStatusMonitor({
					cwd: mainDir,
					showAheadBehind: () => true,
					showUntracked: () => true,
					refreshIntervalMs: () => 60_000,
					onChange: (snap) => {
						if (snap.isWorktree && snap.behind === 3) {
							watchTriggered = true;
							resolveWatch?.();
						}
					},
				});
				try {
					monitor.start();
					const before = await monitor.refresh();
					assert.equal(before.isWorktree, false);
					assert.equal(before.branch, "main");
					monitor.setCwd(wt1);
					const after = await monitor.refresh();
					assert.equal(after.isWorktree, true);
					assert.equal(after.branch, "feat/local-track");
					assert.equal(after.ahead, 1);
					assert.equal(after.behind, 2);

					// Commit on `main` from outside wt1 -> recursive refs/ watcher should push wt1 behind 2 -> 3 without polling
					writeFileSync(join(mainDir, "m3.txt"), "m3\n");
					runGit(mainDir, "add", "m3.txt");
					runGit(mainDir, "commit", "-m", "main +3");

					let timer: ReturnType<typeof setTimeout> | undefined;
					try {
						await Promise.race([
							watchedBehind3,
							new Promise<void>((r) => {
								timer = setTimeout(r, 2_000);
							}),
						]);
					} finally {
						if (timer) clearTimeout(timer);
					}
					assert.equal(watchTriggered, true, "recursive refs/ watcher should detect external commit on tracked branch");
				} finally {
					monitor.dispose();
				}
			} finally {
				if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
				else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("detects same-second same-size modifications, racy-git entries, and Git-smudged index entries accurately", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-sl-racy-"));
		try {
			runGit(dir, "init", "-b", "main");
			const filePath = join(dir, "racy.txt");
			const indexPath = join(dir, ".git", "index");

			writeFileSync(filePath, "hello-world\n");
			runGit(dir, "add", "racy.txt");
			runGit(dir, "commit", "-m", "initial");

			// 1. Immediate same-second, same-size overwrite (nanosecond mtime delta)
			writeFileSync(filePath, "WORLD-HELLO\n");
			const sSameSec = await scanOnce(dir);
			assert.equal(sSameSec.unstaged, 1, "Same-second same-size modification must be detected");

			// 2. True racy-git: identical coarse second mtime on both worktree file and .git/index
			const coarseSec = Math.floor(Date.now() / 1000);
			writeFileSync(filePath, "hello-world\n");
			utimesSync(filePath, coarseSec, coarseSec);
			runGit(dir, "add", "racy.txt");
			runGit(dir, "commit", "--amend", "--no-edit");
			utimesSync(indexPath, coarseSec, coarseSec);

			const sRacyClean = await scanOnce(dir);
			assert.equal(sRacyClean.unstaged, 0, "Unmodified racy-git file should verify clean");

			writeFileSync(filePath, "12345678901\n"); // exact same 12-byte size
			utimesSync(filePath, coarseSec, coarseSec);
			const sRacyDirty = await scanOnce(dir);
			assert.equal(sRacyDirty.unstaged, 1, "Racy-git file overwritten with identical mtime & size must detect dirty");

			// 3. Real Git-smudged racy-clean index entry (`fileSize === 0` for non-empty file)
			writeFileSync(filePath, "hello-world\n");
			runGit(dir, "checkout", "--", "racy.txt");
			const smudgePath = join(dir, "smudge.txt");
			writeFileSync(smudgePath, "smudged-data\n");
			runGit(dir, "add", "smudge.txt");
			runGit(dir, "commit", "-m", "smudge");
			const smudgeSt = statSync(smudgePath);
			utimesSync(indexPath, smudgeSt.mtime, smudgeSt.mtime);
			// Modify smudge.txt at the exact same mtime & size, then rewrite index via another file -> Git smudges fileSize=0
			writeFileSync(smudgePath, "SMUDGED-EDIT\n");
			utimesSync(smudgePath, smudgeSt.mtime, smudgeSt.mtime);
			writeFileSync(join(dir, "trigger.txt"), "trigger\n");
			runGit(dir, "add", "trigger.txt");

			const parsed = parseGitIndexBuffer(readFileSync(indexPath));
			const smudgeEntry = parsed.stage0.get("smudge.txt");
			assert.ok(smudgeEntry);
			assert.equal(smudgeEntry.fileSize, 0, "Git must smudge racy-dirty entry with fileSize=0");

			const sSmudgeDirty = await scanOnce(dir);
			assert.equal(sSmudgeDirty.unstaged, 1, "Modified Git-smudged entry must hash and report dirty");

			// Revert content to match index OID while entry remains smudged (fileSize=0) -> must hash and report clean
			writeFileSync(smudgePath, "smudged-data\n");
			const sSmudgeClean = await scanOnce(dir);
			assert.equal(sSmudgeClean.unstaged, 0, "Clean Git-smudged entry must hash and report clean (not false dirty)");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("hashes >8 MiB files via streaming blob hash for both dirty edits and reverted mtime changes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-sl-large-"));
		try {
			runGit(dir, "init", "-b", "main");
			const largePath = join(dir, "large.bin");
			const sizeBytes = 9 * 1024 * 1024;
			const buf = Buffer.alloc(sizeBytes, 0x41); // 9 MiB of 'A'
			writeFileSync(largePath, buf);
			runGit(dir, "add", "large.bin");
			runGit(dir, "commit", "-m", "add 9MiB file");

			const monitor = new GitStatusMonitor({
				cwd: dir,
				showAheadBehind: () => true,
				showUntracked: () => true,
				refreshIntervalMs: () => 60_000,
				onChange: () => {},
			});
			try {
				const sClean = await monitor.refresh();
				assert.equal(sClean.unstaged, 0);

				// Flip 1 byte in place (same 9 MiB size, bumped mtime) -> unstaged === 1
				const baseSec = Math.floor(statSync(largePath).mtimeMs / 1000);
				buf[5 * 1024 * 1024] = 0x42;
				writeFileSync(largePath, buf);
				utimesSync(largePath, baseSec + 5, baseSec + 5);

				const sDirty = await monitor.refresh();
				assert.equal(sDirty.unstaged, 1, "Same-size 1-byte edit in 9 MiB file must be detected via streaming hash");

				// Revert content back while keeping a new mtime -> streaming hash verifies clean (unstaged === 0)
				buf[5 * 1024 * 1024] = 0x41;
				writeFileSync(largePath, buf);
				utimesSync(largePath, baseSec + 10, baseSec + 10);

				const sReverted = await monitor.refresh();
				assert.equal(sReverted.unstaged, 0, "Reverted 9 MiB file with changed mtime must hash clean");

				// Second scan with same mtime & size hits bounded blobHashCache cleanly
				const sCached = await monitor.refresh();
				assert.equal(sCached.unstaged, 0);
			} finally {
				monitor.dispose();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("computes exact 130-commit linear ahead/behind, handles clock skew, and propagates truncation without fabricating counts", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-sl-ab130-"));
		try {
			runGit(dir, "init", "-b", "base");

			// Build 131 real packed commits (base + 130 linear commits on feat) in one fast-import call
			const stream: string[] = [];
			const baseTs = 1_700_000_000;
			stream.push(
				`commit refs/heads/base\nmark :1\ncommitter Test <test@example.com> ${baseTs} +0000\ndata 4\nc000\nM 100644 inline file.txt\ndata 2\n0\n`,
			);
			for (let i = 1; i <= 130; i++) {
				const msg = `c${String(i).padStart(3, "0")}`;
				const body = `${i}\n`;
				stream.push(
					`commit refs/heads/feat\nmark :${i + 1}\ncommitter Test <test@example.com> ${baseTs + i} +0000\ndata ${msg.length}\n${msg}\nfrom :${i}\nM 100644 inline file.txt\ndata ${body.length}\n${body}`,
				);
			}
			execFileSync("git", ["fast-import", "--quiet"], {
				cwd: dir,
				input: stream.join("\n"),
				env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
			});
			runGit(dir, "checkout", "feat");
			runGit(dir, "branch", "--set-upstream-to=base", "feat");

			const snap = await scanOnce(dir);
			assert.equal(snap.branch, "feat");
			assert.equal(snap.hasUpstream, true);
			assert.equal(snap.ahead, 130);
			assert.equal(snap.behind, 0);
			assert.equal(snap.aheadBehindTruncated, false);

			// Verify truncation propagation with small maxWalk never fabricates behind=1
			const repo = resolveGitRepo(dir);
			assert.ok(repo);
			const store = new GitObjectStore(repo.commonDir, repo.oidLength);
			const headOid = runGit(dir, "rev-parse", "HEAD");
			const baseOid = runGit(dir, "rev-parse", "base");

			const exact = computeAheadBehind(store, headOid, baseOid, 200);
			assert.deepEqual(exact, { ahead: 130, behind: 0, truncated: false });

			const truncated = computeAheadBehind(store, headOid, baseOid, 20);
			assert.deepEqual(truncated, { ahead: 0, behind: 0, truncated: true });

			// Verify clock-skewed commit graphs converge to exact ahead/behind counts
			const makeCommitObj = (parents: string[], ts: number) => ({
				type: "commit" as const,
				data: Buffer.from(
					[
						"tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904",
						...parents.map((p) => `parent ${p}`),
						`author Test <t@e.com> ${ts} +0000`,
						`committer Test <t@e.com> ${ts} +0000`,
						"",
						"msg",
					].join("\n"),
					"utf8",
				),
			});

			// Direct skew: U(100) -> A(50) -> X(70) -> P(60), L(90) -> B(80) -> X(70)
			const directSkewStore: GitObjectReader = {
				readObject(oid) {
					const map: Record<string, ReturnType<typeof makeCommitObj>> = {
						L: makeCommitObj(["B"], 90),
						B: makeCommitObj(["X"], 80),
						U: makeCommitObj(["A"], 100),
						A: makeCommitObj(["X"], 50),
						X: makeCommitObj(["P"], 70),
						P: makeCommitObj([], 60),
					};
					return map[oid];
				},
			};
			assert.deepEqual(computeAheadBehind(directSkewStore, "L", "U"), { ahead: 2, behind: 2, truncated: false });

			// Diamond skew: L(100) -> [M(90), B(80)], M -> J(5) -> K(4) -> C(10), B -> C(10), U(95) -> J(5)
			const diamondSkewStore: GitObjectReader = {
				readObject(oid) {
					const map: Record<string, ReturnType<typeof makeCommitObj>> = {
						L: makeCommitObj(["M", "B"], 100),
						M: makeCommitObj(["J"], 90),
						B: makeCommitObj(["C"], 80),
						U: makeCommitObj(["J"], 95),
						J: makeCommitObj(["K"], 5),
						K: makeCommitObj(["C"], 4),
						C: makeCommitObj([], 10),
					};
					return map[oid];
				},
			};
			assert.deepEqual(computeAheadBehind(diamondSkewStore, "L", "U"), { ahead: 3, behind: 1, truncated: false });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reports scanTruncated on worktree/time limits without falsely marking unvisited tracked files deleted", async () => {
		const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
		process.env.GIT_CONFIG_GLOBAL = "/dev/null";
		const dir = mkdtempSync(join(tmpdir(), "pi-sl-trunc-"));
		try {
			runGit(dir, "init", "-b", "main");
			for (let i = 0; i < 8; i++) {
				writeFileSync(join(dir, `tracked-${i}.txt`), `tracked-${i}\n`);
			}
			runGit(dir, "add", "-A");
			runGit(dir, "commit", "-m", "seed tracked");
			for (let i = 0; i < 6; i++) {
				writeFileSync(join(dir, `extra-${i}.txt`), `extra-${i}\n`);
			}

			// 1. Worktree entry cap triggers scanTruncated=true in untracked walk while keeping tracked files clean
			const entryLimited = new GitStatusMonitor({
				cwd: dir,
				showAheadBehind: () => true,
				showUntracked: () => true,
				refreshIntervalMs: () => 60_000,
				onChange: () => {},
				maxWorktreeEntries: 5,
			});
			try {
				const snap = await entryLimited.refresh();
				assert.equal(snap.isRepo, true);
				assert.equal(snap.scanned, true);
				assert.equal(snap.unstaged, 0, "Worktree cap must not mark tracked files unstaged/deleted");
				assert.equal(snap.scanTruncated, true);
				assert.equal(snap.unhashedLargeCount, 0);
				const diag = entryLimited.getDiagnostics();
				assert.equal(diag.scanTruncated, true);
				assert.equal(diag.unhashedLargeCount, 0);
				assert.equal(typeof diag.lastScanMs, "number");
			} finally {
				entryLimited.dispose();
			}

			// 2. Scan time budget expiry (`maxScanMs: 0`) aborts Step 3 early without falsely marking unvisited tracked files deleted
			const timeLimited = new GitStatusMonitor({
				cwd: dir,
				showAheadBehind: () => true,
				showUntracked: () => true,
				refreshIntervalMs: () => 60_000,
				onChange: () => {},
				maxScanMs: 0,
			});
			try {
				const snap = await timeLimited.refresh();
				assert.equal(snap.isRepo, true);
				assert.equal(snap.scanned, true);
				assert.equal(snap.unstaged, 0, "Early budget exit must never falsely mark unvisited tracked files deleted");
				assert.equal(snap.scanTruncated, true);
				assert.equal(timeLimited.getDiagnostics().scanTruncated, true);
			} finally {
				timeLimited.dispose();
			}

			// 3. Normal generous budgets complete with exact accuracy (`scanTruncated: false`)
			const exactSnap = await scanOnce(dir);
			assert.equal(exactSnap.scanTruncated, false);
			assert.equal(exactSnap.unhashedLargeCount, 0);
			assert.equal(exactSnap.unstaged, 0);
			assert.equal(exactSnap.untracked, 6);
		} finally {
			if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
			else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("tracks unhashedLargeCount when modified tracked files exceed maxStreamHashBytes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-sl-unhashed-"));
		try {
			runGit(dir, "init", "-b", "main");
			const largeA = join(dir, "blob-a.bin");
			const largeB = join(dir, "blob-b.bin");
			const payload = Buffer.alloc(512, 0x61); // 512 bytes > test cap (128 bytes)
			writeFileSync(largeA, payload);
			writeFileSync(largeB, payload);
			runGit(dir, "add", "-A");
			runGit(dir, "commit", "-m", "add blobs");

			const monitor = new GitStatusMonitor({
				cwd: dir,
				showAheadBehind: () => true,
				showUntracked: () => true,
				refreshIntervalMs: () => 60_000,
				onChange: () => {},
				maxStreamHashBytes: 128,
			});
			try {
				// Clean files with unchanged mtime & size do not trigger unhashedLargeCount
				const cleanSnap = await monitor.refresh();
				assert.equal(cleanSnap.unstaged, 0);
				assert.equal(cleanSnap.unhashedLargeCount, 0);
				assert.equal(cleanSnap.scanTruncated, false);

				// Modify content in-place (same size, bumped mtime) on largeA -> exceeds 128B cap -> conservative dirty + unhashedLargeCount=1
				const baseSec = Math.floor(statSync(largeA).mtimeMs / 1000);
				const modified = Buffer.alloc(512, 0x62);
				writeFileSync(largeA, modified);
				utimesSync(largeA, baseSec + 10, baseSec + 10);

				const dirtySnap = await monitor.refresh();
				assert.equal(dirtySnap.unstaged, 1);
				assert.equal(dirtySnap.unhashedLargeCount, 1);
				assert.equal(dirtySnap.scanTruncated, false);
				assert.equal(monitor.getDiagnostics().unhashedLargeCount, 1);
			} finally {
				monitor.dispose();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("caches immutable commit headers in GitObjectStore and reports accurate GitStatusMonitor.getDiagnostics()", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-sl-diag-"));
		try {
			runGit(dir, "init", "-b", "base");
			writeFileSync(join(dir, "f.txt"), "v1\n");
			runGit(dir, "add", "f.txt");
			runGit(dir, "commit", "-m", "c1");
			runGit(dir, "checkout", "-b", "feat");
			runGit(dir, "branch", "--set-upstream-to=base", "feat");
			writeFileSync(join(dir, "f.txt"), "v2\n");
			runGit(dir, "add", "f.txt");
			runGit(dir, "commit", "-m", "c2");
			const headOid = runGit(dir, "rev-parse", "HEAD");
			const baseOid = runGit(dir, "rev-parse", "base");

			const repo = resolveGitRepo(dir);
			assert.ok(repo);
			const store = new GitObjectStore(repo.commonDir, repo.oidLength);
			assert.equal(store.getCommitHeaderCacheSize(), 0);

			let readObjectCalls = 0;
			const origReadObject = store.readObject.bind(store);
			store.readObject = (oid: string) => {
				readObjectCalls += 1;
				return origReadObject(oid);
			};

			const first = store.readCommitHeaders(headOid);
			assert.ok(first);
			assert.deepEqual(first.parents, [baseOid]);
			assert.equal(readObjectCalls, 1);
			assert.equal(store.getCommitHeaderCacheSize(), 1);

			// Second read hits commitHeaderCache with zero readObject calls and identical result
			const second = store.readCommitHeaders(headOid);
			assert.deepEqual(second, first);
			assert.equal(readObjectCalls, 1);

			// computeAheadBehind reuses cached commit headers on repeated calls
			const ab1 = computeAheadBehind(store, headOid, baseOid);
			const callsAfterFirstWalk = readObjectCalls;
			const ab2 = computeAheadBehind(store, headOid, baseOid);
			assert.deepEqual(ab1, { ahead: 1, behind: 0, truncated: false });
			assert.deepEqual(ab2, ab1);
			assert.equal(readObjectCalls, callsAfterFirstWalk, "Repeated walk should hit commitHeaderCache");

			// GitStatusMonitor.getDiagnostics() reflects watchers, scan timing, caches, and accuracy flags
			const monitor = new GitStatusMonitor({
				cwd: dir,
				showAheadBehind: () => true,
				showUntracked: () => true,
				refreshIntervalMs: () => 60_000,
				onChange: () => {},
			});
			try {
				monitor.start();
				const snap = await monitor.refresh();
				assert.equal(snap.ahead, 1);
				assert.equal(snap.behind, 0);
				const diag = monitor.getDiagnostics();
				assert.ok(diag.activeWatchers >= 1, "Started monitor should report active fs watchers");
				assert.ok(diag.lastScanMs !== undefined && diag.lastScanMs >= 0);
				assert.equal(diag.lastError, undefined);
				assert.equal(diag.aheadBehindCached, true);
				assert.ok(diag.commitHeaderCacheSize >= 2, "Should cache walked commit headers across scans");
				assert.equal(diag.scanTruncated, false);
				assert.equal(diag.unhashedLargeCount, 0);
				assert.equal(diag.aheadBehindTruncated, false);
			} finally {
				monitor.dispose();
			}
			assert.equal(monitor.getDiagnostics().activeWatchers, 0, "Disposed monitor must close all watchers");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
