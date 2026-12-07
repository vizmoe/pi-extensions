"""
Generate a self-contained interactive HTML visual verification gallery (`index.html`)
and a synced GitHub-flavored Markdown report (`report.md`).
"""

from __future__ import annotations

import html
import json
from typing import Any


def _format_diff_cell(result: dict[str, Any], baseline_updated: bool) -> str:
    diff = result.get("diff")
    if not diff:
        return "baseline seeded" if baseline_updated else "no baseline"
    if diff["changedPixels"] == 0:
        return "0.00% (identical)"
    tag = " *(live)*" if not result["deterministic"] else ""
    return f"{diff['diffPercent']:.2f}%{tag}"


def _render_scenario_section(result: dict[str, Any]) -> list[str]:
    section: list[str] = [
        "---",
        "",
        f"## {result['id']} · {result['title']} (`{result['cols']} cols`)",
        "",
        f"{result['subtitle']} — {result['notes']}",
        "",
        f"![{result['id']} {result['title']}]({result['image']})",
        "",
    ]
    diff = result.get("diff")
    if diff and diff.get("diffImage"):
        section.extend(
            [
                f"<details><summary>Pixel Diff vs Baseline ({diff['diffPercent']:.2f}% · {diff['changedPixels']} px)</summary>",
                "",
                f"![{result['id']} Diff]({diff['diffImage']})",
                "",
                "</details>",
                "",
            ]
        )
    checks_str = " · ".join(
        f"{'PASS' if c['ok'] else 'FAIL'} {c['label']} ({c['detail']})"
        for c in result["checks"]
    )
    section.append(f"- **Audits**: {checks_str}")
    if result.get("footerLines"):
        section.extend(
            [
                "<details><summary>Captured Footer Text</summary>",
                "",
                "```text",
                *result["footerLines"],
                "```",
                "</details>",
            ]
        )
    section.append("")
    return section


def render_markdown_report(
    run_meta: dict[str, Any], results: list[dict[str, Any]]
) -> str:
    passed = sum(1 for r in results if r["passed"])
    failed = len(results) - passed
    changed = sum(
        1 for r in results if (r.get("diff") or {}).get("changedPixels", 0) > 0
    )
    dirty_tag = " (dirty)" if run_meta["gitDirty"] else ""
    baseline_updated = bool(run_meta.get("baselineUpdated"))

    lines: list[str] = [
        "# Pi Extensions Visual Verification Report",
        "",
        f"- **Timestamp**: `{run_meta['timestamp']}`",
        f"- **Branch / Commit**: `{run_meta['gitBranch']}` @ `{run_meta['gitSha']}`{dirty_tag}",
        f"- **Pi Version**: `{run_meta['piVersion']}`",
        f"- **Font**: `{run_meta['fontName']} {run_meta['fontSize']:g}pt` (2x Retina CoreText)",
        f"- **Selection**: {run_meta['selectionReason']}",
        f"- **Summary**: **{passed}/{len(results)} passed**, {failed} failed, {changed} pixel-changed vs baseline ({run_meta['durationSec']:.1f}s)",
        "- **Interactive Gallery**: [index.html](index.html)",
        "",
        "| ID | Scenario | Width | Audits | Diff vs Baseline | Time |",
        "|---|---|---:|---|---:|---:|",
    ]

    for r in results:
        audit_badge = "PASS" if r["passed"] else "FAIL"
        diff_str = _format_diff_cell(r, baseline_updated)
        lines.append(
            f"| `{r['id']}` | {r['title']} | {r['cols']} | **{audit_badge}** | {diff_str} | {r['durationSec']:.1f}s |"
        )

    lines.append("")

    for r in results:
        lines.extend(_render_scenario_section(r))

    return "\n".join(lines)


