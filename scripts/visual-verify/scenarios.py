"""
Visual verification scenario registry (S01–S17) and changed-file to scenario selector.
Each scenario runs real Pi 1.8.0 in an isolated PTY and returns structured capture data.
"""

from __future__ import annotations

import base64
import json
import shutil
import subprocess
import tempfile
import time
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from terminal import (
    MockMagpieServer,
    TerminalScreen,
    audit_footer_grids,
    audit_zero_unicode_ellipsis,
    find_btw_modal_bounds,
    find_editor_and_footer_bounds,
    find_footer_bounds,
    make_temp_agent_dir,
    run_git,
    run_pi_pty,
    run_pi_pty_session,
    slice_btw_modal_cells,
)

ISO_UTC_FMT = "%Y-%m-%dT%H:%M:%SZ"
DEFAULT_TEST_MODEL = "codex/gpt-6.2-astra"
DEV_NULL = "/dev/null"
STATUS_JSON_NAME = "status.json"


@dataclass
class ScenarioSpec:
    id: str
    slug: str
    title: str
    subtitle: str
    tags: tuple[str, ...]
    cols: int
    deterministic: bool
    runner: Callable[[RunContext], dict[str, Any]]


ISO_UTC_FMT = "%Y-%m-%dT%H:%M:%SZ"
DEFAULT_TEST_MODEL = "codex/gpt-6.2-astra"
DEV_NULL = "/dev/null"
STATUS_JSON_NAME = "status.json"


@dataclass
class RunContext:
    repo_root: Path
    img_dir: Path
    req_dir: Path
    renderer_bin: Path
    font_name: str
    font_size: float
    wide_icons: set[str]
    magpie_live: bool

    def render_png(
        self,
        filename: str,
        title: str,
        subtitle: str,
        rows: list[list[dict[str, Any]]] | None = None,
        sections: list[dict[str, Any]] | None = None,
    ) -> Path:
        out_path = self.img_dir / filename
        req: dict[str, Any] = {
            "outputPath": str(out_path),
            "title": title,
            "subtitle": subtitle,
            "fontName": self.font_name,
            "fontSize": self.font_size,
            "scale": 2.0,
            "bgColor": [20, 17, 16],
            "defaultFg": [226, 226, 228],
        }
        if sections is not None:
            req["sections"] = sections
        else:
            req["rows"] = rows or []
        req_path = self.req_dir / f"_req_{out_path.stem}.json"
        req_path.write_text(json.dumps(req), encoding="utf-8")
        subprocess.run([str(self.renderer_bin), str(req_path)], check=True)
        return out_path


# ---------------------------------------------------------------------------
# Deterministic Fixtures (Mock Magpie, Rich Pi v3 Session, Git Worktree Sandbox)
# ---------------------------------------------------------------------------


def check_magpie_live() -> bool:
    try:
        with urllib.request.urlopen(
            "http://127.0.0.1:3425/v1/magpie/quotas", timeout=0.8
        ) as resp:
            return resp.status == 200
    except (OSError, urllib.error.URLError):
        return False


def make_codex_payload(
    used_pct: int = 88,
    reset_delta_ms: int = (4 * 24 + 13) * 3_600_000 + 1_800_000,
    exp_delta_ms: int = (7 * 24 + 2) * 3_600_000,
) -> dict[str, Any]:
    now_ms = int(time.time() * 1000)
    return {
        "data": [
            {
                "provider": "codex",
                "name": "Codex",
                "plan": "prolite",
                "windows": [
                    {
                        "name": "7d",
                        "used": used_pct,
                        "remaining": 100 - used_pct,
                        "resetsAt": time.strftime(
                            ISO_UTC_FMT,
                            time.gmtime((now_ms + reset_delta_ms) / 1000),
                        ),
                        "credits": True,
                    }
                ],
                "balance": "39,200 credits",
                "resets": {
                    "count": 2,
                    "until": time.strftime(
                        ISO_UTC_FMT,
                        time.gmtime((now_ms + exp_delta_ms) / 1000),
                    ),
                },
            }
        ]
    }


def write_rich_session(
    path: Path, cwd: str, session_name: str | None = "refactor-auth"
) -> None:
    ts1 = "2026-12-05T23:05:00.000Z"
    ts2 = "2026-12-05T23:06:12.000Z"
    ts3 = "2026-12-05T23:07:30.000Z"
    ts4 = "2026-12-05T23:08:05.000Z"
    entries: list[dict[str, Any]] = [
        {
            "type": "session",
            "version": 3,
            "id": "test-rich-session-01",
            "timestamp": ts1,
            "cwd": cwd,
        },
        {
            "type": "model_change",
            "id": "e1",
            "parentId": None,
            "timestamp": ts1,
            "provider": "magpie",
            "modelId": DEFAULT_TEST_MODEL,
        },
        {
            "type": "thinking_level_change",
            "id": "e2",
            "parentId": "e1",
            "timestamp": ts1,
            "thinkingLevel": "max",
        },
    ]
    parent = "e2"
    if session_name:
        entries.append(
            {
                "type": "session_info",
                "id": "e3",
                "parentId": parent,
                "timestamp": ts1,
                "name": session_name,
            }
        )
        parent = "e3"
    entries.extend(
        [
            {
                "type": "message",
                "id": "e4",
                "parentId": parent,
                "timestamp": ts2,
                "message": {
                    "role": "user",
                    "content": [{"type": "text", "text": "Audit git worktree support"}],
                    "timestamp": 1796511972000,
                },
            },
            {
                "type": "message",
                "id": "e5",
                "parentId": "e4",
                "timestamp": ts2,
                "message": {
                    "role": "assistant",
                    "content": [
                        {"type": "text", "text": "Completed initial worktree audit."}
                    ],
                    "api": "openai-responses",
                    "provider": "magpie",
                    "model": DEFAULT_TEST_MODEL,
                    "stopReason": "stop",
                    "timestamp": 1796511980000,
                    "durationMs": 14200,
                    "usage": {
                        "input": 82000,
                        "output": 940,
                        "cacheRead": 118000,
                        "cacheWrite": 4200,
                        "totalTokens": 205140,
                        "cost": {
                            "input": 1.12,
                            "output": 0.14,
                            "cacheRead": 0.48,
                            "cacheWrite": 0.06,
                            "total": 1.80,
                        },
                    },
                },
            },
            {
                "type": "usage",
                "id": "e6",
                "parentId": "e5",
                "timestamp": ts3,
                "kind": "subagent",
                "provider": "magpie",
                "model": DEFAULT_TEST_MODEL,
                "usage": {
                    "input": 12400,
                    "output": 620,
                    "cacheRead": 28000,
                    "cacheWrite": 0,
                    "totalTokens": 41020,
                    "cost": {
                        "input": 0.09,
                        "output": 0.03,
                        "cacheRead": 0.02,
                        "cacheWrite": 0,
                        "total": 0.14,
                    },
                },
            },
            {
                "type": "message",
                "id": "e7",
                "parentId": "e6",
                "timestamp": ts4,
                "message": {
                    "role": "user",
                    "content": [
                        {
                            "type": "text",
                            "text": "Implement first-class worktree support",
                        }
                    ],
                    "timestamp": 1796512085000,
                },
            },
            {
                "type": "message",
                "id": "e8",
                "parentId": "e7",
                "timestamp": ts4,
                "message": {
                    "role": "assistant",
                    "content": [
                        {
                            "type": "text",
                            "text": "Implemented worktree metadata and recursive watching.",
                        }
                    ],
                    "api": "openai-responses",
                    "provider": "magpie",
                    "model": DEFAULT_TEST_MODEL,
                    "stopReason": "stop",
                    "timestamp": 1796512092000,
                    "durationMs": 6593,
                    "usage": {
                        "input": 18297,
                        "output": 451,
                        "cacheRead": 215800,
                        "cacheWrite": 0,
                        "totalTokens": 234548,
                        "cost": {
                            "input": 0.182,
                            "output": 0.042,
                            "cacheRead": 0.088,
                            "cacheWrite": 0,
                            "total": 0.312,
                        },
                    },
                },
            },
        ]
    )
    path.write_text("\n".join(json.dumps(e) for e in entries) + "\n", encoding="utf-8")


def build_git_worktree_sandbox(base: Path) -> tuple[Path, Path, Path]:
    """Create deterministic main repo + locked local-tracking worktree + conflict worktree."""
    sandbox = base / "sandbox"
    main_repo = sandbox / "alpha-repo"
    wt_auth = sandbox / "wt-auth"
    wt_conflict = sandbox / "wt-conflict"
    main_repo.mkdir(parents=True)

    run_git(str(main_repo), "init", "-b", "main")
    (main_repo / "app.ts").write_text("export const v = 1;\n", encoding="utf-8")
    run_git(str(main_repo), "add", "app.ts")
    run_git(str(main_repo), "commit", "-m", "init", commit_date="2026-12-05T12:00:00Z")

    run_git(
        str(main_repo),
        "worktree",
        "add",
        "-b",
        "feat/auth-flow",
        "--track",
        str(wt_auth),
        "main",
    )
    (wt_auth / "auth.ts").write_text("export const auth = true;\n", encoding="utf-8")
    run_git(str(wt_auth), "add", "auth.ts")
    run_git(
        str(wt_auth), "commit", "-m", "wt ahead 1", commit_date="2026-12-05T12:01:00Z"
    )

    (main_repo / "m1.ts").write_text("1\n", encoding="utf-8")
    run_git(str(main_repo), "add", "m1.ts")
    run_git(
        str(main_repo), "commit", "-m", "main +1", commit_date="2026-12-05T12:02:00Z"
    )
    (main_repo / "app.ts").write_text("export const v = 2;\n", encoding="utf-8")
    run_git(str(main_repo), "add", "app.ts")
    run_git(
        str(main_repo), "commit", "-m", "main +2", commit_date="2026-12-05T12:03:00Z"
    )

    (wt_auth / "staged.ts").write_text("staged\n", encoding="utf-8")
    run_git(str(wt_auth), "add", "staged.ts")
    (wt_auth / "auth.ts").write_text(
        "export const auth = 'modified';\n", encoding="utf-8"
    )
    (wt_auth / "scratch.tmp").write_text("untracked\n", encoding="utf-8")
    run_git(str(main_repo), "worktree", "lock", str(wt_auth))

    run_git(
        str(main_repo),
        "worktree",
        "add",
        "-b",
        "fix/conflict",
        str(wt_conflict),
        "HEAD~2",
    )
    (wt_conflict / "app.ts").write_text("export const v = 999;\n", encoding="utf-8")
    run_git(str(wt_conflict), "add", "app.ts")
    run_git(
        str(wt_conflict), "commit", "-m", "diverge", commit_date="2026-12-05T12:04:00Z"
    )
    try:
        run_git(str(wt_conflict), "merge", "main")
    except subprocess.CalledProcessError:
        pass
    return main_repo, wt_auth, wt_conflict


def build_clean_demo_repo(base: Path) -> Path:
    repo = base / "sandbox" / "demo-project"
    repo.mkdir(parents=True)
    run_git(str(repo), "init", "-b", "feat/statusline")
    (repo / "README.md").write_text("# demo\n", encoding="utf-8")
    (repo / ".gitignore").write_text(".pi/\n", encoding="utf-8")
    run_git(str(repo), "add", "README.md", ".gitignore")
    run_git(str(repo), "commit", "-m", "init", commit_date="2026-12-05T12:00:00Z")
    return repo


# ---------------------------------------------------------------------------
# Individual Scenario Runners (S01 – S17)
# ---------------------------------------------------------------------------


def _run_s01(ctx: RunContext) -> dict[str, Any]:
    tmp = Path(tempfile.mkdtemp(prefix="pi-vv-s01-"))
    srv: MockMagpieServer | None = None
    try:
        extra_args = [
            "--no-session",
            "--no-extensions",
            "--model",
            "magpie/codex/gpt-6.2-astra",
            "--thinking",
            "max",
        ]
        env_ov: dict[str, str] | None = None
        note = "Live Magpie gateway + real pi-extensions repo"
        if not ctx.magpie_live:
            srv = MockMagpieServer(make_codex_payload())
            adir = make_temp_agent_dir(tmp, srv.url)
            extra_args.extend(["--agent-dir", str(adir)])
            env_ov = {"PI_CODING_AGENT_DIR": str(adir)}
            note = "Mock Magpie fallback (gateway offline) + real pi-extensions repo"

        sc, rc = run_pi_pty(
            str(ctx.repo_root),
            str(ctx.repo_root),
            160,
            22,
            extra_args=extra_args,
            env_overrides=env_ov,
        )
        t0, t1 = find_editor_and_footer_bounds(sc)
        f0, f1 = find_footer_bounds(sc)
        footer_rows = sc.slice_rows(f0, f1)
        ctx.render_png(
            "s01_main_baseline.png",
            title="S01 · Main Repo Baseline (Live Magpie Codex)",
            subtitle=f"pi 1.8.0 · 160×22 · {ctx.font_name} {ctx.font_size:g}pt",
            rows=sc.slice_rows(t0, t1),
        )
        return {
            "footerLines": [sc.row_text(r) for r in range(f0, f1)],
            "exitCode": rc,
            "checks": audit_footer_grids([(160, footer_rows)], ctx.wide_icons, rc),
            "notes": note,
        }
    finally:
        if srv:
            srv.close()
        shutil.rmtree(tmp, ignore_errors=True)


def _run_s02(ctx: RunContext) -> dict[str, Any]:
    tmp = Path(tempfile.mkdtemp(prefix="pi-vv-s02-"))
    srv = MockMagpieServer(make_codex_payload())
    try:
        demo_repo = build_clean_demo_repo(tmp)
        adir = make_temp_agent_dir(tmp, srv.url, fast_picks=[DEFAULT_TEST_MODEL])
        rich_sess = tmp / "rich.jsonl"
        write_rich_session(rich_sess, str(demo_repo), session_name="refactor-auth")
        sub_ext = tmp / "sub_s02.mjs"
        sub_ext.write_text(
            """export default function (pi) {
  pi.on("session_start", () => {
    setTimeout(() => {
      const now = Date.now();
      pi.events.emit("subagent:async-started", { id: "s2-1", agent: "scout", label: "auth", description: "Audit OAuth refresh flow", startedAt: now - 18000 });
      pi.events.emit("subagent:async-started", { id: "s2-2", agent: "reviewer", description: "Verify worktree watchers", startedAt: now - 42000 });
    }, 600);
  });
}
""",
            encoding="utf-8",
        )
        sc, rc = run_pi_pty(
            str(ctx.repo_root),
            str(demo_repo),
            180,
            22,
            extra_args=[
                "--no-extensions",
                "--agent-dir",
                str(adir),
                "-e",
                str(sub_ext),
                "--session",
                str(rich_sess),
            ],
            env_overrides={
                "PI_CODING_AGENT_DIR": str(adir),
                "GIT_CONFIG_GLOBAL": DEV_NULL,
            },
            settle_sec=2.8,
        )
        t0, t1 = find_editor_and_footer_bounds(sc)
        f0, f1 = find_footer_bounds(sc)
        footer_rows = sc.slice_rows(f0, f1)
        ctx.render_png(
            "s02_rich_session_active.png",
            title="S02 · Full-Load Active Session (Stratified 3-Row Default + 2 Subagents)",
            subtitle="pi 1.8.0 · 180×22 · Row 1 Control · Row 2 Dedicated Telemetry · Row 3 Workspace · Rows 4-5 Subagents",
            rows=sc.slice_rows(t0, t1),
        )
        checks = audit_footer_grids([(180, footer_rows)], ctx.wide_icons, rc)
        row0_text = sc.row_text(f0) if f1 > f0 else ""
        checks.append(
            {
                "id": "fast_mode_on",
                "label": "Fast Mode filled lightning on Codex",
                "ok": ("· \U000f0241" in row0_text)
                and ("\U000f06d5" not in row0_text)
                and ("fast" not in row0_text.lower())
                and ("\uf066" not in row0_text),
                "detail": "Row 1 shows filled lightning Fast Mode and omits autoCompact"
                if (
                    "· \U000f0241" in row0_text
                    and "\U000f06d5" not in row0_text
                    and "fast" not in row0_text.lower()
                    and "\uf066" not in row0_text
                )
                else f"row0={row0_text!r}",
            }
        )
        return {
            "footerLines": [sc.row_text(r) for r in range(f0, f1)],
            "exitCode": rc,
            "checks": checks,
            "notes": "Stratified 3-row base (Control + Codex Fast Mode / dedicated Telemetry / Workspace) + high context 86.2% + 2 subagent rows",
        }
    finally:
        srv.close()
        shutil.rmtree(tmp, ignore_errors=True)


