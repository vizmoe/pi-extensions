import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { GitStatusMonitor } from "../extensions/statusline/git.ts";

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
					assert.equal(/child_process|spawnSync|execFile|execSync/.test(src), false, `Found subprocess reference in ${full}`);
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
			assert.equal(sWt.untracked, 1);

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
});