def render_html_report(run_meta: dict[str, Any], results: list[dict[str, Any]]) -> str:
    passed = sum(1 for r in results if r["passed"])
    failed = len(results) - passed
    changed_det = sum(
        1
        for r in results
        if r["deterministic"] and (r.get("diff") or {}).get("changedPixels", 0) > 0
    )
    changed_any = sum(
        1 for r in results if (r.get("diff") or {}).get("changedPixels", 0) > 0
    )

    all_tags = sorted({t for r in results for t in r.get("tags", [])})
    payload_json = json.dumps(
        {"meta": run_meta, "results": results}, ensure_ascii=False
    ).replace("</", "<\\/")

    tag_buttons = "\n".join(
        f'<button class="chip" data-filter="tag:{html.escape(t)}">{html.escape(t)}</button>'
        for t in all_tags
    )

    baseline_note = (
        f"Baseline updated ({html.escape(run_meta['gitSha'])})"
        if run_meta.get("baselineUpdated")
        else (
            f"Baseline: {html.escape(run_meta['baselineSha'])}"
            if run_meta.get("baselineSha")
            else "No baseline"
        )
    )

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Pi Extensions Visual Verify · {html.escape(run_meta["gitSha"])}</title>
<style>
  :root {{
    --bg: #12100f;
    --surface: #1b1716;
    --surface-2: #221d1b;
    --border: #332c2a;
    --text: #e6e3e1;
    --muted: #9c9591;
    --dim: #736c68;
    --green: #7ec699;
    --amber: #e5a553;
    --red: #e06c75;
    --blue: #61afef;
    --accent: #c678dd;
    --mono: "Sarasa Mono SC Nerd Font", "SF Mono", ui-monospace, Menlo, monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
  }}
  * {{ box-sizing: border-box; }}
  body {{
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: var(--sans);
    line-height: 1.5;
  }}
  header {{
    position: sticky;
    top: 0;
    z-index: 20;
    background: rgba(18, 16, 15, 0.92);
    backdrop-filter: blur(12px);
    border-bottom: 1px solid var(--border);
    padding: 14px 24px;
  }}
  .header-top {{
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
  }}
  .title-wrap {{
    display: flex;
    align-items: center;
    gap: 10px;
  }}
  h1 {{
    margin: 0;
    font-size: 16px;
    font-weight: 600;
    letter-spacing: -0.01em;
  }}
  .sha {{
    font-family: var(--mono);
    font-size: 12px;
    padding: 2px 7px;
    border-radius: 6px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    color: var(--blue);
  }}
  .dirty {{
    font-family: var(--mono);
    font-size: 11px;
    color: var(--amber);
  }}
  .meta-line {{
    font-family: var(--mono);
    font-size: 11.5px;
    color: var(--muted);
    display: flex;
    flex-wrap: wrap;
    gap: 14px;
    margin-top: 6px;
  }}
  .toolbar {{
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-top: 12px;
  }}
  .stats {{
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }}
  .stat {{
    font-family: var(--mono);
    font-size: 12px;
    padding: 3px 9px;
    border-radius: 999px;
    background: var(--surface);
    border: 1px solid var(--border);
  }}
  .stat.ok {{ color: var(--green); border-color: rgba(126,198,153,0.3); }}
  .stat.fail {{ color: var(--red); border-color: rgba(224,108,117,0.4); }}
  .stat.warn {{ color: var(--amber); border-color: rgba(229,165,83,0.35); }}
  .filters {{
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }}
  .chip {{
    font-family: var(--mono);
    font-size: 11.5px;
    padding: 4px 10px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--muted);
    cursor: pointer;
    transition: all 0.12s ease;
  }}
  .chip:hover {{ color: var(--text); border-color: #504643; }}
  .chip.active {{
    background: var(--text);
    color: var(--bg);
    border-color: var(--text);
    font-weight: 600;
  }}
  main {{
    max-width: 1440px;
    margin: 0 auto;
    padding: 20px 24px 64px;
    display: flex;
    flex-direction: column;
    gap: 20px;
  }}
  .card {{
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    overflow: hidden;
  }}
  .card.failed {{
    border-color: rgba(224,108,117,0.55);
  }}
  .card-head {{
    padding: 12px 16px;
    border-bottom: 1px solid var(--border);
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    background: var(--surface-2);
  }}
  .card-title-group {{
    display: flex;
    align-items: baseline;
    gap: 10px;
    flex-wrap: wrap;
  }}
  .sid {{
    font-family: var(--mono);
    font-size: 12px;
    font-weight: 700;
    padding: 2px 7px;
    border-radius: 5px;
    background: rgba(97,175,239,0.14);
    color: var(--blue);
  }}
  .card-title {{
    font-size: 14px;
    font-weight: 600;
  }}
  .card-sub {{
    font-size: 12px;
    color: var(--muted);
  }}
  .badges {{
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    align-items: center;
  }}
  .badge {{
    font-family: var(--mono);
    font-size: 11px;
    padding: 2px 7px;
    border-radius: 5px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--muted);
  }}
  .badge.ok {{ color: var(--green); border-color: rgba(126,198,153,0.3); }}
  .badge.fail {{ color: var(--red); border-color: rgba(224,108,117,0.45); background: rgba(224,108,117,0.08); }}
  .badge.warn {{ color: var(--amber); border-color: rgba(229,165,83,0.4); }}
  .badge.live {{ color: var(--blue); border-color: rgba(97,175,239,0.3); }}
  .card-body {{
    padding: 14px 16px;
  }}
  .view-tabs {{
    display: flex;
    gap: 6px;
    margin-bottom: 10px;
    flex-wrap: wrap;
    align-items: center;
  }}
  .tab {{
    font-family: var(--mono);
    font-size: 11px;
    padding: 3px 9px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--muted);
    cursor: pointer;
  }}
  .tab.active {{
    background: var(--surface-2);
    color: var(--text);
    border-color: var(--blue);
  }}
  .img-stage {{
    background: #0d0b0a;
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 10px;
    overflow-x: auto;
  }}
  .img-stage img {{
    display: block;
    max-width: 100%;
    height: auto;
    border-radius: 4px;
    cursor: zoom-in;
  }}
  .side-by-side {{
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 10px;
  }}
  .side-col label {{
    display: block;
    font-family: var(--mono);
    font-size: 11px;
    color: var(--muted);
    margin-bottom: 4px;
  }}
  .swipe-wrap {{
    position: relative;
    display: inline-block;
    max-width: 100%;
    user-select: none;
  }}
  .swipe-wrap img {{
    display: block;
    max-width: 100%;
    height: auto;
    pointer-events: none;
  }}
  .swipe-overlay {{
    position: absolute;
    inset: 0;
    overflow: hidden;
    border-right: 2px solid var(--blue);
  }}
  .swipe-controls {{
    display: flex;
    align-items: center;
    gap: 10px;
    margin-top: 8px;
    font-family: var(--mono);
    font-size: 11px;
    color: var(--muted);
  }}
  .swipe-controls input[type="range"] {{
    flex: 1;
    accent-color: var(--blue);
  }}
  .card-foot {{
    margin-top: 10px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }}
  details {{
    font-family: var(--mono);
    font-size: 11.5px;
    color: var(--muted);
  }}
  details summary {{
    cursor: pointer;
    user-select: none;
  }}
  pre {{
    margin: 8px 0 0;
    padding: 10px 12px;
    border-radius: 6px;
    background: var(--bg);
    border: 1px solid var(--border);
    color: var(--text);
    overflow-x: auto;
    font-family: var(--mono);
    font-size: 11.5px;
    line-height: 1.45;
  }}
  .lightbox {{
    position: fixed;
    inset: 0;
    z-index: 100;
    background: rgba(8, 7, 7, 0.94);
    display: none;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 24px;
  }}
  .lightbox.open {{ display: flex; }}
  .lightbox img {{
    max-width: 96vw;
    max-height: 84vh;
    border-radius: 6px;
    border: 1px solid var(--border);
  }}
  .lb-bar {{
    margin-top: 12px;
    font-family: var(--mono);
    font-size: 12px;
    color: var(--muted);
    display: flex;
    gap: 16px;
    align-items: center;
  }}
  .lb-btn {{
    background: var(--surface-2);
    border: 1px solid var(--border);
    color: var(--text);
    font-family: var(--mono);
    font-size: 12px;
    padding: 4px 10px;
    border-radius: 6px;
    cursor: pointer;
  }}
  .empty {{
    text-align: center;
    padding: 48px;
    color: var(--muted);
    font-family: var(--mono);
  }}