def _run_s03(ctx: RunContext) -> dict[str, Any]:
    sc, rc = run_pi_pty(
        str(ctx.repo_root),
        str(ctx.repo_root),
        160,
        22,
        extra_args=[
            "--no-session",
            "--no-extensions",
            "--model",
            "magpie/group/auto-deepseek-flash",
            "--thinking",
            "high",
        ],
    )
    t0, t1 = find_editor_and_footer_bounds(sc)
    f0, f1 = find_footer_bounds(sc)
    footer_rows = sc.slice_rows(f0, f1)
    ctx.render_png(
        "s03_magpie_group_routing.png",
        title="S03 · Live Magpie Routing Group (group/auto-deepseek-flash)",
        subtitle="pi 1.8.0 · 160×22 · Dynamic Route Attribution + Group Peers + narrow high bulb",
        rows=sc.slice_rows(t0, t1),
    )
    checks = audit_footer_grids([(160, footer_rows)], ctx.wide_icons, rc)
    row0_text = sc.row_text(f0) if f1 > f0 else ""
    checks.append(
        {
            "id": "fast_mode_hidden",
            "label": "Fast Mode hidden on unsupported",
            "ok": ("\U000f0241" not in row0_text) and ("\U000f06d5" not in row0_text),
            "detail": "group/auto-deepseek-flash omits Fast Mode"
            if ("\U000f0241" not in row0_text and "\U000f06d5" not in row0_text)
            else f"unexpected fast icon in {row0_text!r}",
        }
    )
    return {
        "footerLines": [sc.row_text(r) for r in range(f0, f1)],
        "exitCode": rc,
        "checks": checks,
        "notes": "Live Magpie providers.json + route attribution + groupPeers + narrow thinking:high icon (Fast Mode omitted)",
    }


def _run_s04(ctx: RunContext) -> dict[str, Any]:
    tmp = Path(tempfile.mkdtemp(prefix="pi-vv-s04-"))
    srv = MockMagpieServer(make_codex_payload())
    try:
        main_repo, wt_auth, _ = build_git_worktree_sandbox(tmp)
        adir = make_temp_agent_dir(tmp, srv.url)
        common = ["--no-session", "--no-extensions", "--agent-dir", str(adir)]
        env = {"PI_CODING_AGENT_DIR": str(adir), "GIT_CONFIG_GLOBAL": DEV_NULL}

        s_main, rc1 = run_pi_pty(
            str(ctx.repo_root),
            str(main_repo),
            160,
            16,
            extra_args=common,
            env_overrides=env,
        )
        s_wt, rc2 = run_pi_pty(
            str(ctx.repo_root),
            str(wt_auth),
            160,
            16,
            extra_args=common,
            env_overrides=env,
        )
        mf0, mf1 = find_footer_bounds(s_main)
        wf0, wf1 = find_footer_bounds(s_wt)
        m_rows = s_main.slice_rows(mf0, mf1)
        w_rows = s_wt.slice_rows(wf0, wf1)
        ctx.render_png(
            "s04_git_worktree_comparison.png",
            title="S04 · Git Worktree States (Main Repo vs Locked Local-Tracking Worktree)",
            subtitle="pi 1.8.0 · 160 cols · Real git worktree + remote=. ahead/behind + lock",
            sections=[
                {
                    "label": "1) Main Checkout (alpha-repo · 2 active linked worktrees attached)",
                    "rows": m_rows,
                },
                {
                    "label": "2) Linked Worktree (wt-auth · feat/auth-flow tracking main · locked · +1 ~1 ?1 ↑1 ↓2)",
                    "rows": w_rows,
                },
            ],
        )
        rc = max(rc1, rc2)
        return {
            "footerLines": [s_main.row_text(r) for r in range(mf0, mf1)]
            + [s_wt.row_text(r) for r in range(wf0, wf1)],
            "exitCode": rc,
            "checks": audit_footer_grids(
                [(160, m_rows), (160, w_rows)], ctx.wide_icons, rc
            ),
            "notes": "Main checkout shows linked worktree count; locked worktree shows repo name, count, lock, and local tracking ahead/behind",
        }
    finally:
        srv.close()
        shutil.rmtree(tmp, ignore_errors=True)


def _run_s05(ctx: RunContext) -> dict[str, Any]:
    tmp = Path(tempfile.mkdtemp(prefix="pi-vv-s05-"))
    srv = MockMagpieServer(make_codex_payload())
    try:
        _, _, wt_conflict = build_git_worktree_sandbox(tmp)
        adir = make_temp_agent_dir(tmp, srv.url)
        common = ["--no-session", "--no-extensions", "--agent-dir", str(adir)]
        env = {"PI_CODING_AGENT_DIR": str(adir), "GIT_CONFIG_GLOBAL": DEV_NULL}

        s_conf, rc1 = run_pi_pty(
            str(ctx.repo_root),
            str(wt_conflict),
            160,
            16,
            extra_args=common,
            env_overrides=env,
        )
        run_git(str(wt_conflict), "merge", "--abort")
        run_git(str(wt_conflict), "checkout", "--detach", "HEAD")
        s_det, rc2 = run_pi_pty(
            str(ctx.repo_root),
            str(wt_conflict),
            160,
            16,
            extra_args=common,
            env_overrides=env,
        )

        cf0, cf1 = find_footer_bounds(s_conf)
        df0, df1 = find_footer_bounds(s_det)
        c_rows = s_conf.slice_rows(cf0, cf1)
        d_rows = s_det.slice_rows(df0, df1)
        ctx.render_png(
            "s05_git_conflict_detached.png",
            title="S05 · Git Worktree Edge States (Merge Conflict & Detached HEAD)",
            subtitle="pi 1.8.0 · 160 cols · Real MERGE_HEAD conflict + detached commit icon",
            sections=[
                {
                    "label": "1) Active Merge Conflict in Linked Worktree (MERGE + conflict count)",
                    "rows": c_rows,
                },
                {
                    "label": "2) Detached HEAD in Linked Worktree (detached commit icon + short SHA)",
                    "rows": d_rows,
                },
            ],
        )
        rc = max(rc1, rc2)
        return {
            "footerLines": [s_conf.row_text(r) for r in range(cf0, cf1)]
            + [s_det.row_text(r) for r in range(df0, df1)],
            "exitCode": rc,
            "checks": audit_footer_grids(
                [(160, c_rows), (160, d_rows)], ctx.wide_icons, rc
            ),
            "notes": "Red error styling for MERGE conflict + amber detached HEAD commit icon with calibrated spacing",
        }
    finally:
        srv.close()
        shutil.rmtree(tmp, ignore_errors=True)


def _run_s06(ctx: RunContext) -> dict[str, Any]:
    tmp = Path(tempfile.mkdtemp(prefix="pi-vv-s06-"))
    srv = MockMagpieServer(make_codex_payload())
    try:
        demo_repo = build_clean_demo_repo(tmp)
        adir = make_temp_agent_dir(tmp, srv.url)
        env = {"PI_CODING_AGENT_DIR": str(adir), "GIT_CONFIG_GLOBAL": DEV_NULL}
        levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
        sections: list[dict[str, Any]] = []
        batches: list[tuple[int, list[list[dict[str, Any]]]]] = []
        lines: list[str] = []
        max_rc = 0
        for lvl in levels:
            sc, rc = run_pi_pty(
                str(ctx.repo_root),
                str(demo_repo),
                140,
                16,
                extra_args=[
                    "--no-session",
                    "--no-extensions",
                    "--agent-dir",
                    str(adir),
                    "--thinking",
                    lvl,
                ],
                env_overrides=env,
                settle_sec=2.1,
            )
            max_rc = max(max_rc, rc)
            f0, f1 = find_footer_bounds(sc)
            row_slice = sc.slice_rows(f0, min(f0 + 1, f1))
            sections.append({"label": f"--thinking {lvl}", "rows": row_slice})
            batches.append((140, row_slice))
            lines.append(sc.row_text(f0))
        ctx.render_png(
            "s06_thinking_levels_7.png",
            title="S06 · All 7 Thinking Effort Levels (Icons, Colors & Calibrated Spacing)",
            subtitle="pi 1.8.0 · 140 cols · off → minimal → low → medium → high (narrow) → xhigh → max",
            sections=sections,
        )
        return {
            "footerLines": lines,
            "exitCode": max_rc,
            "checks": audit_footer_grids(batches, ctx.wide_icons, max_rc),
            "notes": "Verifies all 7 icons & colors including narrow high bulb (1 space) vs wide glyphs (2 spaces)",
        }
    finally:
        srv.close()
        shutil.rmtree(tmp, ignore_errors=True)


def _run_s07(ctx: RunContext) -> dict[str, Any]:
    tmp = Path(tempfile.mkdtemp(prefix="pi-vv-s07-"))
    try:
        demo_repo = build_clean_demo_repo(tmp)
        hour_ms = 3_600_000
        day_ms = 24 * hour_ms
        cases = [
            (
                "> 7 days (10d) · Blue (`mdLink`) · Healthy 72% remaining",
                10 * day_ms + 2 * hour_ms + 1_800_000,
                28,
                4 * day_ms + 1_800_000,
                None,
            ),
            (
                "> 48h & <= 7d (5d) · Amber · Constrained 18% remaining (reset in 12h amber)",
                5 * day_ms + 2 * hour_ms + 1_800_000,
                82,
                12 * hour_ms + 1_800_000,
                None,
            ),
            (
                "> 0 & <= 48h (18h) · Red (`error`) · Critical 6% remaining (reset in 1h green relief)",
                18 * hour_ms + 1_800_000,
                94,
                1 * hour_ms + 630_000,
                None,
            ),
            (
                "Quota `used%` mode (`/statusline quota used`) · 94% used + 18h red banked reset",
                18 * hour_ms + 1_800_000,
                94,
                4 * day_ms + 1_800_000,
                {"quota": {"display": "used"}},
            ),
        ]
        sections: list[dict[str, Any]] = []
        batches: list[tuple[int, list[list[dict[str, Any]]]]] = []
        lines: list[str] = []
        max_rc = 0
        for label, exp_d, used_p, rst_d, extra_cfg in cases:
            srv = MockMagpieServer(
                make_codex_payload(
                    used_pct=used_p, reset_delta_ms=rst_d, exp_delta_ms=exp_d
                )
            )
            try:
                adir = make_temp_agent_dir(tmp, srv.url, extra_cfg)
                sc, rc = run_pi_pty(
                    str(ctx.repo_root),
                    str(demo_repo),
                    160,
                    16,
                    extra_args=[
                        "--no-session",
                        "--no-extensions",
                        "--agent-dir",
                        str(adir),
                    ],
                    env_overrides={
                        "PI_CODING_AGENT_DIR": str(adir),
                        "GIT_CONFIG_GLOBAL": DEV_NULL,
                    },
                    settle_sec=2.3,
                )
                max_rc = max(max_rc, rc)
                f0, f1 = find_footer_bounds(sc)
                row_slice = sc.slice_rows(f0, min(f0 + 1, f1))
                sections.append({"label": label, "rows": row_slice})
                batches.append((160, row_slice))
                lines.append(sc.row_text(f0))
            finally:
                srv.close()
        ctx.render_png(
            "s07_semantic_colors_quota.png",
            title="S07 · Banked Reset 3-Tier Semantic Colors & Quota Display Modes",
            subtitle="pi 1.8.0 · 160 cols · Deterministic HTTP /v1/magpie/quotas",
            sections=sections,
        )
        return {
            "footerLines": lines,
            "exitCode": max_rc,
            "checks": audit_footer_grids(batches, ctx.wide_icons, max_rc),
            "notes": "Verifies >7d blue, 48h..7d amber, <=48h red banked reset + quota reset urgency tones + used% mode",
        }
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def _run_s08(ctx: RunContext) -> dict[str, Any]:
    tmp = Path(tempfile.mkdtemp(prefix="pi-vv-s08-"))
    srv = MockMagpieServer(make_codex_payload())
    try:
        _, wt_auth, _ = build_git_worktree_sandbox(tmp)
        adir = make_temp_agent_dir(tmp, srv.url)
        rich_sess = tmp / "rich_wt.jsonl"
        write_rich_session(rich_sess, str(wt_auth), session_name="wt-auth")
        common = [
            "--no-extensions",
            "--agent-dir",
            str(adir),
            "--session",
            str(rich_sess),
        ]
        env = {"PI_CODING_AGENT_DIR": str(adir), "GIT_CONFIG_GLOBAL": DEV_NULL}

        s_auto, rc1 = run_pi_pty(
            str(ctx.repo_root),
            str(wt_auth),
            140,
            18,
            extra_args=common,
            env_overrides=env,
            settle_sec=2.6,
        )
        s_bal, rc2 = run_pi_pty(
            str(ctx.repo_root),
            str(wt_auth),
            140,
            18,
            extra_args=common,
            env_overrides=env,
            commands=[(1.0, "/statusline mode balanced\r")],
            settle_sec=2.4,
        )
        s_cmp, rc3 = run_pi_pty(
            str(ctx.repo_root),
            str(wt_auth),
            140,
            18,
            extra_args=common,
            env_overrides=env,
            commands=[(1.0, "/statusline mode compact\r")],
            settle_sec=2.4,
        )

        af0, af1 = find_footer_bounds(s_auto)
        bf0, bf1 = find_footer_bounds(s_bal)
        cf0, cf1 = find_footer_bounds(s_cmp)
        c_rows, b_rows, a_rows = (
            s_cmp.slice_rows(cf0, cf1),
            s_bal.slice_rows(bf0, bf1),
            s_auto.slice_rows(af0, af1),
        )
        ctx.render_png(
            "s08_layout_modes.png",
            title="S08 · Interactive Layout Modes (compact / balanced / auto 3-row)",
            subtitle="pi 1.8.0 · 140 cols · Live `/statusline mode` switching",
            sections=[
                {
                    "label": "1) compact (1 line via `/statusline mode compact`)",
                    "rows": c_rows,
                },
                {
                    "label": "2) balanced (2 lines via `/statusline mode balanced`)",
                    "rows": b_rows,
                },
                {
                    "label": "3) auto (3 stratified lines · default with dedicated Telemetry row)",
                    "rows": a_rows,
                },
            ],
        )
        rc = max(rc1, rc2, rc3)
        return {
            "footerLines": [s_cmp.row_text(r) for r in range(cf0, cf1)]
            + [s_bal.row_text(r) for r in range(bf0, bf1)]
            + [s_auto.row_text(r) for r in range(af0, af1)],
            "exitCode": rc,
            "checks": audit_footer_grids(
                [(140, c_rows), (140, b_rows), (140, a_rows)], ctx.wide_icons, rc
            ),
            "notes": "Live PTY stdin `/statusline mode compact` (1 line), `balanced` (2 lines), and `auto` default (3 stratified lines)",
        }
    finally:
        srv.close()
        shutil.rmtree(tmp, ignore_errors=True)


def _run_s09(ctx: RunContext) -> dict[str, Any]:
    tmp = Path(tempfile.mkdtemp(prefix="pi-vv-s09-"))
    srv = MockMagpieServer(make_codex_payload())
    try:
        _, wt_auth, _ = build_git_worktree_sandbox(tmp)
        adir = make_temp_agent_dir(tmp, srv.url)
        rich_sess = tmp / "rich_wt.jsonl"
        write_rich_session(rich_sess, str(wt_auth), session_name="wt-auth")
        common = [
            "--no-extensions",
            "--agent-dir",
            str(adir),
            "--session",
            str(rich_sess),
        ]
        env = {"PI_CODING_AGENT_DIR": str(adir), "GIT_CONFIG_GLOBAL": DEV_NULL}

        widths = [160, 120, 88, 64, 52]
        sections: list[dict[str, Any]] = []
        batches: list[tuple[int, list[list[dict[str, Any]]]]] = []
        lines: list[str] = []
        max_rc = 0
        for w in widths:
            sc, rc = run_pi_pty(
                str(ctx.repo_root),
                str(wt_auth),
                w,
                20,
                extra_args=common,
                env_overrides=env,
                settle_sec=2.3,
            )
            max_rc = max(max_rc, rc)
            f0, f1 = find_footer_bounds(sc)
            rows_slice = sc.slice_rows(f0, f1)
            batches.append((w, rows_slice))
            padded_rows: list[list[dict[str, Any]]] = []
            for r_cells in rows_slice:
                row_copy = list(r_cells)
                if w < 160:
                    row_copy.append({"ch": "▏", "fg": [72, 66, 64]})
                    row_copy.extend({"ch": " "} for _ in range(160 - w - 1))
                padded_rows.append(row_copy)
            sections.append(
                {
                    "label": f"Width = {w} cols (live PTY TIOCSWINSZ = 20×{w})",
                    "rows": padded_rows,
                }
            )
            for r in range(f0, f1):
                lines.append(f"[{w}] {sc.row_text(r)}")
        ctx.render_png(
            "s09_responsive_widths.png",
            title="S09 · Responsive Width Degradation Matrix (160 → 120 → 88 → 64 → 52 cols)",
            subtitle="pi 1.8.0 · Rich session + locked worktree · Right boundary marked by `▏`",
            sections=sections,
        )
        return {
            "footerLines": lines,
            "exitCode": max_rc,
            "checks": audit_footer_grids(batches, ctx.wide_icons, max_rc),
            "notes": "Zero line overflow or wrap across all 5 widths; graceful full → compact → minimal → drop",
        }
    finally:
        srv.close()
        shutil.rmtree(tmp, ignore_errors=True)


