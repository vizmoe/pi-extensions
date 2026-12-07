#!/usr/bin/env python3
"""
Visual verification CLI for pi-extensions (`pi-statusline` & `pi-btw`).

Launches real Pi 1.8.0 in isolated PTYs across targeted or full scenario suites,
renders 2x Retina screenshots via macOS CoreText using the user's live Rex font,
runs automated visual audits (overflow, bold SGR, wide-icon spacing), computes
native pixel diffs against the saved baseline, and writes an interactive HTML
gallery (`index.html`) + synced `report.md` under:
  ~/workspace/.artifacts/pi-extensions/visual-verify/latest/
"""

from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from datetime import datetime
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent.parent
sys.path.insert(0, str(SCRIPT_DIR))

from report import render_html_report, render_markdown_report
from scenarios import (
    SCENARIO_BY_ID,
    SCENARIOS,
    RunContext,
    ScenarioSpec,
    check_magpie_live,
    select_scenarios_for_files,
)
from terminal import detect_rex_font, load_wide_icons

DEFAULT_ARTIFACTS_ROOT = (
    Path.home() / "workspace" / ".artifacts" / "pi-extensions" / "visual-verify"
)


def ensure_renderer_binary() -> Path:
    """Compile `render_ansi_png.swift` into a cached binary in $TMPDIR when missing or stale."""
    swift_src = SCRIPT_DIR / "render_ansi_png.swift"
    cache_dir = Path(tempfile.gettempdir()) / "pi-extensions-visual-verify"
    cache_dir.mkdir(parents=True, exist_ok=True)
    bin_path = cache_dir / "render_ansi_png"

    needs_build = (
        not bin_path.exists() or bin_path.stat().st_mtime < swift_src.stat().st_mtime
    )
    if needs_build:
        print(
            "Compiling CoreText Retina renderer (render_ansi_png.swift)...", flush=True
        )
        tmp_bin = cache_dir / f"render_ansi_png.{os.getpid()}"
        subprocess.run(
            ["swiftc", "-O", str(swift_src), "-o", str(tmp_bin)],
            check=True,
        )
        os.replace(tmp_bin, bin_path)
    return bin_path


def get_git_info() -> tuple[str, str, bool, list[str]]:
    def git_out(*args: str) -> str:
        try:
            return subprocess.check_output(
                ["git", *args], cwd=REPO_ROOT, stderr=subprocess.DEVNULL, text=True
            ).strip()
        except (OSError, subprocess.SubprocessError):
            return ""

    branch = git_out("rev-parse", "--abbrev-ref", "HEAD") or "unknown"
    sha = git_out("rev-parse", "--short", "HEAD") or "uncommitted"
    porcelain = git_out("status", "--porcelain")
    dirty = bool(porcelain)

    changed: set[str] = set()
    if dirty:
        for line in porcelain.splitlines():
            if len(line) >= 4:
                path_part = line[3:].strip()
                if " -> " in path_part:
                    path_part = path_part.split(" -> ", 1)[1].strip()
                changed.add(path_part)
        for line in git_out("diff", "--name-only", "HEAD").splitlines():
            if line.strip():
                changed.add(line.strip())
    else:
        for line in git_out("diff", "--name-only", "HEAD~1", "HEAD").splitlines():
            if line.strip():
                changed.add(line.strip())

    return branch, sha, dirty, sorted(changed)


def get_pi_version() -> str:
    try:
        return subprocess.check_output(
            ["pi", "--version"], stderr=subprocess.DEVNULL, text=True
        ).strip()
    except (OSError, subprocess.SubprocessError):
        return "unknown"


def run_pixel_diff(
    renderer_bin: Path, baseline_png: Path, current_png: Path, diff_out: Path
) -> dict[str, Any]:
    out = subprocess.check_output(
        [
            str(renderer_bin),
            "--diff",
            str(baseline_png),
            str(current_png),
            str(diff_out),
        ],
        text=True,
    ).strip()
    return json.loads(out)


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(
        description="Real Pi 1.8.0 PTY visual verification & HTML/Markdown report generator.",
    )
    p.add_argument(
        "--all",
        action="store_true",
        help=f"Run all {len(SCENARIOS)} scenarios ({SCENARIOS[0].id}–{SCENARIOS[-1].id}) regardless of git diff.",
    )
    p.add_argument(
        "--scenario",
        "-s",
        type=str,
        default="",
        help="Comma-separated scenario IDs, e.g. S10,S11.",
    )
    p.add_argument(
        "--baseline",
        action="store_true",
        help="Save/update baseline images from this run.",
    )
    p.add_argument(
        "--workers",
        "-w",
        type=int,
        default=4,
        help="Parallel worker count (default: 4).",
    )
    p.add_argument(
        "--out-root",
        type=Path,
        default=DEFAULT_ARTIFACTS_ROOT,
        help="Artifact storage root outside Git.",
    )
    p.add_argument(
        "--open",
        action="store_true",
        help="Open latest/index.html in the default browser after completion.",
    )
    p.add_argument(
        "--list", action="store_true", help="List available scenarios and exit."
    )
    return p.parse_args()