</style>
</head>
<body>
<header>
  <div class="header-top">
    <div class="title-wrap">
      <h1>Pi Extensions Visual Verification</h1>
      <span class="sha">{html.escape(run_meta["gitBranch"])} @ {html.escape(run_meta["gitSha"])}</span>
      {'<span class="dirty">dirty working tree</span>' if run_meta["gitDirty"] else ""}
    </div>
    <div class="meta-line">
      <span>pi {html.escape(run_meta["piVersion"])}</span>
      <span>{html.escape(run_meta["fontName"])} {run_meta["fontSize"]:g}pt @2x</span>
      <span>{baseline_note}</span>
      <span>{run_meta["durationSec"]:.1f}s</span>
      <span>{html.escape(run_meta["timestamp"])}</span>
    </div>
  </div>
  <div class="toolbar">
    <div class="stats">
      <span class="stat {"ok" if failed == 0 else "fail"}">{passed}/{len(results)} passed</span>
      {'<span class="stat fail">' + str(failed) + " failed</span>" if failed > 0 else ""}
      <span class="stat {"warn" if changed_det > 0 else "ok"}">{changed_any} changed ({changed_det} deterministic)</span>
      <span class="stat">{html.escape(run_meta["selectionReason"])}</span>
    </div>
    <div class="filters" id="filters">
      <button class="chip active" data-filter="all">All ({len(results)})</button>
      <button class="chip" data-filter="failed">Failed ({failed})</button>
      <button class="chip" data-filter="changed">Changed ({changed_any})</button>
      {tag_buttons}
    </div>
  </div>