def _run_s10(ctx: RunContext) -> dict[str, Any]:
    tmp = Path(tempfile.mkdtemp(prefix="pi-vv-s10-"))
    srv = MockMagpieServer(make_codex_payload())
    try:
        demo_repo = build_clean_demo_repo(tmp)
        adir = make_temp_agent_dir(tmp, srv.url)
        env = {"PI_CODING_AGENT_DIR": str(adir), "GIT_CONFIG_GLOBAL": DEV_NULL}

        # Write 5 concurrent subagent status dirs
        now_ms = int(time.time() * 1000)
        d1, d2, d3, d4, d5 = [tmp / f"run-{i}" for i in range(1, 6)]
        for d in (d1, d2, d3, d4, d5):
            d.mkdir()
        (d1 / STATUS_JSON_NAME).write_text(
            json.dumps(
                {
                    "runId": "r1",
                    "mode": "chain",
                    "chainStepCount": 3,
                    "state": "running",
                    "startedAt": now_ms - 134_000,
                    "steps": [
                        {
                            "childId": "r1-c",
                            "agent": "tester",
                            "description": "Run integration test suite",
                            "status": "running",
                            "currentTool": "bash",
                            "currentToolArgs": "npm test",
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )
        (d2 / STATUS_JSON_NAME).write_text(
            json.dumps(
                {
                    "runId": "r2",
                    "mode": "single",
                    "state": "running",
                    "startedAt": now_ms - 18_000,
                    "steps": [
                        {
                            "childId": "r2-c",
                            "agent": "scout",
                            "label": "review-auth",
                            "model": "anthropic/claude-sonnet-4-5",
                            "description": "Audit OAuth token refresh and session boundaries",
                            "status": "running",
                            "currentTool": "read",
                            "currentToolArgs": "/repo/src/auth/token.ts",
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )
        (d3 / STATUS_JSON_NAME).write_text(
            json.dumps(
                {
                    "runId": "r3",
                    "mode": "single",
                    "state": "running",
                    "startedAt": now_ms - 42_000,
                    "steps": [
                        {
                            "childId": "r3-c",
                            "agent": "reviewer",
                            "phase": "audit",
                            "model": DEFAULT_TEST_MODEL,
                            "description": "Check worktree concurrency and watcher races",
                            "status": "running",
                            "progressText": "Found 2 lock ordering issues",
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )
        (d4 / STATUS_JSON_NAME).write_text(
            json.dumps(
                {
                    "runId": "r4",
                    "mode": "single",
                    "state": "running",
                    "startedAt": now_ms - 12_000,
                    "steps": [
                        {
                            "childId": "r4-c",
                            "agent": "docs",
                            "description": "Update README",
                            "status": "pending",
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )
        (d5 / STATUS_JSON_NAME).write_text(
            json.dumps(
                {
                    "runId": "r5",
                    "mode": "single",
                    "state": "running",
                    "startedAt": now_ms - 9_000,
                    "steps": [
                        {
                            "childId": "r5-c",
                            "agent": "linter",
                            "description": "Verify formatting",
                            "status": "running",
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )

        em_active = tmp / "em_active.mjs"
        em_active.write_text(
            f"""export default function (pi) {{
  pi.on("session_start", () => {{
    setTimeout(() => {{
      pi.events.emit("subagent:async-started", {{ id: "r1", asyncDir: {json.dumps(str(d1))}, agent: "tester" }});
      pi.events.emit("subagent:async-started", {{ id: "r2", asyncDir: {json.dumps(str(d2))}, agent: "scout" }});
      pi.events.emit("subagent:async-started", {{ id: "r3", asyncDir: {json.dumps(str(d3))}, agent: "reviewer" }});
      pi.events.emit("subagent:async-started", {{ id: "r4", asyncDir: {json.dumps(str(d4))}, agent: "docs" }});
      pi.events.emit("subagent:async-started", {{ id: "r5", asyncDir: {json.dumps(str(d5))}, agent: "linter" }});
      pi.events.emit("subagent:control-event", {{ source: "async", event: {{ type: "needs_attention", runId: "r1", childId: "r1-c", reason: "bash waiting 2m" }} }});
    }}, 650);
  }});
}}
""",
            encoding="utf-8",
        )
        em_done = tmp / "em_done.mjs"
        em_done.write_text(
            f"""export default function (pi) {{
  pi.on("session_start", () => {{
    setTimeout(() => {{
      pi.events.emit("subagent:async-started", {{ id: "r2", asyncDir: {json.dumps(str(d2))}, agent: "scout" }});
      pi.events.emit("subagent:async-started", {{ id: "r3", asyncDir: {json.dumps(str(d3))}, agent: "reviewer" }});
      setTimeout(() => {{
        pi.events.emit("subagent:async-complete", {{ id: "r2", success: true }});
        pi.events.emit("subagent:async-complete", {{ id: "r3", success: false, error: "exit 1" }});
      }}, 300);
    }}, 650);
  }});
}}
""",
            encoding="utf-8",
        )

        s_busy, rc1 = run_pi_pty(
            str(ctx.repo_root),
            str(demo_repo),
            156,
            20,
            extra_args=[
                "--no-session",
                "--no-extensions",
                "--agent-dir",
                str(adir),
                "-e",
                str(em_active),
            ],
            env_overrides=env,
            settle_sec=2.6,
        )
        s_done, rc2 = run_pi_pty(
            str(ctx.repo_root),
            str(demo_repo),
            156,
            20,
            extra_args=[
                "--no-session",
                "--no-extensions",
                "--agent-dir",
                str(adir),
                "-e",
                str(em_done),
            ],
            env_overrides=env,
            settle_sec=2.6,
        )
        s_narrow, rc3 = run_pi_pty(
            str(ctx.repo_root),
            str(demo_repo),
            88,
            20,
            extra_args=[
                "--no-session",
                "--no-extensions",
                "--agent-dir",
                str(adir),
                "-e",
                str(em_active),
            ],
            env_overrides=env,
            settle_sec=2.6,
        )

        bf0, bf1 = find_footer_bounds(s_busy)
        df0, df1 = find_footer_bounds(s_done)
        nf0, nf1 = find_footer_bounds(s_narrow)
        b_rows, d_rows, n_rows = (
            s_busy.slice_rows(bf0, bf1),
            s_done.slice_rows(df0, df1),
            s_narrow.slice_rows(nf0, nf1),
        )

        padded_narrow: list[list[dict[str, Any]]] = []
        for r_cells in n_rows:
            row_copy = list(r_cells)
            row_copy.append({"ch": "▏", "fg": [72, 66, 64]})
            row_copy.extend({"ch": " "} for _ in range(156 - 88 - 1))
            padded_narrow.append(row_copy)

        ctx.render_png(
            "s10_subagent_task_rows.png",
            title="S10 · Dynamic Subagent Rows (Heterogeneous Model + Status Rollup + Retention)",
            subtitle="pi 1.8.0 · 156 & 88 cols · Exception-only model override, +2/5 state rollup, 30s done/fail",
            sections=[
                {
                    "label": "1) 5 concurrent tasks -> top 3 (`scout` overrides model; `reviewer` inherits) + `+2/5 (1 run, 1 queue)`",
                    "rows": b_rows,
                },
                {
                    "label": "2) 30s post-completion retention (green check + red failure note)",
                    "rows": d_rows,
                },
                {
                    "label": "3) Narrow split pane (88 cols · compact `+2/5` rollup, task truncated with `...`)",
                    "rows": padded_narrow,
                },
            ],
        )
        rc = max(rc1, rc2, rc3)
        return {
            "footerLines": [s_busy.row_text(r) for r in range(bf0, bf1)]
            + [s_done.row_text(r) for r in range(df0, df1)]
            + [f"[88] {s_narrow.row_text(r)}" for r in range(nf0, nf1)],
            "exitCode": rc,
            "checks": audit_footer_grids(
                [(156, b_rows), (156, d_rows), (88, n_rows)], ctx.wide_icons, rc
            ),
            "notes": "5 concurrent tasks capped at 3 + +2 overflow, urgency sorting, 30s done/failed badges, 88-col truncation",
        }
    finally:
        srv.close()
        shutil.rmtree(tmp, ignore_errors=True)


def _run_s11(ctx: RunContext) -> dict[str, Any]:
    tmp = Path(tempfile.mkdtemp(prefix="pi-vv-s11-"))
    srv = MockMagpieServer(make_codex_payload())
    try:
        demo_repo = build_clean_demo_repo(tmp)
        adir = make_temp_agent_dir(tmp, srv.url)
        env = {"PI_CODING_AGENT_DIR": str(adir), "GIT_CONFIG_GLOBAL": DEV_NULL}
        sched_dir = demo_repo / ".pi" / "subagents" / "schedules"
        now_ms = int(time.time() * 1000)

        def write_sched(sid: str, data: dict[str, Any]) -> None:
            d = sched_dir / sid
            d.mkdir(parents=True, exist_ok=True)
            (d / "schedule.json").write_text(json.dumps(data), encoding="utf-8")

        def clear_scheds() -> None:
            if sched_dir.exists():
                shutil.rmtree(sched_dir)

        def write_emitter(path: Path, async_runs: list[dict[str, Any]]) -> None:
            path.write_text(
                f"""export default function (pi) {{
  pi.on("session_start", () => {{
    const runs = {json.dumps(async_runs)};
    setTimeout(() => {{
      for (const r of runs) pi.events.emit("subagent:async-started", r);
    }}, 650);
  }});
}}
""",
                encoding="utf-8",
            )

        sections: list[dict[str, Any]] = []
        batches: list[tuple[int, list[list[dict[str, Any]]]]] = []
        lines: list[str] = []
        max_rc = 0

        # 1) Single active schedule (idle)
        clear_scheds()
        write_sched(
            "nightly-qa",
            {
                "id": "nightly-qa",
                "name": "nightly",
                "paused": False,
                "trigger": {
                    "kind": "interval",
                    "every": "6h",
                    "nextRunAt": time.strftime(
                        ISO_UTC_FMT,
                        time.gmtime((now_ms + 14 * 60_000 + 30_000) / 1000),
                    ),
                },
            },
        )
        sc1, rc1 = run_pi_pty(
            str(ctx.repo_root),
            str(demo_repo),
            156,
            18,
            extra_args=["--no-session", "--no-extensions", "--agent-dir", str(adir)],
            env_overrides=env,
            settle_sec=2.3,
        )
        max_rc = max(max_rc, rc1)
        f0, f1 = find_footer_bounds(sc1)
        r1 = sc1.slice_rows(f0, f1)
        sections.append(
            {
                "label": "1) Single active schedule (idle · dedicated Row 4+ subagent schedule row · teal `in 14m`)",
                "rows": r1,
            }
        )
        batches.append((156, r1))
        lines.extend(sc1.row_text(r) for r in range(f0, f1))

        # 2) Imminent multi-schedule (<=5m amber) + scheduleOrigin + hung tool + deadline + wrap-up + toolBudget
        clear_scheds()
        write_sched(
            "nightly-qa",
            {
                "id": "nightly-qa",
                "name": "nightly",
                "paused": False,
                "trigger": {
                    "kind": "interval",
                    "every": "6h",
                    "nextRunAt": time.strftime(
                        ISO_UTC_FMT,
                        time.gmtime((now_ms + 3 * 60_000 + 30_000) / 1000),
                    ),
                },
            },
        )
        write_sched(
            "dep-audit",
            {
                "id": "dep-audit",
                "name": "deps",
                "paused": False,
                "trigger": {
                    "kind": "interval",
                    "every": "1d",
                    "nextRunAt": time.strftime(
                        ISO_UTC_FMT, time.gmtime((now_ms + 90 * 60_000) / 1000)
                    ),
                },
            },
        )
        d1, d2, d3 = tmp / "s11-r1", tmp / "s11-r2", tmp / "s11-r3"
        for d in (d1, d2, d3):
            d.mkdir()
        now2 = int(time.time() * 1000)
        (d1 / STATUS_JSON_NAME).write_text(
            json.dumps(
                {
                    "runId": "r-sched-1",
                    "mode": "single",
                    "state": "running",
                    "startedAt": now2 - 180_000,
                    "deadlineAt": now2 + 92_000,
                    "scheduleOrigin": {"id": "nightly-qa", "name": "nightly"},
                    "steps": [
                        {
                            "childId": "r-sched-1",
                            "agent": "tester",
                            "label": "e2e",
                            "description": "Run nightly integration suite",
                            "status": "running",
                            "activityState": "active_long_running",
                            "currentTool": "bash",
                            "currentToolArgs": "npm run test:e2e",
                            "currentToolStartedAt": now2 - 134_000,
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )
        (d2 / STATUS_JSON_NAME).write_text(
            json.dumps(
                {
                    "runId": "r-wrap-2",
                    "mode": "single",
                    "state": "running",
                    "startedAt": now2 - 65_000,
                    "wrapUpRequested": True,
                    "steps": [
                        {
                            "childId": "r-wrap-2",
                            "agent": "reviewer",
                            "description": "Audit OAuth token refresh boundaries",
                            "status": "running",
                            "currentTool": "read",
                            "currentToolArgs": "/repo/src/auth/token.ts",
                            "currentToolStartedAt": now2 - 6_000,
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )
        (d3 / STATUS_JSON_NAME).write_text(
            json.dumps(
                {
                    "runId": "r-budget-3",
                    "mode": "single",
                    "state": "running",
                    "startedAt": now2 - 40_000,
                    "steps": [
                        {
                            "childId": "r-budget-3",
                            "agent": "worker",
                            "description": "Migrate statusline schema",
                            "status": "running",
                            "progressText": "Updating layout renderers",
                            "toolBudget": {
                                "toolCount": 18,
                                "hard": 20,
                                "outcome": "soft-reached",
                            },
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )
        em2 = tmp / "em_s11_2.mjs"
        write_emitter(
            em2,
            [
                {"id": "r-sched-1", "asyncDir": str(d1), "agent": "tester"},
                {"id": "r-wrap-2", "asyncDir": str(d2), "agent": "reviewer"},
                {"id": "r-budget-3", "asyncDir": str(d3), "agent": "worker"},
            ],
        )
        sc2, rc2 = run_pi_pty(
            str(ctx.repo_root),
            str(demo_repo),
            156,
            20,
            extra_args=[
                "--no-session",
                "--no-extensions",
                "--agent-dir",
                str(adir),
                "-e",
                str(em2),
            ],
            env_overrides=env,
            settle_sec=2.6,
        )
        max_rc = max(max_rc, rc2)
        f0, f1 = find_footer_bounds(sc2)
        r2 = sc2.slice_rows(f0, f1)
        sections.append(
            {
                "label": "2) 3 active tasks + imminent schedule row (3m amber) + scheduleOrigin, hung tool, deadline (<=2m), wrap-up & tools 18/20",
                "rows": r2,
            }
        )
        batches.append((156, r2))
        lines.extend(sc2.row_text(r) for r in range(f0, f1))

        # 3) Critical red alerts (<=30s deadline + hard cost limit)
        d4, d5 = tmp / "s11-r4", tmp / "s11-r5"
        d4.mkdir()
        d5.mkdir()
        now3 = int(time.time() * 1000)
        (d4 / STATUS_JSON_NAME).write_text(
            json.dumps(
                {
                    "runId": "r-crit-1",
                    "mode": "single",
                    "state": "running",
                    "startedAt": now3 - 320_000,
                    "deadlineAt": now3 + 22_000,
                    "steps": [
                        {
                            "childId": "r-crit-1",
                            "agent": "tester",
                            "description": "Stress-test database failover",
                            "status": "running",
                            "activityState": "active_long_running",
                            "currentTool": "bash",
                            "currentToolArgs": "pytest tests/failover",
                            "currentToolStartedAt": now3 - 185_000,
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )
        (d5 / STATUS_JSON_NAME).write_text(
            json.dumps(
                {
                    "runId": "r-crit-2",
                    "mode": "single",
                    "state": "running",
                    "startedAt": now3 - 95_000,
                    "usageBudget": {"exhausted": True, "reason": "costUsd"},
                    "steps": [
                        {
                            "childId": "r-crit-2",
                            "agent": "researcher",
                            "description": "Deep-dive multi-repo trace",
                            "status": "running",
                            "progressText": "Wrapping up final summary",
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )
        em3 = tmp / "em_s11_3.mjs"
        write_emitter(
            em3,
            [
                {"id": "r-crit-1", "asyncDir": str(d4), "agent": "tester"},
                {"id": "r-crit-2", "asyncDir": str(d5), "agent": "researcher"},
            ],
        )
        sc3, rc3 = run_pi_pty(
            str(ctx.repo_root),
            str(demo_repo),
            156,
            20,
            extra_args=[
                "--no-session",
                "--no-extensions",
                "--agent-dir",
                str(adir),
                "-e",
                str(em3),
            ],
            env_overrides=env,
            settle_sec=2.6,
        )
        max_rc = max(max_rc, rc3)
        f0, f1 = find_footer_bounds(sc3)
        r3 = sc3.slice_rows(f0, f1)
        sections.append(
            {
                "label": "3) Critical red alerts: deadline <=30s + hung tool + hard `cost limit`",
                "rows": r3,
            }
        )
        batches.append((156, r3))
        lines.extend(sc3.row_text(r) for r in range(f0, f1))

        # 4) All schedules paused
        clear_scheds()
        write_sched(
            "nightly-qa",
            {
                "id": "nightly-qa",
                "name": "nightly",
                "paused": True,
                "trigger": {"kind": "interval"},
            },
        )
        write_sched(
            "dep-audit",
            {
                "id": "dep-audit",
                "name": "deps",
                "paused": True,
                "trigger": {"kind": "interval"},
            },
        )
        sc4, rc4 = run_pi_pty(
            str(ctx.repo_root),
            str(demo_repo),
            156,
            18,
            extra_args=["--no-session", "--no-extensions", "--agent-dir", str(adir)],
            env_overrides=env,
            settle_sec=2.3,
        )
        max_rc = max(max_rc, rc4)
        f0, f1 = find_footer_bounds(sc4)
        r4 = sc4.slice_rows(f0, f1)
        sections.append(
            {
                "label": "4) All schedules paused (calm dim `2 schedules paused` on Row 4+ subagent zone)",
                "rows": r4,
            }
        )
        batches.append((156, r4))
        lines.extend(sc4.row_text(r) for r in range(f0, f1))

        ctx.render_png(
            "s11_subagent_schedules_alerts.png",
            title="S11 · Scheduled Runs (Row 4+), Schedule Origin, Tool-Hang & Pressure Alerts",
            subtitle="pi 1.8.0 · 156 cols · Real .pi/subagents/schedules & <asyncDir>/status.json fs.watch",
            sections=sections,
        )
        return {
            "footerLines": lines,
            "exitCode": max_rc,
            "checks": audit_footer_grids(batches, ctx.wide_icons, max_rc),
            "notes": "Dedicated Row 4+ schedule row (teal/amber/dim), scheduleOrigin, hung tool amber duration, deadline/wrap-up/budget alerts",
        }
    finally:
        srv.close()
        shutil.rmtree(tmp, ignore_errors=True)


def _run_s12(ctx: RunContext) -> dict[str, Any]:
    """Live Pi 1.8.0 fullscreen E2E: real streaming TTFT on Row 2 + SGR mouse hover/click/OSC 52."""
    tmp = Path(tempfile.mkdtemp(prefix="pi-vv-s12-"))
    srv = MockMagpieServer(make_codex_payload(), chat_ttft_sec=0.35)
    try:
        demo_repo = build_clean_demo_repo(tmp)
        adir = make_temp_agent_dir(tmp, srv.url)
        # Override models.json inside isolated temp agent dir to route streaming completions to MockMagpieServer
        models_file = adir / "models.json"
        if models_file.is_symlink() or models_file.exists():
            models_file.unlink()
        models_file.write_text(
            json.dumps(
                {
                    "providers": {
                        "magpie": {
                            "api": "openai-completions",
                            "apiKey": "mock-key",
                            "baseUrl": f"{srv.url}/v1",
                            "models": [
                                {
                                    "id": DEFAULT_TEST_MODEL,
                                    "name": "GPT-6.2 Astra (Mock Stream)",
                                    "reasoning": True,
                                    "contextWindow": 500000,
                                    "maxTokens": 32768,
                                    "input": ["text"],
                                    "cost": {
                                        "input": 2.0,
                                        "output": 8.0,
                                        "cacheRead": 0.2,
                                        "cacheWrite": 0,
                                    },
                                }
                            ],
                        }
                    }
                },
                indent=2,
            ),
            encoding="utf-8",
        )
        env = {"PI_CODING_AGENT_DIR": str(adir), "GIT_CONFIG_GLOBAL": DEV_NULL}

        captured: dict[str, Any] = {
            "r1": [],
            "r2": [],
            "r3": [],
            "lines": [],
            "ttft_ok": False,
            "hover_underline_ok": False,
            "click_effects_ok": False,
            "osc52_ok": False,
        }

        def find_token_cell(
            screen: Any, f0: int, f1: int, needle: str
        ) -> tuple[int, int] | None:
            for r in range(f0, f1):
                txt = screen.row_text(r)
                idx = txt.find(needle)
                if idx >= 0:
                    return (idx + 1, r + 1)  # 1-based SGR mouse coordinates
            return None

        def sgr_move(col1: int, row1: int) -> str:
            return f"\x1b[<35;{col1};{row1}M"

        def sgr_left_click(col1: int, row1: int) -> str:
            return f"\x1b[<0;{col1};{row1}M\x1b[<0;{col1};{row1}m"

        def driver(screen: Any, send_and_drain: Any) -> None:
            # 1) Send a live prompt so Pi executes a real streaming turn (turn_start -> 350ms TTFT -> deltas -> end)
            send_and_drain("ping\r", 2.2)
            f0, f1 = find_footer_bounds(screen)
            captured["r1"] = screen.slice_rows(f0, f1)
            row_texts_1 = [screen.row_text(r) for r in range(f0, f1)]
            captured["lines"].extend([f"[stream] {t}" for t in row_texts_1])
            captured["ttft_ok"] = any("ttft" in t for t in row_texts_1)

            # 2) Hover over active thinking badge (`max` or `high`) via SGR motion event -> verify subtle underline (SGR 4)
            before_think_label = None
            think_pos = None
            for cand in ("max", "xhi", "high", "med", "low", "min", "off"):
                pos = find_token_cell(screen, f0, f1, cand)
                if pos is not None:
                    before_think_label = cand
                    think_pos = pos
                    break

            if think_pos and before_think_label:
                send_and_drain(sgr_move(*think_pos), 0.35)
                f0, f1 = find_footer_bounds(screen)
                captured["r2"] = screen.slice_rows(f0, f1)
                captured["lines"].extend(
                    [f"[hover] {screen.row_text(r)}" for r in range(f0, f1)]
                )
                r_idx = think_pos[1] - 1
                c_idx = think_pos[0] - 1
                if 0 <= r_idx < screen.rows and 0 <= c_idx < screen.cols:
                    captured["hover_underline_ok"] = bool(
                        screen.grid[r_idx][c_idx].underline
                    )

                # 3) Direct manipulation clicks: thinking cycle, quota toggle (remaining% -> used% + [used%]), cwd copy (OSC 52 + [copied])
                send_and_drain(sgr_left_click(*think_pos), 0.3)

            f0, f1 = find_footer_bounds(screen)
            fast_pos = find_token_cell(screen, f0, f0 + 1, "\U000f06d5")
            if fast_pos:
                send_and_drain(sgr_left_click(*fast_pos), 0.25)

            f0, f1 = find_footer_bounds(screen)
            quota_pos = find_token_cell(screen, f0, f1, "12%")
            if quota_pos:
                send_and_drain(sgr_left_click(*quota_pos), 0.25)

            f0, f1 = find_footer_bounds(screen)
            cwd_pos = find_token_cell(screen, f0, f1, "demo-project")
            if cwd_pos:
                send_and_drain(sgr_left_click(*cwd_pos), 0.25)

            f0, f1 = find_footer_bounds(screen)
            captured["r3"] = screen.slice_rows(f0, f1)
            row_texts_3 = [screen.row_text(r) for r in range(f0, f1)]
            captured["lines"].extend([f"[click] {t}" for t in row_texts_3])
            joined_3 = "\n".join(row_texts_3)
            after_think_changed = before_think_label is not None and (
                f" {before_think_label} " not in row_texts_3[0]
            )
            captured["click_effects_ok"] = (
                after_think_changed
                and ("\U000f0241 [fast]" in row_texts_3[0])
                and ("\U000f06d5" not in row_texts_3[0])
                and ("88%" in joined_3)
                and ("[used%]" in joined_3)
                and ("[copied]" in joined_3)
            )
            expected_b64 = base64.b64encode(
                str(demo_repo.resolve()).encode("utf-8")
            ).decode("ascii")
            captured["osc52_ok"] = any(
                f"52;c;{expected_b64}" in ev for ev in screen.osc_events
            )

        _, rc = run_pi_pty_session(
            str(ctx.repo_root),
            str(demo_repo),
            160,
            24,
            extra_args=[
                "--tui-mode",
                "fullscreen",
                "--no-session",
                "--no-extensions",
                "--agent-dir",
                str(adir),
            ],
            env_overrides=env,
            settle_sec=2.5,
            driver=driver,
        )

        batches = [(160, captured["r1"]), (160, captured["r2"]), (160, captured["r3"])]
        checks = audit_footer_grids(batches, ctx.wide_icons, rc)
        checks.extend(
            [
                {
                    "id": "live_ttft",
                    "label": "Live TTFT rendered",
                    "ok": bool(captured["ttft_ok"]),
                    "detail": "Row 2 TTFT present"
                    if captured["ttft_ok"]
                    else "Missing ttft on Row 2",
                },
                {
                    "id": "fullscreen_hover",
                    "label": "Fullscreen hover SGR 4",
                    "ok": bool(captured["hover_underline_ok"]),
                    "detail": "underline active on hovered segment"
                    if captured["hover_underline_ok"]
                    else "Hover underline missing",
                },
                {
                    "id": "fullscreen_clicks",
                    "label": "Fullscreen clicks + OSC 52",
                    "ok": bool(captured["click_effects_ok"] and captured["osc52_ok"]),
                    "detail": "thinking cycled, fast toggled [fast], quota used%, cwd [copied] + OSC 52"
                    if (captured["click_effects_ok"] and captured["osc52_ok"])
                    else f"clicks={captured['click_effects_ok']} osc52={captured['osc52_ok']}",
                },
            ]
        )

        ctx.render_png(
            "s12_ttft_fullscreen_interactive.png",
            title="S12 · Live Streaming TTFT + Fullscreen Mouse Hover, Clicks & OSC 52 Copy",
            subtitle="pi 1.8.0 --tui-mode fullscreen · 160 cols · Real SSE turn (~350ms TTFT) + live SGR mouse events",
            sections=[
                {
                    "label": "1) After live streaming turn (Row 2 auto-expands: Last Round · live TTFT · tok/s · Session Total)",
                    "rows": captured["r1"],
                },
                {
                    "label": "2) Fullscreen mouse hover over thinking badge (subtle underline SGR 4, zero bold)",
                    "rows": captured["r2"],
                },
                {
                    "label": "3) After clicks: thinking cycled, fast `off→fast [fast]`, quota `12%→88% [used%]`, cwd `[copied]` + OSC 52",
                    "rows": captured["r3"],
                },
            ],
        )
        return {
            "footerLines": captured["lines"],
            "exitCode": rc,
            "checks": checks,
            "notes": "Real Pi 1.8.0 fullscreen E2E: SSE streaming TTFT on Row 2, SGR hover underline, thinking/quota/cwd click actions & OSC 52",
        }
    finally:
        srv.close()
        shutil.rmtree(tmp, ignore_errors=True)


def _run_s13(ctx: RunContext) -> dict[str, Any]:
    """Live Pi 1.8.0 E2E: in-flight ExecutionPhase (tool_exec R1 · 1t bash), multi-turn settlement (R1 · ... 2t), and compacted/truncated branch (c2 / 3t / 1 err / trunc / R2)."""
    tmp = Path(tempfile.mkdtemp(prefix="pi-vv-s13-"))
    srv = MockMagpieServer(
        make_codex_payload(),
        chat_turns=[
            {
                "kind": "tool_call",
                "ttft_sec": 0.12,
                "call_id": "call_s13_bash",
                "tool_name": "bash",
                "arguments": {"command": "sleep 1.6 && echo ok"},
            },
            {
                "kind": "text",
                "ttft_sec": 0.32,
                "text": "Completed bash verification cleanly.",
            },
        ],
    )
    try:
        demo_repo = build_clean_demo_repo(tmp)
        adir = make_temp_agent_dir(tmp, srv.url)
        models_file = adir / "models.json"
        if models_file.is_symlink() or models_file.exists():
            models_file.unlink()
        models_file.write_text(
            json.dumps(
                {
                    "providers": {
                        "magpie": {
                            "api": "openai-completions",
                            "apiKey": "mock-key",
                            "baseUrl": f"{srv.url}/v1",
                            "models": [
                                {
                                    "id": DEFAULT_TEST_MODEL,
                                    "name": "GPT-6.2 Astra (Mock Multi-Turn)",
                                    "reasoning": True,
                                    "contextWindow": 500000,
                                    "maxTokens": 32768,
                                    "input": ["text"],
                                    "cost": {
                                        "input": 2.0,
                                        "output": 8.0,
                                        "cacheRead": 0.2,
                                        "cacheWrite": 0,
                                    },
                                }
                            ],
                        }
                    }
                },
                indent=2,
            ),
            encoding="utf-8",
        )
        env = {"PI_CODING_AGENT_DIR": str(adir), "GIT_CONFIG_GLOBAL": DEV_NULL}

        captured: dict[str, Any] = {
            "r1": [],
            "r2": [],
            "r3": [],
            "lines": [],
            "live_tool_ok": False,
            "settled_turns_ok": False,
            "branch_badges_ok": False,
        }

        def driver(screen: Any, send_and_drain: Any) -> None:
            # 1) Trigger a live multi-turn run; snapshot mid-flight while `bash` is running
            send_and_drain("run check\r", 0.95)
            f0, f1 = find_footer_bounds(screen)
            captured["r1"] = screen.slice_rows(f0, f1)
            row_texts_1 = [screen.row_text(r) for r in range(f0, f1)]
            captured["lines"].extend([f"[in-flight] {t}" for t in row_texts_1])
            joined_1 = "\n".join(row_texts_1)
            captured["live_tool_ok"] = ("R1 · 1t" in joined_1) and ("bash" in joined_1)

            # 2) Wait for bash + Turn 2 streaming reply to settle
            send_and_drain("", 2.8)
            f0, f1 = find_footer_bounds(screen)
            captured["r2"] = screen.slice_rows(f0, f1)
            row_texts_2 = [screen.row_text(r) for r in range(f0, f1)]
            captured["lines"].extend([f"[settled] {t}" for t in row_texts_2])
            joined_2 = "\n".join(row_texts_2)
            captured["settled_turns_ok"] = (
                ("2t" in joined_2) and ("ttft" in joined_2) and ("R1" in joined_2)
            )

        _, rc1 = run_pi_pty_session(
            str(ctx.repo_root),
            str(demo_repo),
            160,
            24,
            extra_args=[
                "--tui-mode",
                "fullscreen",
                "--no-session",
                "--no-extensions",
                "--agent-dir",
                str(adir),
            ],
            env_overrides=env,
            settle_sec=2.4,
            driver=driver,
        )

        # 3) Resumed branch with 2 compactions (c2), 3-turn round (3t), 1 tool error (1 err), and truncated stopReason (`trunc`)
        trunc_sess = tmp / "compacted_trunc.jsonl"
        ts = "2026-12-06T03:00:00.000Z"
        t0 = 1796526000000
        entries = [
            {
                "type": "session",
                "version": 3,
                "id": "test-s13-compacted",
                "timestamp": ts,
                "cwd": str(demo_repo),
            },
            {
                "type": "model_change",
                "id": "m1",
                "parentId": None,
                "timestamp": ts,
                "provider": "magpie",
                "modelId": DEFAULT_TEST_MODEL,
            },
            {
                "type": "thinking_level_change",
                "id": "th1",
                "parentId": "m1",
                "timestamp": ts,
                "thinkingLevel": "high",
            },
            {
                "type": "message",
                "id": "u1",
                "parentId": "th1",
                "timestamp": ts,
                "message": {
                    "role": "user",
                    "content": [{"type": "text", "text": "Audit module"}],
                    "timestamp": t0,
                },
            },
            {
                "type": "message",
                "id": "a1",
                "parentId": "u1",
                "timestamp": ts,
                "message": {
                    "role": "assistant",
                    "content": [{"type": "text", "text": "Done"}],
                    "api": "openai-completions",
                    "provider": "magpie",
                    "model": DEFAULT_TEST_MODEL,
                    "stopReason": "stop",
                    "timestamp": t0 + 3000,
                    "durationMs": 2800,
                    "usage": {
                        "input": 40000,
                        "output": 300,
                        "cacheRead": 80000,
                        "cacheWrite": 0,
                        "totalTokens": 120300,
                        "cost": {
                            "input": 0.4,
                            "output": 0.04,
                            "cacheRead": 0.06,
                            "cacheWrite": 0,
                            "total": 0.5,
                        },
                    },
                },
            },
            {
                "type": "compaction",
                "id": "c1",
                "parentId": "a1",
                "timestamp": ts,
                "summary": "First summary",
                "firstKeptEntryId": "a1",
                "tokensBefore": 120300,
            },
            {
                "type": "compaction",
                "id": "c2",
                "parentId": "c1",
                "timestamp": ts,
                "summary": "Second summary",
                "firstKeptEntryId": "c1",
                "tokensBefore": 180000,
            },
            {
                "type": "message",
                "id": "u2",
                "parentId": "c2",
                "timestamp": ts,
                "message": {
                    "role": "user",
                    "content": [{"type": "text", "text": "Implement migration"}],
                    "timestamp": t0 + 10000,
                },
            },
            {
                "type": "message",
                "id": "a2",
                "parentId": "u2",
                "timestamp": ts,
                "message": {
                    "role": "assistant",
                    "content": [{"type": "text", "text": "Step 1"}],
                    "api": "openai-completions",
                    "provider": "magpie",
                    "model": DEFAULT_TEST_MODEL,
                    "stopReason": "toolUse",
                    "timestamp": t0 + 14000,
                    "durationMs": 3200,
                    "usage": {
                        "input": 12000,
                        "output": 180,
                        "cacheRead": 140000,
                        "cacheWrite": 0,
                        "totalTokens": 152180,
                        "cost": {
                            "input": 0.1,
                            "output": 0.02,
                            "cacheRead": 0.04,
                            "cacheWrite": 0,
                            "total": 0.16,
                        },
                    },
                },
            },
            {
                "type": "message",
                "id": "tr1",
                "parentId": "a2",
                "timestamp": ts,
                "message": {
                    "role": "toolResult",
                    "toolCallId": "tc1",
                    "toolName": "bash",
                    "content": [{"type": "text", "text": "exit 1"}],
                    "isError": True,
                    "timestamp": t0 + 16000,
                },
            },
            {
                "type": "message",
                "id": "a3",
                "parentId": "tr1",
                "timestamp": ts,
                "message": {
                    "role": "assistant",
                    "content": [{"type": "text", "text": "Step 2"}],
                    "api": "openai-completions",
                    "provider": "magpie",
                    "model": DEFAULT_TEST_MODEL,
                    "stopReason": "toolUse",
                    "timestamp": t0 + 21000,
                    "durationMs": 4100,
                    "usage": {
                        "input": 14000,
                        "output": 240,
                        "cacheRead": 150000,
                        "cacheWrite": 0,
                        "totalTokens": 164240,
                        "cost": {
                            "input": 0.12,
                            "output": 0.03,
                            "cacheRead": 0.05,
                            "cacheWrite": 0,
                            "total": 0.20,
                        },
                    },
                },
            },
            {
                "type": "message",
                "id": "a4",
                "parentId": "a3",
                "timestamp": ts,
                "message": {
                    "role": "assistant",
                    "content": [{"type": "text", "text": "Cut off..."}],
                    "api": "openai-completions",
                    "provider": "magpie",
                    "model": DEFAULT_TEST_MODEL,
                    "stopReason": "length",
                    "timestamp": t0 + 28000,
                    "durationMs": 5500,
                    "usage": {
                        "input": 16000,
                        "output": 420,
                        "cacheRead": 162000,
                        "cacheWrite": 0,
                        "totalTokens": 178420,
                        "cost": {
                            "input": 0.14,
                            "output": 0.05,
                            "cacheRead": 0.05,
                            "cacheWrite": 0,
                            "total": 0.24,
                        },
                    },
                },
            },
        ]
        trunc_sess.write_text(
            "\n".join(json.dumps(e) for e in entries) + "\n", encoding="utf-8"
        )

        sc3, rc2 = run_pi_pty(
            str(ctx.repo_root),
            str(demo_repo),
            160,
            20,
            extra_args=[
                "--no-extensions",
                "--agent-dir",
                str(adir),
                "--session",
                str(trunc_sess),
            ],
            env_overrides=env,
            settle_sec=2.5,
        )
        f0, f1 = find_footer_bounds(sc3)
        captured["r3"] = sc3.slice_rows(f0, f1)
        row_texts_3 = [sc3.row_text(r) for r in range(f0, f1)]
        captured["lines"].extend([f"[branch] {t}" for t in row_texts_3])
        joined_3 = "\n".join(row_texts_3)
        captured["branch_badges_ok"] = (
            ("c2" in joined_3)
            and ("3t" in joined_3)
            and ("1 err" in joined_3)
            and ("trunc" in joined_3)
            and ("R2" in joined_3)
        )

        rc = max(rc1, rc2)
        batches = [(160, captured["r1"]), (160, captured["r2"]), (160, captured["r3"])]
        checks = audit_footer_grids(batches, ctx.wide_icons, rc)
        checks.extend(
            [
                {
                    "id": "live_tool_exec",
                    "label": "In-flight R1 · 1t bash phase",
                    "ok": bool(captured["live_tool_ok"]),
                    "detail": "Live R1 · 1t bash phase rendered in-place on Row 2"
                    if captured["live_tool_ok"]
                    else "Missing live R1 · 1t bash phase",
                },
                {
                    "id": "settled_multi_turn",
                    "label": "Settled 2t + TTFT + R1",
                    "ok": bool(captured["settled_turns_ok"]),
                    "detail": "Settled Row 2 shows 2t turns, live TTFT, and R1 round"
                    if captured["settled_turns_ok"]
                    else "Missing 2t/ttft/R1 after settle",
                },
                {
                    "id": "branch_anomaly_badges",
                    "label": "Branch c2 / 3t / 1 err / trunc",
                    "ok": bool(captured["branch_badges_ok"]),
                    "detail": "Compaction c2, 3t turns, amber 1 err, red trunc, and R2 rendered"
                    if captured["branch_badges_ok"]
                    else "Missing expected branch/outcome badges",
                },
            ]
        )

        ctx.render_png(
            "s13_execution_lifecycle.png",
            title="S13 · In-Flight Execution Phase, Multi-Turn Settlement & Anomaly Badges",
            subtitle="pi 1.8.0 · 160 cols · Live tool_exec (`R1 · 1t bash`) → settled (`R1 · ... 2t` + `ttft`) → compacted/truncated (`c2`, `R2`, `3t`, `1 err`, `trunc`)",
            sections=[
                {
                    "label": "1) Live in-flight tool execution (`R1 · 1t bash` replaces `lastRound` in-place on Row 2 with 1s live clock)",
                    "rows": captured["r1"],
                },
                {
                    "label": "2) After multi-turn run settles (Row 2 reverts to `R1 ·` settled `2t` turns + live `ttft` + `tok/s`)",
                    "rows": captured["r2"],
                },
                {
                    "label": "3) Resumed compacted & truncated branch (`c2` on Row 1 Context · `R2 ·`, `3t`, amber `1 err`, red `trunc` on Row 2)",
                    "rows": captured["r3"],
                },
            ],
        )
        return {
            "footerLines": captured["lines"],
            "exitCode": rc,
            "checks": checks,
            "notes": "Real Pi 1.8.0 multi-turn tool execution phase, post-settle turn/round badges, and branch compaction/truncation anomalies",
        }
    finally:
        srv.close()
        shutil.rmtree(tmp, ignore_errors=True)


def _write_btw_mock_models(
    adir: Path, srv_url: str, include_secondary: bool = False
) -> None:
    models: list[dict[str, Any]] = [
        {
            "id": DEFAULT_TEST_MODEL,
            "name": "GPT-6.2 Astra (Mock BTW)",
            "reasoning": True,
            "contextWindow": 500000,
            "maxTokens": 32768,
            "input": ["text"],
            "cost": {"input": 2.0, "output": 8.0, "cacheRead": 0.2, "cacheWrite": 0},
        },
    ]
    if include_secondary:
        models.append(
            {
                "id": "grok/grok-4.7",
                "name": "Grok 4.7 (Mock Debate)",
                "reasoning": True,
                "contextWindow": 256000,
                "maxTokens": 16384,
                "input": ["text"],
                "cost": {
                    "input": 1.5,
                    "output": 6.0,
                    "cacheRead": 0.15,
                    "cacheWrite": 0,
                },
            }
        )
    models_file = adir / "models.json"
    if models_file.is_symlink() or models_file.exists():
        models_file.unlink()
    models_file.write_text(
        json.dumps(
            {
                "providers": {
                    "magpie": {
                        "api": "openai-completions",
                        "apiKey": "mock-key",
                        "baseUrl": f"{srv_url}/v1",
                        "models": models,
                    }
                }
            },
            indent=2,
        ),
        encoding="utf-8",
    )


def _write_btw_parent_session(
    path: Path, cwd: str, session_id: str, turns: int = 2
) -> None:
    """Create a deterministic Pi v3 JSONL parent session with fixed leaf IDs (`a1`, `a2`, ...)."""
    ts = "2026-12-06T09:00:00.000Z"
    t0 = 1796547600000
    entries: list[dict[str, Any]] = [
        {
            "type": "session",
            "version": 3,
            "id": session_id,
            "timestamp": ts,
            "cwd": cwd,
        },
        {
            "type": "model_change",
            "id": "m1",
            "parentId": None,
            "timestamp": ts,
            "provider": "magpie",
            "modelId": DEFAULT_TEST_MODEL,
        },
        {
            "type": "thinking_level_change",
            "id": "th1",
            "parentId": "m1",
            "timestamp": ts,
            "thinkingLevel": "max",
        },
    ]
    parent_id = "th1"
    for i in range(1, turns + 1):
        uid = f"u{i}"
        aid = f"a{i}"
        entries.append(
            {
                "type": "message",
                "id": uid,
                "parentId": parent_id,
                "timestamp": ts,
                "message": {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": f"Parent checkpoint turn {i}"}
                    ],
                    "timestamp": t0 + i * 2000,
                },
            }
        )
        entries.append(
            {
                "type": "message",
                "id": aid,
                "parentId": uid,
                "timestamp": ts,
                "message": {
                    "role": "assistant",
                    "content": [
                        {"type": "text", "text": f"Completed parent step {i} cleanly."}
                    ],
                    "api": "openai-completions",
                    "provider": "magpie",
                    "model": DEFAULT_TEST_MODEL,
                    "stopReason": "stop",
                    "timestamp": t0 + i * 2000 + 800,
                    "durationMs": 800,
                    "usage": {
                        "input": 4000,
                        "output": 120,
                        "cacheRead": 8000,
                        "cacheWrite": 0,
                        "totalTokens": 12120,
                        "cost": {
                            "input": 0.008,
                            "output": 0.001,
                            "cacheRead": 0.0016,
                            "cacheWrite": 0,
                            "total": 0.0106,
                        },
                    },
                },
            }
        )
        parent_id = aid
    path.write_text("\n".join(json.dumps(e) for e in entries) + "\n", encoding="utf-8")


def _seed_btw_store(adir: Path, session_id: str, cwd: str) -> None:
    """Populate deterministic BTW threads (`[RO]` drifted + scrollable, `[SUB]` promoted, `[DEB]` cross-model, + cross-session) in `adir/btw-threads/`."""
    root = adir / "btw-threads"
    sess_dir = root / session_id
    other_dir = root / "other-session-99"
    sess_dir.mkdir(parents=True, exist_ok=True)
    other_dir.mkdir(parents=True, exist_ok=True)

    base_ts = 1796547700000
    parent_model = {
        "provider": "magpie",
        "api": "openai-completions",
        "model": DEFAULT_TEST_MODEL,
    }

    t_drift = {
        "version": 1,
        "id": "btw-ro-drift",
        "title": "Auth middleware audit",
        "lifecycle": "saved",
        "mode": "readonly",
        "cwd": cwd,
        "createdAtMs": base_ts,
        "updatedAtMs": base_ts + 3000,
        "anchor": {
            "parentSessionId": session_id,
            "parentSessionFile": None,
            "anchorLeafId": "a1",
            "forkedAtMs": base_ts,
            "parentMessageCount": 5,
            "parentModel": parent_model,
        },
        "localUsage": {
            "input": 6200,
            "output": 340,
            "cacheRead": 7800,
            "cacheWrite": 0,
            "cost": 0.032,
            "turns": 2,
        },
        "lastCacheHitRatio": 0.55,
        "exchanges": [
            {
                "id": "u-d1",
                "timestamp": base_ts + 100,
                "role": "user",
                "text": "Inspect auth middleware and confirm whether write calls are blocked in BTW.",
            },
            {
                "id": "a-d1",
                "timestamp": base_ts + 400,
                "role": "assistant",
                "provider": "magpie",
                "model": DEFAULT_TEST_MODEL,
                "cacheHitRatio": 0.55,
                "toolCalls": [
                    {
                        "id": "tc1",
                        "name": "read",
                        "status": "ok",
                        "summary": "src/auth.ts",
                    },
                    {
                        "id": "tc2",
                        "name": "write",
                        "status": "blocked",
                        "summary": "src/auth.ts",
                    },
                ],
                "text": "Read-only inspection succeeded on src/auth.ts while mutating write() was attenuated at tool_call.\nThis keeps declared tool schemas identical to parent so prompt cache prefixes remain reusable.",
            },
            {
                "id": "u-d2",
                "timestamp": base_ts + 800,
                "role": "user",
                "text": "List every token expiry edge case we need to verify before merging.",
            },
            {
                "id": "a-d2",
                "timestamp": base_ts + 1200,
                "role": "assistant",
                "provider": "magpie",
                "model": DEFAULT_TEST_MODEL,
                "cacheHitRatio": 0.82,
                "text": "1. Clock skew grace window must clamp negative remaining TTL to zero.\n2. Concurrent refresh requests should coalesce on a single in-flight promise.\n3. Revoked refresh tokens must clear cached credentials before surfacing 401.\n4. Session branch switches must isolate per-branch ledger counters.",
            },
            {
                "id": "u-d3",
                "timestamp": base_ts + 1600,
                "role": "user",
                "text": "Summarize the minimal patch plan.",
            },
            {
                "id": "a-d3",
                "timestamp": base_ts + 2000,
                "role": "assistant",
                "provider": "magpie",
                "model": DEFAULT_TEST_MODEL,
                "cacheHitRatio": 0.88,
                "text": "Keep the gate pure in auth-policy.ts, add single-flight refresh locking, and verify with unit + PTY checks.\nNo schema migrations are needed for existing stored sessions.",
            },
        ],
    }

    t_debate = {
        "version": 1,
        "id": "btw-debate",
        "title": "Cache key vs fork trade-off",
        "lifecycle": "saved",
        "mode": "debate",
        "cwd": cwd,
        "createdAtMs": base_ts + 500,
        "updatedAtMs": base_ts + 2500,
        "anchor": {
            "parentSessionId": session_id,
            "parentSessionFile": None,
            "anchorLeafId": "a2",
            "forkedAtMs": base_ts + 500,
            "parentMessageCount": 7,
            "parentModel": parent_model,
        },
        "modelOverride": {
            "provider": "magpie",
            "id": "grok/grok-4.7",
            "api": "openai-completions",
        },
        "debateConfig": {
            "models": ["magpie/codex/gpt-6.2-astra", "magpie/grok/grok-4.7"],
            "rounds": 1,
            "transport": "direct",
        },
        "localUsage": {
            "input": 9400,
            "output": 610,
            "cacheRead": 0,
            "cacheWrite": 0,
            "cost": 0.048,
            "turns": 2,
        },
        "exchanges": [
            {
                "id": "u-deb",
                "timestamp": base_ts + 600,
                "role": "user",
                "text": "[Multi-Model Debate | codex/gpt-6.2-astra vs grok/grok-4.7 | 1r]\nShould BTW share parent prompt_cache_key?",
            },
            {
                "id": "a-deb1",
                "timestamp": base_ts + 1100,
                "role": "debate_round",
                "debateRound": 1,
                "debateSpeaker": DEFAULT_TEST_MODEL,
                "provider": "magpie",
                "model": DEFAULT_TEST_MODEL,
                "text": "Yes for same-model turns: reusing parent prompt_cache_key avoids cold prefix recomputation on every side question.",
            },
            {
                "id": "a-deb2",
                "timestamp": base_ts + 1600,
                "role": "debate_round",
                "debateRound": 1,
                "debateSpeaker": "grok/grok-4.7",
                "provider": "magpie",
                "model": "grok/grok-4.7",
                "text": "Agreed, provided cross-model overrides isolate keys and show a clear cold-cache indicator in the footer.",
            },
        ],
    }

    t_promoted = {
        "version": 1,
        "id": "btw-promoted",
        "title": "Refactor token parser",
        "lifecycle": "promoted",
        "mode": "promoted",
        "cwd": cwd,
        "createdAtMs": base_ts + 400,
        "updatedAtMs": base_ts + 2000,
        "anchor": {
            "parentSessionId": session_id,
            "parentSessionFile": None,
            "anchorLeafId": "a2",
            "forkedAtMs": base_ts + 400,
            "parentMessageCount": 7,
            "parentModel": parent_model,
        },
        "promotedRunId": "sub9f42a1",
        "promotedAgent": "worker",
        "localUsage": {
            "input": 3200,
            "output": 180,
            "cacheRead": 9600,
            "cacheWrite": 0,
            "cost": 0.016,
            "turns": 1,
        },
        "lastCacheHitRatio": 0.75,
        "exchanges": [
            {
                "id": "u-p1",
                "timestamp": base_ts + 450,
                "role": "user",
                "text": "Promote this investigation to refactor parser.ts with tests.",
            },
            {
                "id": "n-p1",
                "timestamp": base_ts + 500,
                "role": "system_note",
                "viaSubagentRunId": "sub9f42a1",
                "text": "Promoted to pi-subagents run sub9f42a1 (agent=worker, context=fork). Further messages steer/resume the promoted subagent directly.",
            },
            {
                "id": "a-p1",
                "timestamp": base_ts + 1400,
                "role": "assistant",
                "provider": "magpie",
                "model": DEFAULT_TEST_MODEL,
                "viaSubagentRunId": "sub9f42a1",
                "cacheHitRatio": 0.75,
                "text": "Refactored token parser into pure boundary helpers and added 6 regression tests (all green).",
            },
        ],
    }

    t_other = {
        "version": 1,
        "id": "btw-other-sess",
        "title": "Legacy billing review",
        "lifecycle": "saved",
        "mode": "readonly",
        "cwd": cwd,
        "createdAtMs": base_ts - 5000,
        "updatedAtMs": base_ts - 4000,
        "anchor": {
            "parentSessionId": "other-session-99",
            "parentSessionFile": None,
            "anchorLeafId": "z9911a",
            "forkedAtMs": base_ts - 5000,
            "parentMessageCount": 3,
            "parentModel": parent_model,
        },
        "localUsage": {
            "input": 1500,
            "output": 90,
            "cacheRead": 4500,
            "cacheWrite": 0,
            "cost": 0.008,
            "turns": 1,
        },
        "lastCacheHitRatio": 0.75,
        "exchanges": [
            {
                "id": "u-o1",
                "timestamp": base_ts - 4900,
                "role": "user",
                "text": "Check legacy invoice rounding rules.",
            },
            {
                "id": "a-o1",
                "timestamp": base_ts - 4500,
                "role": "assistant",
                "provider": "magpie",
                "model": DEFAULT_TEST_MODEL,
                "text": "Legacy invoices round per-line to 4 decimals before summing.",
            },
        ],
    }

    def summarize(rec: dict[str, Any]) -> dict[str, Any]:
        preview = rec["exchanges"][-1]["text"].replace("\n", " ")[:120]
        out: dict[str, Any] = {
            "id": rec["id"],
            "title": rec["title"],
            "lifecycle": rec["lifecycle"],
            "mode": rec["mode"],
            "cwd": rec["cwd"],
            "parentSessionId": rec["anchor"]["parentSessionId"],
            "anchorLeafId": rec["anchor"]["anchorLeafId"],
            "createdAtMs": rec["createdAtMs"],
            "updatedAtMs": rec["updatedAtMs"],
            "exchangeCount": len(rec["exchanges"]),
            "preview": preview,
        }
        if rec.get("promotedRunId"):
            out["promotedRunId"] = rec["promotedRunId"]
        if rec.get("lastCacheHitRatio") is not None:
            out["lastCacheHitRatio"] = rec["lastCacheHitRatio"]
        return out

    for rec, folder in (
        (t_drift, sess_dir),
        (t_debate, sess_dir),
        (t_promoted, sess_dir),
        (t_other, other_dir),
    ):
        (folder / f"{rec['id']}.json").write_text(
            json.dumps(rec, indent=2), encoding="utf-8"
        )

    index = {
        "version": 1,
        "threads": {
            rec["id"]: summarize(rec)
            for rec in (t_drift, t_debate, t_promoted, t_other)
        },
    }
    (root / "index.json").write_text(json.dumps(index, indent=2), encoding="utf-8")


def _find_token_cell(
    screen: TerminalScreen, r0: int, r1: int, needle: str
) -> tuple[int, int] | None:
    for r in range(max(0, r0), min(screen.rows, r1)):
        txt = screen.row_text(r)
        idx = txt.find(needle)
        if idx >= 0:
            return (idx + 1, r + 1)
    return None


def _sgr_left_click(col1: int, row1: int) -> str:
    return f"\x1b[<0;{col1};{row1}M\x1b[<0;{col1};{row1}m"


def _pad_rows_with_guide(
    rows_slice: list[list[dict[str, Any]]], width: int, target_cols: int
) -> list[list[dict[str, Any]]]:
    if width >= target_cols:
        return rows_slice
    padded: list[list[dict[str, Any]]] = []
    for r_cells in rows_slice:
        row_copy = list(r_cells)
        row_copy.append({"ch": "▏", "fg": [72, 66, 64]})
        row_copy.extend({"ch": " "} for _ in range(target_cols - width - 1))
        padded.append(row_copy)
    return padded


def _run_s14(ctx: RunContext) -> dict[str, Any]:
    """Real Pi 1.8.0 centered BTW modal sheet: Clear-and-Center framing, Esc close & deterministic focus return, draft preservation, and ambient statusline badge."""
    tmp = Path(tempfile.mkdtemp(prefix="pi-vv-s14-"))
    srv = MockMagpieServer(make_codex_payload())
    try:
        demo_repo = build_clean_demo_repo(tmp)
        adir = make_temp_agent_dir(tmp, srv.url)
        env = {"PI_CODING_AGENT_DIR": str(adir), "GIT_CONFIG_GLOBAL": DEV_NULL}

        captured: dict[str, Any] = {
            "r1": [],
            "r2": [],
            "r3": [],
            "m1": (160, []),
            "m3": (160, []),
            "lines": [],
            "centered_ok": False,
            "shared_tokens_ok": False,
            "focus_return_ok": False,
            "draft_restored_ok": False,
            "ambient_badge_ok": False,
        }

        def driver(screen: TerminalScreen, send_and_drain: Any) -> None:
            # 1) Open centered BTW modal sheet (`/btw`)
            send_and_drain("/btw\r", 1.2)
            captured["r1"] = screen.slice_rows(0, screen.rows)
            captured["m1"] = slice_btw_modal_cells(screen)
            open_texts = [screen.row_text(r) for r in range(screen.rows)]
            captured["lines"] = open_texts

            # Find top rounded corner `╭` and bottom rounded corner `╰` to prove true centered framing with margins
            bounds = find_btw_modal_bounds(screen)
            if bounds is not None:
                top_row, bot_excl, left_col, right_excl = bounds
                bot_row = bot_excl - 1
                right_col = right_excl - 1
                modal_w = right_excl - left_col
                bottom_status = open_texts[screen.rows - 2]
                captured["centered_ok"] = (
                    top_row >= 1
                    and bot_row > top_row + 8
                    and bot_row < screen.rows - 2
                    and left_col >= 10
                    and right_col <= screen.cols - 10
                    and 60 <= modal_w <= 118
                    and ("codex 7d" in bottom_status or "12%" in bottom_status)
                )
                modal_footer = open_texts[bot_row - 1][left_col:right_excl]
                captured["shared_tokens_ok"] = (
                    "|" not in modal_footer
                    and "$0.0000" not in modal_footer
                    and "read-only" in modal_footer
                    and "·" in modal_footer
                )

            # 2) Type draft in BTW, press Esc to close overlay completely, then type directly into main editor
            send_and_drain("keep-my-draft", 0.4)
            send_and_drain("\x1b", 0.6)
            send_and_drain("hello-main", 0.6)
            captured["r2"] = screen.slice_rows(screen.rows - 7, screen.rows)
            after_min_texts = [screen.row_text(r) for r in range(screen.rows)]
            after_min_all = "\n".join(after_min_texts)
            captured["focus_return_ok"] = (
                "╭" not in after_min_all
                and "hello-main" in after_min_all
                and "keep-my-draft" not in after_min_all
            )
            # Ambient `btw draft` re-entry badge visible on statusline Row 2 while closed with draft
            captured["ambient_badge_ok"] = "btw draft" in "\n".join(
                after_min_texts[-4:]
            )

            # 3) Clear main draft and reopen via `/btw` slash command; confirm `keep-my-draft` survived intact
            send_and_drain("\x15", 0.2)
            send_and_drain("/btw\r", 1.0)
            captured["r3"] = screen.slice_rows(0, screen.rows)
            captured["m3"] = slice_btw_modal_cells(screen)
            reopen_texts = [screen.row_text(r) for r in range(screen.rows)]
            captured["draft_restored_ok"] = any(
                "keep-my-draft" in t for t in reopen_texts
            ) and any("╭" in t for t in reopen_texts)

            # 4) Clean teardown: Esc closes overlay so Pi exits cleanly with code 0
            send_and_drain("\x1b", 0.3)

        _, rc = run_pi_pty_session(
            str(ctx.repo_root),
            str(demo_repo),
            cols=160,
            rows=28,
            extra_args=[
                "--tui-mode",
                "fullscreen",
                "--no-session",
                "--no-extensions",
                "--agent-dir",
                str(adir),
            ],
            env_overrides=env,
            settle_sec=2.2,
            driver=driver,
        )

        # Audit full BTW modal slices + statusline footer rows for zero overflow, zero bold SGR, wide-icon spacing & zero U+2026
        batches = [
            captured["m1"],
            (160, captured["r1"][-3:]),
            (160, captured["r2"][-3:]),
            captured["m3"],
            (160, captured["r3"][-3:]),
        ]
        checks = audit_footer_grids(batches, ctx.wide_icons, rc)
        checks.append(audit_zero_unicode_ellipsis(batches))
        checks.extend(
            [
                {
                    "id": "btw_centered_frame",
                    "label": "Clear-and-Center modal framing + margins",
                    "ok": bool(captured["centered_ok"]),
                    "detail": "Centered ╭─╮ rounded frame with surrounding margins & intact statusline below"
                    if captured["centered_ok"]
                    else "Modal not centered or missing margins/statusline",
                },
                {
                    "id": "btw_shared_tokens",
                    "label": "Shared Design Tokens (no | or $0.0000)",
                    "ok": bool(captured["shared_tokens_ok"]),
                    "detail": "Nerd Font icons + middle-dot sep + progressive disclosure"
                    if captured["shared_tokens_ok"]
                    else "Legacy ASCII pipes or idle noise detected",
                },
                {
                    "id": "btw_focus_return",
                    "label": "Esc closes & returns focus to main editor",
                    "ok": bool(captured["focus_return_ok"]),
                    "detail": "`hello-main` landed 100% in main editor after Esc closed modal"
                    if captured["focus_return_ok"]
                    else "Focus failed to return cleanly to main editor after Esc",
                },
                {
                    "id": "btw_ambient_badge",
                    "label": "Ambient `btw draft` statusline badge",
                    "ok": bool(captured["ambient_badge_ok"]),
                    "detail": "Row 2 shows clickable `btw draft` re-entry pill while closed"
                    if captured["ambient_badge_ok"]
                    else "Missing `btw draft` badge on statusline while closed",
                },
                {
                    "id": "btw_draft_preserved",
                    "label": "/btw reopens modal with draft preserved",
                    "ok": bool(captured["draft_restored_ok"]),
                    "detail": "Preserved `keep-my-draft` restored inside centered modal on /btw"
                    if captured["draft_restored_ok"]
                    else "Modal failed to reopen or lost composer draft",
                },
            ]
        )

        ctx.render_png(
            "s14_btw_centered_modal.png",
            title="S14 · pi-btw Centered Modal Sheet (Esc Close & /btw Slash Workflow)",
            subtitle="pi 1.8.0 --tui-mode fullscreen · 160x28 · Clear-and-Center rounded frame · Esc close + focus return · /btw restores draft",
            sections=[
                {
                    "label": "1) /btw centered modal open (╭─╮ rounded frame, Esc-only close, slash-command workflow)",
                    "rows": captured["r1"],
                },
                {
                    "label": "2) After typing `keep-my-draft` -> Esc close -> typing `hello-main` (100% in main editor + `btw draft` badge on Row 2)",
                    "rows": captured["r2"],
                },
                {
                    "label": "3) /btw reopens centered modal with `keep-my-draft` intact inside btw>",
                    "rows": captured["r3"],
                },
            ],
        )
        return {
            "footerLines": captured["lines"],
            "exitCode": rc,
            "checks": checks,
            "notes": "Real Pi 1.8.0 centered BTW modal sheet: Clear-and-Center framing, deterministic Esc focus return, ambient statusline re-entry badge, and draft preservation",
        }
    finally:
        srv.close()
        shutil.rmtree(tmp, ignore_errors=True)


def _run_s15(ctx: RunContext) -> dict[str, Any]:
    """Real Pi 1.8.0 live BTW conversation: SSE streaming + read-only tool pill + 80% cache hit + statusline accounting + background `btw ready` click re-entry + `/btw:copy` (OSC 52) + `/btw:inject`."""
    tmp = Path(tempfile.mkdtemp(prefix="pi-vv-s15-"))
    srv = MockMagpieServer(
        make_codex_payload(),
        chat_turns=[
            {
                "kind": "tool_call",
                "ttft_sec": 0.12,
                "call_id": "call_btw_read_1",
                "tool_name": "read",
                "arguments": {"path": "README.md"},
                "prompt_tokens": 22000,
                "completion_tokens": 36,
                "cached_tokens": 17600,
            },
            {
                "kind": "text",
                "ttft_sec": 0.18,
                "text": "README.md defines the demo workspace root.\nKeep BTW read-only at tool_call so the parent prompt cache prefix stays warm across turns.",
                "prompt_tokens": 24800,
                "completion_tokens": 184,
                "cached_tokens": 19840,
            },
            {
                "kind": "text",
                "ttft_sec": 1.35,
                "chunk_delay_sec": 0.1,
                "text": "Key invariants: zero subprocesses, uniform regular typography, pure ASCII truncation.",
                "prompt_tokens": 25400,
                "completion_tokens": 96,
                "cached_tokens": 21590,
            },
        ],
    )
    try:
        demo_repo = build_clean_demo_repo(tmp)
        adir = make_temp_agent_dir(tmp, srv.url)
        _write_btw_mock_models(adir, srv.url)
        parent_sess = tmp / "s15_parent.jsonl"
        _write_btw_parent_session(parent_sess, str(demo_repo), "test-s15-btw", turns=1)
        env = {"PI_CODING_AGENT_DIR": str(adir), "GIT_CONFIG_GLOBAL": DEV_NULL}

        captured: dict[str, Any] = {
            "r1": [],
            "r2": [],
            "r3": [],
            "r4": [],
            "m1": (160, []),
            "m3": (160, []),
            "f1": (160, []),
            "f2": (160, []),
            "f3": (160, []),
            "f4": (160, []),
            "lines": [],
            "live_reply_ok": False,
            "bg_ready_ok": False,
            "click_reopen_copy_ok": False,
            "inject_ok": False,
        }

        def driver(screen: TerminalScreen, send_and_drain: Any) -> None:
            # 1) Real live BTW turn: read(README.md) tool call -> assistant reply with 80% green cache hit + populated footer
            send_and_drain("/btw Check README.md architecture\r", 2.8)
            captured["r1"] = screen.slice_rows(0, screen.rows)
            captured["m1"] = slice_btw_modal_cells(screen)
            f0, f1 = find_footer_bounds(screen)
            captured["f1"] = (160, screen.slice_rows(f0, f1))
            t1 = [screen.row_text(r) for r in range(screen.rows)]
            joined1 = "\n".join(t1)
            captured["lines"].extend([f"[live] {line}" for line in t1 if line.strip()])
            captured["live_reply_ok"] = (
                "read(README.md)" in joined1
                and "80%" in joined1
                and "README.md defines the demo workspace root." in joined1
                and "streaming..." not in joined1
                and "2t" in joined1
                and "$0." in joined1
            )

            # 2) Submit Turn 2 (1.35s TTFT), click `[x]` pill while streaming -> observe live background `btw` then settled `btw ready`
            send_and_drain("Summarize key invariants\r", 0.25)
            bounds = find_btw_modal_bounds(screen)
            x_pos = (
                _find_token_cell(screen, bounds[0], bounds[0] + 3, "[x]")
                if bounds
                else None
            )
            if x_pos:
                send_and_drain(_sgr_left_click(*x_pos), 0.35)
            else:
                send_and_drain("/btw:close\r", 0.35)
            mid_status = "\n".join(
                screen.row_text(r) for r in range(screen.rows - 4, screen.rows)
            )
            saw_streaming_badge = "btw" in mid_status

            # Wait for background turn to finish -> Row 2 flips to amber `btw ready`
            send_and_drain("", 2.0)
            captured["r2"] = screen.slice_rows(screen.rows - 7, screen.rows)
            f0, f1 = find_footer_bounds(screen)
            captured["f2"] = (160, screen.slice_rows(f0, f1))
            t2 = [screen.row_text(r) for r in range(screen.rows)]
            captured["bg_ready_ok"] = (
                saw_streaming_badge
                and "╭" not in "\n".join(t2)
                and "btw ready" in "\n".join(t2[-4:])
            )

            # 3) Click `btw ready` on statusline Row 2 -> reopens centered modal with Turn 2 reply; run `/btw:copy` (OSC 52)
            ready_pos = _find_token_cell(
                screen, screen.rows - 4, screen.rows, "btw ready"
            )
            if ready_pos:
                send_and_drain(_sgr_left_click(*ready_pos), 0.8)
            else:
                send_and_drain("/btw\r", 0.8)
            send_and_drain("/btw:copy\r", 0.6)
            captured["r3"] = screen.slice_rows(0, screen.rows)
            captured["m3"] = slice_btw_modal_cells(screen)
            f0, f1 = find_footer_bounds(screen)
            captured["f3"] = (160, screen.slice_rows(f0, f1))
            t3 = [screen.row_text(r) for r in range(screen.rows)]
            joined3 = "\n".join(t3)
            has_osc52 = any("52;c;" in ev for ev in screen.osc_events)
            captured["click_reopen_copy_ok"] = (
                "╭" in joined3
                and "Key invariants: zero subprocesses" in joined3
                and "85%" in joined3
                and "Copied BTW (last) to clipboard." in joined3
                and has_osc52
            )

            # 4) Selective reintegration: `/btw:inject` auto-closes modal & stages BTW reply into Pi's main editor
            send_and_drain("/btw:inject\r", 0.8)
            captured["r4"] = screen.slice_rows(screen.rows - 7, screen.rows)
            f0, f1 = find_footer_bounds(screen)
            captured["f4"] = (160, screen.slice_rows(f0, f1))
            t4 = [screen.row_text(r) for r in range(screen.rows)]
            joined4 = "\n".join(t4)
            captured["inject_ok"] = (
                "╭" not in joined4 and "Key invariants: zero subprocesses" in joined4
            )

            # Clean teardown: clear injected text from main editor so Pi exits cleanly with code 0
            send_and_drain("\x15", 0.25)

        _, rc = run_pi_pty_session(
            str(ctx.repo_root),
            str(demo_repo),
            cols=160,
            rows=28,
            extra_args=[
                "--tui-mode",
                "fullscreen",
                "--no-extensions",
                "--agent-dir",
                str(adir),
                "--session",
                str(parent_sess),
            ],
            env_overrides=env,
            settle_sec=2.3,
            driver=driver,
        )

        batches = [
            captured["m1"],
            captured["f1"],
            captured["f2"],
            captured["m3"],
            captured["f3"],
            captured["f4"],
        ]
        checks = audit_footer_grids(batches, ctx.wide_icons, rc)
        checks.append(audit_zero_unicode_ellipsis(batches))
        checks.extend(
            [
                {
                    "id": "btw_live_tool_cache",
                    "label": "Live SSE reply + read() pill + 80% cache",
                    "ok": bool(captured["live_reply_ok"]),
                    "detail": "Rendered read(README.md), 80% cache hit, 2t & cost in BTW footer"
                    if captured["live_reply_ok"]
                    else "Missing live reply, tool pill, cache%, or populated footer",
                },
                {
                    "id": "btw_bg_ready_badge",
                    "label": "Background stream -> `btw ready` badge",
                    "ok": bool(captured["bg_ready_ok"]),
                    "detail": "[x] closed during streaming; Row 2 transitioned to clickable `btw ready`"
                    if captured["bg_ready_ok"]
                    else "Missing background `btw` -> `btw ready` statusline badge",
                },
                {
                    "id": "btw_click_reopen_osc52",
                    "label": "Click `btw ready` reopen + /btw:copy OSC 52",
                    "ok": bool(captured["click_reopen_copy_ok"]),
                    "detail": "Row 2 click reopened modal with 85% reply; /btw:copy emitted OSC 52"
                    if captured["click_reopen_copy_ok"]
                    else "Failed click reopen or /btw:copy OSC 52",
                },
                {
                    "id": "btw_inject_reintegrate",
                    "label": "/btw:inject auto-closes into main editor",
                    "ok": bool(captured["inject_ok"]),
                    "detail": "Modal auto-closed and BTW reply staged into main editor"
                    if captured["inject_ok"]
                    else "Failed /btw:inject into main editor",
                },
            ]
        )

        ctx.render_png(
            "s15_btw_live_stream_reintegration.png",
            title="S15 · pi-btw Live SSE Streaming, Tool Pill, Statusline Re-Entry & Reintegration",
            subtitle="pi 1.8.0 --tui-mode fullscreen · 160x28 · Real MockMagpieServer SSE · read() tool · 80%/85% cache · `btw ready` click · /btw:copy (OSC 52) · /btw:inject",
            sections=[
                {
                    "label": "1) Live BTW turn settled: `read(README.md)` tool pill · green `80%` cache hit · populated footer (`47k · 2t · $cost`) + combined statusline Row 2",
                    "rows": captured["r1"],
                },
                {
                    "label": "2) Closed via `[x]` mid-stream -> Turn 2 settles in background -> Row 2 shows clickable `btw ready` badge",
                    "rows": captured["r2"],
                },
                {
                    "label": "3) Clicking `btw ready` reopens modal with Turn 2 (`85%` cache) + `/btw:copy` emits OSC 52 & amber status confirmation",
                    "rows": captured["r3"],
                },
                {
                    "label": "4) `/btw:inject` auto-closes centered modal cleanly and stages the BTW reply directly into Pi's main editor",
                    "rows": captured["r4"],
                },
            ],
        )
        return {
            "footerLines": captured["lines"],
            "exitCode": rc,
            "checks": checks,
            "notes": "Real Pi 1.8.0 E2E BTW conversation: SSE streaming, read-only tool pill, semantic cache-hit ratio, statusline ledger + click re-entry, OSC 52 copy, and main editor inject",
        }
    finally:
        srv.close()
        shutil.rmtree(tmp, ignore_errors=True)


def _run_s16(ctx: RunContext) -> dict[str, Any]:
    """Deterministic pi-btw visual states: Threads drawer ([Session]/[All]), Drifted + Blocked RO tool + Scrollbar/[v Jump to latest], Cross-model Debate, and Promoted [SUB] mode."""
    tmp = Path(tempfile.mkdtemp(prefix="pi-vv-s16-"))
    srv = MockMagpieServer(make_codex_payload())
    try:
        demo_repo = build_clean_demo_repo(tmp)
        adir = make_temp_agent_dir(tmp, srv.url)
        _write_btw_mock_models(adir, srv.url, include_secondary=True)
        parent_sess = tmp / "s16_parent.jsonl"
        _write_btw_parent_session(parent_sess, str(demo_repo), "test-s16-btw", turns=2)
        _seed_btw_store(adir, "test-s16-btw", str(demo_repo))
        env = {"PI_CODING_AGENT_DIR": str(adir), "GIT_CONFIG_GLOBAL": DEV_NULL}

        captured: dict[str, Any] = {
            "r1": [],
            "r2": [],
            "r3": [],
            "r4": [],
            "m1": (160, []),
            "m2": (160, []),
            "m3": (160, []),
            "m4": (160, []),
            "lines": [],
            "drawer_ok": False,
            "drift_scroll_ok": False,
            "debate_xmodel_ok": False,
            "promoted_ok": False,
        }

        def slice_modal_band(screen: TerminalScreen) -> list[list[dict[str, Any]]]:
            b = find_btw_modal_bounds(screen)
            if b is None:
                return screen.slice_rows(0, screen.rows)
            r0 = max(0, b[0] - 1)
            r1 = min(screen.rows, b[1] + 1)
            return screen.slice_rows(r0, r1)

        def driver(screen: TerminalScreen, send_and_drain: Any) -> None:
            # 1) Resume seeded thread first (avoids creating a random ephemeral ID) -> open Threads drawer (`/btw:list`) + Tab toggle (`[Session]` -> `[All]`)
            send_and_drain("/btw:resume Auth middleware audit\r", 0.7)
            send_and_drain("/btw:list\r", 0.7)
            send_and_drain("\t", 0.4)
            # Let the 3s transient resume toast expire so the settled persistent footer renders in the drawer screenshot too
            send_and_drain("", 2.0)
            captured["r1"] = slice_modal_band(screen)
            captured["m1"] = slice_btw_modal_cells(screen)
            t1 = "\n".join(screen.row_text(r) for r in range(screen.rows))
            captured["lines"].append(
                "[drawer] "
                + " | ".join(
                    line.strip()
                    for line in t1.splitlines()
                    if "Threads" in line
                    or "[RO]" in line
                    or "[SUB]" in line
                    or "[DEB]" in line
                )
            )
            captured["drawer_ok"] = (
                "Threads [All]" in t1
                and "Search:" in t1
                and "Auth middleware audit" in t1
                and "Refactor token parser" in t1
                and "Cache key vs fork trade-off" in t1
                and "Legacy billing review" in t1
            )

            # 2) Exit drawer back to Drifted RO thread (`[+2 sync]`, blocked `write(...) RO` pill, 55% amber cache, scrolled-up `[v Jump to latest]` + continuous scrollbar)
            send_and_drain("\x1b", 0.4)
            send_and_drain("\x1b[5~", 0.3)
            send_and_drain("\x1b[5~", 0.3)
            captured["r2"] = slice_modal_band(screen)
            captured["m2"] = slice_btw_modal_cells(screen)
            t2_rows = [screen.row_text(r) for r in range(screen.rows)]
            t2 = "\n".join(t2_rows)
            jump_row_txt = next(
                (line for line in t2_rows if "[v Jump to latest]" in line), ""
            )
            captured["lines"].append(f"[drift-scroll] {jump_row_txt.strip()}")
            captured["drift_scroll_ok"] = (
                "[+2 sync]" in t2
                and "read(src/auth.ts)" in t2
                and "write(src/auth.ts) RO" in t2
                and "55%" in t2
                and "[v Jump to latest]" in t2
                and (
                    "[v Jump to latest]│" in jump_row_txt
                    or "[v Jump to latest]┃" in jump_row_txt
                )
            )

            # 3) Multi-model Debate + Cross-model Cold Cache footer (wait 3.3s so transient toast clears and settled footer renders)
            send_and_drain("/btw:resume Cache key vs fork trade-off\r", 3.4)
            captured["r3"] = slice_modal_band(screen)
            captured["m3"] = slice_btw_modal_cells(screen)
            t3 = "\n".join(screen.row_text(r) for r in range(screen.rows))
            captured["debate_xmodel_ok"] = (
                "[DEBATE]" in t3
                and "R1 codex/gpt-6.2-astra" in t3
                and "R1 grok/grok-4.7" in t3
                and "grok/grok-4.7" in t3
                and "cold xmodel" in t3
            )

            # 4) Promoted `[SUB:...]` thread with green `sub>` prompt & settled `sub:sub9f4` footer
            send_and_drain("/btw:resume Refactor token parser\r", 3.4)
            captured["r4"] = slice_modal_band(screen)
            captured["m4"] = slice_btw_modal_cells(screen)
            t4 = "\n".join(screen.row_text(r) for r in range(screen.rows))
            captured["promoted_ok"] = (
                "[SUB:sub9f4]" in t4
                and "sub>" in t4
                and "sub:sub9f4" in t4
                and "sub9f42a" in t4
            )

            # Clean teardown
            send_and_drain("\x1b", 0.3)

        _, rc = run_pi_pty_session(
            str(ctx.repo_root),
            str(demo_repo),
            cols=160,
            rows=28,
            extra_args=[
                "--tui-mode",
                "fullscreen",
                "--no-extensions",
                "--agent-dir",
                str(adir),
                "--session",
                str(parent_sess),
            ],
            env_overrides=env,
            settle_sec=2.3,
            driver=driver,
        )

        batches = [captured["m1"], captured["m2"], captured["m3"], captured["m4"]]
        checks = audit_footer_grids(batches, ctx.wide_icons, rc)
        checks.append(audit_zero_unicode_ellipsis(batches))
        checks.extend(
            [
                {
                    "id": "btw_threads_drawer",
                    "label": "Threads drawer [All] + [RO]/[SUB]/[DEB]",
                    "ok": bool(captured["drawer_ok"]),
                    "detail": "Drawer lists all 4 threads across session/all scopes with search cursor"
                    if captured["drawer_ok"]
                    else "Missing expected drawer items or [All] scope",
                },
                {
                    "id": "btw_drift_blocked_scroll",
                    "label": "Drift [+2 sync] + RO gate + scrollbar",
                    "ok": bool(captured["drift_scroll_ok"]),
                    "detail": "Amber [+2 sync], write() RO pill, 55% cache, continuous scrollbar + [v Jump to latest]"
                    if captured["drift_scroll_ok"]
                    else "Missing drift badge, blocked RO pill, or continuous jump scrollbar",
                },
                {
                    "id": "btw_debate_xmodel",
                    "label": "Debate [DEBATE] + cold xmodel footer",
                    "ok": bool(captured["debate_xmodel_ok"]),
                    "detail": "R1 speaker headers + exception-only grok/grok-4.7 & amber `cold xmodel`"
                    if captured["debate_xmodel_ok"]
                    else "Missing debate headers or cross-model cold cache indicator",
                },
                {
                    "id": "btw_promoted_subagent",
                    "label": "Promoted [SUB:sub9f4] + green `sub>`",
                    "ok": bool(captured["promoted_ok"]),
                    "detail": "Promoted header badge, green `sub>` composer, and subagent attribution rendered"
                    if captured["promoted_ok"]
                    else "Missing promoted [SUB] header or `sub>` prompt",
                },
            ]
        )

        ctx.render_png(
            "s16_btw_threads_drift_debate.png",
            title="S16 · pi-btw Threads Drawer, Drift/RO-Gate/Scroll, Multi-Model Debate & Promoted [SUB]",
            subtitle="pi 1.8.0 --tui-mode fullscreen · 160x28 · Deterministic session & store · Every BTW mode & visual state",
            sections=[
                {
                    "label": "1) Threads Drawer (`/btw:list` + `Tab` -> `[All]`): `[RO]` / `[SUB]` / `[DEB]` + cross-session scope + focused `Search:` cursor",
                    "rows": captured["r1"],
                },
                {
                    "label": "2) Drifted RO Thread (`[+2 sync]`, `read()` + amber `write() RO` blocked pill, `55%` amber cache, scrolled up with `[v Jump to latest]` & continuous scrollbar)",
                    "rows": captured["r2"],
                },
                {
                    "label": "3) Multi-Model Debate (`[DEBATE]`, amber `R1` speaker headers, exception-only `grok/grok-4.7` & amber `cold xmodel` footer)",
                    "rows": captured["r3"],
                },
                {
                    "label": "4) Promoted Subagent Thread (`[SUB:sub9f4]`, green `sub>` steering prompt, `sub:sub9f4` footer & run attribution)",
                    "rows": captured["r4"],
                },
            ],
        )
        return {
            "footerLines": captured["lines"],
            "exitCode": rc,
            "checks": checks,
            "notes": "Deterministic pi-btw visual states: Threads drawer, drifted + blocked-RO + scrolled transcript, multi-model debate with cross-model footer, and promoted subagent mode",
        }
    finally:
        srv.close()
        shutil.rmtree(tmp, ignore_errors=True)


def _run_s17(ctx: RunContext) -> dict[str, Any]:
    """Responsive pi-btw geometry matrix: narrow (84x22) & ultra-narrow (68x20) centered modals + borderless `/btw:layout full` (140x24) and center restore."""
    tmp = Path(tempfile.mkdtemp(prefix="pi-vv-s17-"))
    srv = MockMagpieServer(make_codex_payload())
    try:
        demo_repo = build_clean_demo_repo(tmp)
        adir = make_temp_agent_dir(tmp, srv.url)
        _write_btw_mock_models(adir, srv.url, include_secondary=True)
        parent_sess = tmp / "s17_parent.jsonl"
        _write_btw_parent_session(parent_sess, str(demo_repo), "test-s17-btw", turns=2)
        _seed_btw_store(adir, "test-s17-btw", str(demo_repo))
        env = {"PI_CODING_AGENT_DIR": str(adir), "GIT_CONFIG_GLOBAL": DEV_NULL}
        common = [
            "--tui-mode",
            "fullscreen",
            "--no-extensions",
            "--agent-dir",
            str(adir),
            "--session",
            str(parent_sess),
        ]

        sections: list[dict[str, Any]] = []
        batches: list[tuple[int, list[list[dict[str, Any]]]]] = []
        lines: list[str] = []
        max_rc = 0
        narrow_ok = True
        full_mode_ok = False
        center_restore_ok = False

        # 1 & 2) Narrow (84x22) and ultra-narrow (68x20) centered modals with right-edge guide `▏`
        for cols, rows_h, label in (
            (
                84,
                22,
                "1) Narrow centered modal (`84x22`, right boundary marked by `▏` — compact margins & unobstructed bottom dock)",
            ),
            (
                68,
                20,
                "2) Ultra-narrow centered modal (`68x20`, right boundary marked by `▏` — Row 2 pills gracefully pruned & ASCII `...` truncation)",
            ),
        ):
            cap_narrow: dict[str, Any] = {
                "screen_rows": [],
                "modal": (cols, []),
                "footer": (cols, []),
                "ok": False,
            }

            def narrow_driver(
                screen: TerminalScreen,
                send_and_drain: Any,
                _c: int = cols,
                _cap: dict[str, Any] = cap_narrow,
            ) -> None:
                send_and_drain("/btw:resume Auth middleware audit\r", 1.0)
                _cap["screen_rows"] = screen.slice_rows(0, screen.rows)
                _cap["modal"] = slice_btw_modal_cells(screen)
                f0, f1 = find_footer_bounds(screen)
                _cap["footer"] = (_c, screen.slice_rows(f0, f1))
                b = find_btw_modal_bounds(screen)
                all_txt = "\n".join(screen.row_text(r) for r in range(screen.rows))
                _cap["ok"] = (
                    b is not None
                    and b[2] >= 1
                    and b[3] <= _c - 1
                    and "[+2 sync]" in all_txt
                    and "btw>" in all_txt
                )
                send_and_drain("\x1b", 0.3)

            sc_n, rc_n = run_pi_pty_session(
                str(ctx.repo_root),
                str(demo_repo),
                cols,
                rows_h,
                extra_args=common,
                env_overrides=env,
                settle_sec=2.2,
                driver=narrow_driver,
            )
            max_rc = max(max_rc, rc_n)
            narrow_ok = narrow_ok and bool(cap_narrow["ok"])
            batches.append(cap_narrow["modal"])
            batches.append(cap_narrow["footer"])
            sections.append(
                {
                    "label": label,
                    "rows": _pad_rows_with_guide(cap_narrow["screen_rows"], cols, 140),
                }
            )
            lines.append(
                f"[{cols}x{rows_h}] modal_ok={cap_narrow['ok']} top={sc_n.row_text(1)[:60]}"
            )

        # 3) Borderless fullscreen mode (`/btw:layout full` at `140x24`) + `/btw:layout center` restore check
        cap_full: dict[str, Any] = {
            "screen_rows": [],
            "modal": (140, []),
            "full_ok": False,
            "restore_ok": False,
        }

        def full_driver(screen: TerminalScreen, send_and_drain: Any) -> None:
            send_and_drain("/btw:resume Auth middleware audit\r", 0.9)
            send_and_drain("/btw:layout full\r", 0.7)
            cap_full["screen_rows"] = screen.slice_rows(0, screen.rows)
            cap_full["modal"] = (140, screen.slice_rows(0, screen.rows))
            t_full = [screen.row_text(r) for r in range(screen.rows)]
            joined_full = "\n".join(t_full)
            cap_full["full_ok"] = (
                "╭" not in joined_full
                and "╰" not in joined_full
                and "[Center]" in t_full[0]
                and "BTW [RO]" in t_full[0]
                and "btw>" in joined_full
            )
            # Verify `/btw:layout center` cleanly restores the centered rounded frame
            send_and_drain("/btw:layout center\r", 0.6)
            cap_full["restore_ok"] = find_btw_modal_bounds(screen) is not None
            send_and_drain("\x1b", 0.3)

        _, rc_f = run_pi_pty_session(
            str(ctx.repo_root),
            str(demo_repo),
            140,
            24,
            extra_args=common,
            env_overrides=env,
            settle_sec=2.2,
            driver=full_driver,
        )
        max_rc = max(max_rc, rc_f)
        full_mode_ok = bool(cap_full["full_ok"])
        center_restore_ok = bool(cap_full["restore_ok"])
        batches.append(cap_full["modal"])
        sections.append(
            {
                "label": "3) Borderless fullscreen mode (`/btw:layout full` at `140x24` — zero side `│` frames for clean Shift+drag copy, `[Center]` pill)",
                "rows": cap_full["screen_rows"],
            }
        )
        lines.append(
            f"[140x24 full] full_ok={full_mode_ok} restore_ok={center_restore_ok}"
        )

        checks = audit_footer_grids(batches, ctx.wide_icons, max_rc)
        checks.append(audit_zero_unicode_ellipsis(batches))
        checks.extend(
            [
                {
                    "id": "btw_narrow_centered",
                    "label": "Narrow 84x22 & 68x20 centered frames",
                    "ok": narrow_ok,
                    "detail": "Centered frames & pruned pills fit cleanly within 84 and 68 cols"
                    if narrow_ok
                    else "Narrow modal frame missing or overflowed",
                },
                {
                    "id": "btw_full_borderless",
                    "label": "/btw:layout full borderless + [Center]",
                    "ok": full_mode_ok,
                    "detail": "Zero ╭/╰ borders in full mode with [Center] pill on row 0"
                    if full_mode_ok
                    else "Full mode did not render borderless layout or [Center] pill",
                },
                {
                    "id": "btw_center_restore",
                    "label": "/btw:layout center restores rounded box",
                    "ok": center_restore_ok,
                    "detail": "Rounded ╭─╮╰─╯ centered frame restored cleanly from full mode"
                    if center_restore_ok
                    else "Failed to restore centered frame from full mode",
                },
            ]
        )

        ctx.render_png(
            "s17_btw_responsive_and_full.png",
            title="S17 · pi-btw Responsive Width Matrix (84x22, 68x20) & Borderless Full Mode (140x24)",
            subtitle="pi 1.8.0 --tui-mode fullscreen · Narrow responsive degradation · `/btw:layout full` edge-to-edge mode & center restore",
            sections=sections,
        )
        return {
            "footerLines": lines,
            "exitCode": max_rc,
            "checks": checks,
            "notes": "Responsive pi-btw geometry across 84x22 and 68x20 centered modals plus borderless `/btw:layout full` (140x24) and `/btw:layout center` restoration",
        }
    finally:
        srv.close()
        shutil.rmtree(tmp, ignore_errors=True)


# ---------------------------------------------------------------------------
# Scenario Registry & Smart File-Change Selection
# ---------------------------------------------------------------------------

SCENARIOS: list[ScenarioSpec] = [
    ScenarioSpec(
        "S01",
        "s01_main_baseline",
        "Main Repo Baseline (Live Magpie)",
        "Live Magpie Codex + pi-extensions repo",
        ("quota", "baseline", "layout"),
        160,
        False,
        _run_s01,
    ),
    ScenarioSpec(
        "S02",
        "s02_rich_session_active",
        "Full-Load Active Session",
        "Stratified 3-row default + high context + billing + 2 subagents",
        ("usage", "subagents", "layout"),
        180,
        False,
        _run_s02,
    ),
    ScenarioSpec(
        "S03",
        "s03_magpie_group_routing",
        "Magpie Routing Group",
        "Dynamic group/* route attribution + peers",
        ("quota",),
        160,
        False,
        _run_s03,
    ),
    ScenarioSpec(
        "S04",
        "s04_git_worktree_comparison",
        "Git Worktree Comparison",
        "Main repo vs locked local-tracking worktree",
        ("git",),
        160,
        True,
        _run_s04,
    ),
    ScenarioSpec(
        "S05",
        "s05_git_conflict_detached",
        "Git Conflict & Detached HEAD",
        "Active MERGE conflict + detached short SHA",
        ("git",),
        160,
        True,
        _run_s05,
    ),
    ScenarioSpec(
        "S06",
        "s06_thinking_levels_7",
        "All 7 Thinking Effort Levels",
        "off → minimal → low → medium → high → xhigh → max",
        ("icons", "layout"),
        140,
        True,
        _run_s06,
    ),
    ScenarioSpec(
        "S07",
        "s07_semantic_colors_quota",
        "Banked Reset & Quota Semantics",
        ">7d blue / 48h..7d amber / <=48h red + used%",
        ("quota", "colors"),
        160,
        True,
        _run_s07,
    ),
    ScenarioSpec(
        "S08",
        "s08_layout_modes",
        "Layout Modes (1 / 2 / 3 Lines)",
        "Live `/statusline mode` compact / balanced / auto",
        ("layout", "usage"),
        140,
        True,
        _run_s08,
    ),
    ScenarioSpec(
        "S09",
        "s09_responsive_widths",
        "Responsive Width Degradation",
        "160 → 120 → 88 → 64 → 52 cols zero-overflow matrix",
        ("layout", "git", "usage"),
        160,
        True,
        _run_s09,
    ),
    ScenarioSpec(
        "S10",
        "s10_subagent_task_rows",
        "Dynamic Subagent Task Rows",
        "Cap 3 + +2 overflow + urgency sort + 30s retention",
        ("subagents",),
        156,
        False,
        _run_s10,
    ),
    ScenarioSpec(
        "S11",
        "s11_subagent_schedules_alerts",
        "Schedules, Tool-Hang & Alerts",
        "Row 4+ schedule row + scheduleOrigin + hung tool + pressure pills",
        ("subagents", "schedules"),
        156,
        False,
        _run_s11,
    ),
    ScenarioSpec(
        "S12",
        "s12_ttft_fullscreen_interactive",
        "Live TTFT & Fullscreen Mouse",
        "Real SSE turn TTFT + SGR hover/click/OSC 52 direct manipulation",
        ("usage", "layout", "interactive"),
        160,
        False,
        _run_s12,
    ),
    ScenarioSpec(
        "S13",
        "s13_execution_lifecycle",
        "In-Flight Phase & Turns",
        "Live tool_exec phase, multi-turn settle, compaction & truncation badges",
        ("usage", "layout", "execution"),
        160,
        False,
        _run_s13,
    ),
    ScenarioSpec(
        "S14",
        "s14_btw_centered_modal",
        "BTW Centered Modal & Focus",
        "Clear-and-Center modal, Esc close/focus return, ambient statusline badge & draft restore",
        ("btw", "layout", "interactive"),
        160,
        False,
        _run_s14,
    ),
    ScenarioSpec(
        "S15",
        "s15_btw_live_stream_reintegration",
        "BTW Live Stream & Reintegration",
        "Real SSE streaming, read() tool pill, 80%/85% cache, `btw ready` click re-entry, /btw:copy & /btw:inject",
        ("btw", "usage", "interactive"),
        160,
        False,
        _run_s15,
    ),
    ScenarioSpec(
        "S16",
        "s16_btw_threads_drift_debate",
        "BTW Drawer, Drift, Debate & SUB",
        "Threads drawer [All], [+2 sync] drift + blocked RO tool + scrollbar, [DEBATE] cold xmodel, [SUB] mode",
        ("btw", "layout"),
        160,
        True,
        _run_s16,
    ),
    ScenarioSpec(
        "S17",
        "s17_btw_responsive_and_full",
        "BTW Responsive & Full Mode",
        "Narrow 84x22 & 68x20 centered modals + borderless `/btw:layout full` (140x24) & center restore",
        ("btw", "layout"),
        140,
        True,
        _run_s17,
    ),
]

SCENARIO_BY_ID: dict[str, ScenarioSpec] = {s.id: s for s in SCENARIOS}

FILE_TO_SCENARIOS: list[tuple[str, tuple[str, ...] | None]] = [
    ("extensions/statusline/git.ts", ("S04", "S05", "S09")),
    ("extensions/statusline/subagents.ts", ("S02", "S10", "S11", "S14", "S15")),
    ("extensions/statusline/quota/", ("S01", "S03", "S07")),
    (
        "extensions/statusline/usage.ts",
        ("S02", "S08", "S09", "S12", "S13", "S14", "S15"),
    ),
    ("extensions/btw/", ("S14", "S15", "S16", "S17")),
    ("extensions/shared/", None),
    # Core layout / icons / format / config / types / index affect the entire matrix (None = ALL)
    ("extensions/statusline/layout.ts", None),
    ("extensions/statusline/icons.ts", None),
    ("extensions/statusline/format.ts", None),
    ("extensions/statusline/config.ts", None),
    ("extensions/statusline/types.ts", None),
    ("extensions/statusline/index.ts", None),
]


def select_scenarios_for_files(
    changed_files: list[str],
) -> tuple[list[ScenarioSpec], str]:
    """Map changed repo-relative paths to the minimal affected scenario set."""
    if not changed_files:
        return list(SCENARIOS), "all scenarios (no changed extension files detected)"
    selected_ids: set[str] = set()
    matched_any = False
    for f in changed_files:
        norm = f.replace("\\", "/")
        for prefix, ids in FILE_TO_SCENARIOS:
            if norm == prefix or norm.startswith(prefix):
                matched_any = True
                if ids is None:
                    return list(SCENARIOS), f"all scenarios (core file changed: {norm})"
                selected_ids.update(ids)
    if not matched_any:
        return list(SCENARIOS), "all scenarios (no extension module filter matched)"
    ordered = [s for s in SCENARIOS if s.id in selected_ids]
    return ordered, f"affected scenarios ({', '.join(s.id for s in ordered)})"