def main() -> int:
    args = parse_args()

    if args.list:
        for sc in SCENARIOS:
            kind = "deterministic" if sc.deterministic else "live/clock"
            print(f"{sc.id}  {sc.title:<32}  [{', '.join(sc.tags)}] ({kind})")
        return 0

    t0 = time.monotonic()
    branch, sha, dirty, changed_files = get_git_info()
    pi_version = get_pi_version()
    font_name, font_size = detect_rex_font()
    wide_icons = load_wide_icons(REPO_ROOT)
    renderer_bin = ensure_renderer_binary()
    magpie_live = check_magpie_live()

    # Select scenarios
    if args.scenario:
        wanted = [x.strip().upper() for x in args.scenario.split(",") if x.strip()]
        invalid = [x for x in wanted if x not in SCENARIO_BY_ID]
        if invalid:
            print(
                f"Unknown scenario ID(s): {', '.join(invalid)}. Valid: {', '.join(SCENARIO_BY_ID)}",
                file=sys.stderr,
            )
            return 2
        selected: list[ScenarioSpec] = [SCENARIO_BY_ID[x] for x in wanted]
        selection_reason = f"explicit ({', '.join(wanted)})"
    elif args.all:
        selected = list(SCENARIOS)
        selection_reason = f"all {len(SCENARIOS)} scenarios (--all)"
    else:
        selected, selection_reason = select_scenarios_for_files(changed_files)

    ts_slug = datetime.now().strftime("%Y-%m-%d_%H%M%S")
    ts_human = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    out_root: Path = args.out_root
    baseline_dir = out_root / "baseline"
    baseline_img_dir = baseline_dir / "images"
    baseline_manifest_path = baseline_dir / "manifest.json"
    run_dir = out_root / "runs" / f"{ts_slug}-{sha}"
    img_dir = run_dir / "images"
    diff_dir = run_dir / "diffs"
    base_copy_dir = run_dir / "baseline"
    req_dir = Path(tempfile.mkdtemp(prefix="pi-vv-req-"))

    img_dir.mkdir(parents=True, exist_ok=True)
    diff_dir.mkdir(parents=True, exist_ok=True)

    baseline_manifest: dict[str, Any] = {}
    if baseline_manifest_path.exists():
        try:
            baseline_manifest = json.loads(
                baseline_manifest_path.read_text(encoding="utf-8")
            )
        except (OSError, json.JSONDecodeError):
            baseline_manifest = {}

    print(
        f"Visual verify: {len(selected)} scenario(s) [{selection_reason}] · "
        f"pi {pi_version} · {font_name} {font_size:g}pt · workers={args.workers}",
        flush=True,
    )

    ctx = RunContext(
        repo_root=REPO_ROOT,
        img_dir=img_dir,
        req_dir=req_dir,
        renderer_bin=renderer_bin,
        font_name=font_name,
        font_size=font_size,
        wide_icons=wide_icons,
        magpie_live=magpie_live,
    )

    def execute_one(spec: ScenarioSpec) -> dict[str, Any]:
        s_start = time.monotonic()
        raw = spec.runner(ctx)
        dur = time.monotonic() - s_start
        checks = raw["checks"]
        passed = all(c["ok"] for c in checks)
        png_name = f"{spec.slug}.png"
        curr_png = img_dir / png_name

        diff_info: dict[str, Any] | None = None
        base_png = baseline_img_dir / png_name
        if base_png.exists() and curr_png.exists():
            base_copy_dir.mkdir(parents=True, exist_ok=True)
            shutil.copy2(base_png, base_copy_dir / png_name)
            diff_png = diff_dir / f"{spec.slug}_diff.png"
            metrics = run_pixel_diff(renderer_bin, base_png, curr_png, diff_png)
            diff_info = {
                **metrics,
                "baselineImage": f"baseline/{png_name}",
                "diffImage": f"diffs/{spec.slug}_diff.png"
                if metrics.get("diffImageWritten")
                else None,
            }

        status_icon = "PASS" if passed else "FAIL"
        diff_note = ""
        if diff_info:
            diff_note = f"  diff={diff_info['diffPercent']:.2f}%"
        print(
            f"  [{status_icon}] {spec.id} {spec.title:<32} ({dur:.1f}s){diff_note}",
            flush=True,
        )

        return {
            "id": spec.id,
            "slug": spec.slug,
            "title": spec.title,
            "subtitle": spec.subtitle,
            "tags": list(spec.tags),
            "cols": spec.cols,
            "deterministic": spec.deterministic,
            "image": f"images/{png_name}",
            "exitCode": raw["exitCode"],
            "footerLines": raw["footerLines"],
            "checks": checks,
            "passed": passed,
            "notes": raw["notes"],
            "durationSec": dur,
            "diff": diff_info,
        }

    results_by_id: dict[str, dict[str, Any]] = {}
    try:
        workers = max(1, min(args.workers, len(selected)))
        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            futs = {pool.submit(execute_one, spec): spec.id for spec in selected}
            for fut in concurrent.futures.as_completed(futs):
                res = fut.result()
                results_by_id[res["id"]] = res
    finally:
        shutil.rmtree(req_dir, ignore_errors=True)

    ordered_results = [results_by_id[s.id] for s in selected]
    total_dur = time.monotonic() - t0

    # Auto-seed missing baselines on first run, or update all captured baselines explicitly on `--baseline`
    baseline_img_dir.mkdir(parents=True, exist_ok=True)
    seeded_count = 0
    for r in ordered_results:
        src = run_dir / r["image"]
        dst = baseline_img_dir / Path(r["image"]).name
        if src.exists() and (args.baseline or not dst.exists()):
            shutil.copy2(src, dst)
            seeded_count += 1
    baseline_updated = seeded_count > 0
    if baseline_updated:
        manifest = {
            "updatedAt": ts_human,
            "gitBranch": branch,
            "gitSha": sha,
            "piVersion": pi_version,
            "fontName": font_name,
            "fontSize": font_size,
            "scenarios": sorted(p.stem for p in baseline_img_dir.glob("*.png")),
        }
        baseline_manifest_path.write_text(
            json.dumps(manifest, indent=2), encoding="utf-8"
        )

    run_meta: dict[str, Any] = {
        "timestamp": ts_human,
        "gitBranch": branch,
        "gitSha": sha,
        "gitDirty": dirty,
        "piVersion": pi_version,
        "fontName": font_name,
        "fontSize": font_size,
        "selectionReason": selection_reason,
        "durationSec": total_dur,
        "baselineUpdated": baseline_updated,
        "baselineSha": baseline_manifest.get("gitSha"),
    }

    (run_dir / "results.json").write_text(
        json.dumps(
            {"meta": run_meta, "results": ordered_results}, indent=2, ensure_ascii=False
        ),
        encoding="utf-8",
    )
    (run_dir / "report.md").write_text(
        render_markdown_report(run_meta, ordered_results), encoding="utf-8"
    )
    (run_dir / "index.html").write_text(
        render_html_report(run_meta, ordered_results), encoding="utf-8"
    )

    # Atomically update `latest` symlink -> `runs/<ts>-<sha>`
    latest_link = out_root / "latest"
    tmp_link = out_root / f".latest.{os.getpid()}"
    if tmp_link.is_symlink() or tmp_link.exists():
        tmp_link.unlink()
    os.symlink(Path("runs") / run_dir.name, tmp_link)
    os.replace(tmp_link, latest_link)

    passed = sum(1 for r in ordered_results if r["passed"])
    failed = len(ordered_results) - passed
    print(
        f"\nDone in {total_dur:.1f}s — {passed}/{len(ordered_results)} passed, {failed} failed."
    )
    if baseline_updated:
        action = "updated" if args.baseline else f"seeded ({seeded_count} missing)"
        print(f"Baseline {action}: {baseline_dir}")
    print(f"HTML report: file://{latest_link / 'index.html'}")
    print(f"Markdown:    file://{latest_link / 'report.md'}")

    if args.open:
        subprocess.run(["open", str(latest_link / "index.html")], check=False)

    return 0 if failed == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