</header>
<main id="gallery"></main>
<div class="lightbox" id="lightbox">
  <img id="lb-img" alt="Zoomed screenshot" />
  <div class="lb-bar">
    <button class="lb-btn" id="lb-prev">&larr; Prev</button>
    <span id="lb-caption"></span>
    <button class="lb-btn" id="lb-next">Next &rarr;</button>
    <button class="lb-btn" id="lb-close">Close (Esc)</button>
  </div>
</div>
<script>
const DATA = {payload_json};
const gallery = document.getElementById("gallery");
const filtersEl = document.getElementById("filters");
const lightbox = document.getElementById("lightbox");
const lbImg = document.getElementById("lb-img");
const lbCaption = document.getElementById("lb-caption");

let activeFilter = "all";
let visibleItems = [];
let lbIndex = 0;

function esc(s) {{
  return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
}}

function matchesFilter(item) {{
  if (activeFilter === "all") return true;
  if (activeFilter === "failed") return !item.passed;
  if (activeFilter === "changed") return item.diff && item.diff.changedPixels > 0;
  if (activeFilter.startsWith("tag:")) {{
    return (item.tags || []).includes(activeFilter.slice(4));
  }}
  return true;
}}

function renderStage(item, mode) {{
  if (mode === "baseline" && item.diff && item.diff.baselineImage) {{
    return `<img src="${{esc(item.diff.baselineImage)}}" data-zoom="${{esc(item.diff.baselineImage)}}" data-label="${{esc(item.id + ' Baseline')}}" />`;
  }}
  if (mode === "diff" && item.diff && item.diff.diffImage) {{
    return `<img src="${{esc(item.diff.diffImage)}}" data-zoom="${{esc(item.diff.diffImage)}}" data-label="${{esc(item.id + ' Pixel Diff')}}" />`;
  }}
  if (mode === "side" && item.diff && item.diff.baselineImage) {{
    return `<div class="side-by-side">
      <div class="side-col"><label>Baseline</label><img src="${{esc(item.diff.baselineImage)}}" data-zoom="${{esc(item.diff.baselineImage)}}" data-label="${{esc(item.id + ' Baseline')}}" /></div>
      <div class="side-col"><label>Current</label><img src="${{esc(item.image)}}" data-zoom="${{esc(item.image)}}" data-label="${{esc(item.id + ' Current')}}" /></div>
    </div>`;
  }}
  if (mode === "swipe" && item.diff && item.diff.baselineImage) {{
    return `<div class="swipe-wrap">
      <img src="${{esc(item.image)}}" />
      <div class="swipe-overlay" style="width:50%"><img src="${{esc(item.diff.baselineImage)}}" /></div>
    </div>
    <div class="swipe-controls"><span>Baseline</span><input type="range" min="0" max="100" value="50" class="swipe-range" /><span>Current</span></div>`;
  }}
  return `<img src="${{esc(item.image)}}" data-zoom="${{esc(item.image)}}" data-label="${{esc(item.id + ' · ' + item.title)}}" />`;
}}

function renderGallery() {{
  visibleItems = DATA.results.filter(matchesFilter);
  if (visibleItems.length === 0) {{
    gallery.innerHTML = '<div class="empty">No scenarios match this filter.</div>';
    return;
  }}
  gallery.innerHTML = visibleItems.map((item, idx) => {{
    const checkBadges = (item.checks || []).map(c =>
      `<span class="badge ${{c.ok ? 'ok' : 'fail'}}" title="${{esc(c.detail)}}">${{c.ok ? '✓' : '✕'}} ${{esc(c.label)}}</span>`
    ).join("");

    let diffBadge = "";
    if (item.diff) {{
      if (item.diff.changedPixels === 0) {{
        diffBadge = `<span class="badge ok">Δ 0.00%</span>`;
      }} else if (!item.deterministic) {{
        diffBadge = `<span class="badge live" title="Live clock / gateway data">Δ ${{item.diff.diffPercent.toFixed(2)}}% live</span>`;
      }} else {{
        diffBadge = `<span class="badge warn">Δ ${{item.diff.diffPercent.toFixed(2)}}% (${{item.diff.changedPixels}} px)</span>`;
      }}
    }} else if (DATA.meta.baselineUpdated) {{
      diffBadge = `<span class="badge live">baseline seeded</span>`;
    }}

    const hasBase = item.diff && item.diff.baselineImage;
    const hasDiffImg = item.diff && item.diff.diffImage;
    const tabs = hasBase ? `<div class="view-tabs" data-idx="${{idx}}">
      <button class="tab active" data-mode="current">Current</button>
      <button class="tab" data-mode="baseline">Baseline</button>
      <button class="tab" data-mode="side">Side-by-Side</button>
      <button class="tab" data-mode="swipe">Swipe</button>
      ${{hasDiffImg ? '<button class="tab" data-mode="diff">Pixel Diff</button>' : ''}}
    </div>` : "";

    const linesText = (item.footerLines || []).join("\\n");
    const auditsDetail = (item.checks || []).map(c => `${{c.ok ? 'PASS' : 'FAIL'}}  ${{c.label.padEnd(20)}}  ${{c.detail}}`).join("\\n");

    return `<section class="card ${{item.passed ? '' : 'failed'}}">
      <div class="card-head">
        <div class="card-title-group">
          <span class="sid">${{esc(item.id)}}</span>
          <span class="card-title">${{esc(item.title)}}</span>
          <span class="card-sub">${{esc(item.subtitle)}} · ${{item.cols}} cols · ${{item.durationSec.toFixed(1)}}s</span>
        </div>
        <div class="badges">${{checkBadges}}${{diffBadge}}</div>
      </div>
      <div class="card-body">
        ${{tabs}}
        <div class="img-stage" id="stage-${{idx}}">${{renderStage(item, "current")}}</div>
        <div class="card-foot">
          <details>
            <summary>Captured footer text &amp; audit details</summary>
            <pre>${{esc(linesText)}}</pre>
            <pre>${{esc(auditsDetail)}}</pre>
          </details>
        </div>
      </div>
    </section>`;
  }}).join("");

  document.querySelectorAll(".view-tabs").forEach(bar => {{
    bar.addEventListener("click", e => {{
      const btn = e.target.closest(".tab");
      if (!btn) return;
      const idx = Number(bar.dataset.idx);
      const mode = btn.dataset.mode;
      bar.querySelectorAll(".tab").forEach(b => b.classList.toggle("active", b === btn));
      const stage = document.getElementById("stage-" + idx);
      stage.innerHTML = renderStage(visibleItems[idx], mode);
      bindStageInteractions(stage);
    }});
  }});

  document.querySelectorAll(".img-stage").forEach(bindStageInteractions);
}}

function bindStageInteractions(stage) {{
  stage.querySelectorAll("img[data-zoom]").forEach(img => {{
    img.addEventListener("click", () => {{
      const src = img.dataset.zoom;
      const idx = visibleItems.findIndex(it => it.image === src || (it.diff && (it.diff.baselineImage === src || it.diff.diffImage === src)));
      lbIndex = idx >= 0 ? idx : 0;
      openLightbox(src, img.dataset.label || "");
    }});
  }});
  const range = stage.querySelector(".swipe-range");
  if (range) {{
    const overlay = stage.querySelector(".swipe-overlay");
    range.addEventListener("input", () => {{
      overlay.style.width = range.value + "%";
    }});
  }}
}}

function openLightbox(src, caption) {{
  lbImg.src = src;
  lbCaption.textContent = caption;
  lightbox.classList.add("open");
}}
function closeLightbox() {{ lightbox.classList.remove("open"); }}
function stepLightbox(delta) {{
  if (visibleItems.length === 0) return;
  lbIndex = (lbIndex + delta + visibleItems.length) % visibleItems.length;
  const it = visibleItems[lbIndex];
  openLightbox(it.image, `${{it.id}} · ${{it.title}}`);
}}

document.getElementById("lb-close").addEventListener("click", closeLightbox);
document.getElementById("lb-prev").addEventListener("click", () => stepLightbox(-1));
document.getElementById("lb-next").addEventListener("click", () => stepLightbox(1));
lightbox.addEventListener("click", e => {{ if (e.target === lightbox) closeLightbox(); }});
document.addEventListener("keydown", e => {{
  if (!lightbox.classList.contains("open")) return;
  if (e.key === "Escape") closeLightbox();
  if (e.key === "ArrowLeft") stepLightbox(-1);
  if (e.key === "ArrowRight") stepLightbox(1);
}});

filtersEl.addEventListener("click", e => {{
  const btn = e.target.closest(".chip");
  if (!btn) return;
  activeFilter = btn.dataset.filter;
  filtersEl.querySelectorAll(".chip").forEach(b => b.classList.toggle("active", b === btn));
  renderGallery();
}});

renderGallery();
</script>
</body>
</html>
"""
