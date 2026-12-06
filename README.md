# pi-extensions

Minimalist, zero-subprocess, responsive multi-line statusline extension for [Pi coding agent](https://pi.dev) (`@earendil-works/pi-coding-agent` v1.8+).

## Features

- **Model & Thinking Effort**: Active model (smart Magpie `vendor/model` display) with Pi native `thinking*` themed effort badge (`off` → `max`).
- **Context Window**: Dynamic severity color (`<60%` / `60–79%` / `≥80%`), micro progress bar, percentage, and `used/window` token readout.
- **Native Quota & Reset Countdown**:
  - **Magpie native support**: Reads live quotas over Magpie's local gateway `GET /v1/magpie/quotas` with automatic `~/.config/magpie/quotas.json` + `served.json` fallback, `fs.watch` instant updates, multi-pool filtering (`agy-cli` / `antigravity`), and `group/*` last-served routing attribution.
  - **Pi built-in providers**: Direct in-process HTTP fetch using Pi's `ModelRegistry` auth for `openai-codex`, `anthropic` (OAuth), `github-copilot`, `opencode-go`, `kimi-coding`, `zai`, `zai-coding-cn`, `minimax`, `minimax-cn`, `xai` (OAuth), `deepseek`, `openrouter`, `moonshotai`, `moonshotai-cn`, `mistral`, `vercel-ai-gateway`, `command-code`, and `baseten`, backed by a cross-process shared cache + singleflight fetch lease and DECSET 1004 focus-in revalidation (`stale-while-revalidate`).
  - Live auto-ticking reset countdown (`4d13h`, `3h15m`, `42m`) that triggers an automatic refresh when a window expires.
- **Output Rate (`tokens_per_second`)**: Average output tokens/sec of the latest completed assistant response using Pi 1.8's monotonic `AssistantMessage.durationMs` (with live `performance.now()` fallback).
- **Last Round & Session Total**: Branch-aware last-round tokens (input/output/cache), cost, and critical-path execution duration (plus LLM inference breakdown in `/statusline info`), alongside cumulative session spend matching Pi 1.8's full session accounting (`assistant`, `toolResult`, `usage`, `compaction`, `branch_summary`).
- **Zero-Subprocess Git Status**: Pure TypeScript `.git` reader — parses `.git/HEAD`, worktree `.git` pointers, packed/loose refs, binary `.git/index` (v2/v3/v4, SHA-1/SHA-256), loose & packfile v2 objects, `.gitignore` rules, staged/unstaged/untracked/conflicted counts, ahead/behind, and rebase/merge state with `fs.watch` auto-refresh. Zero `child_process` calls.
- **Subagents & Schedules**: Live per-task rows (capped at `maxVisible: 3` with total + per-state overflow rollup, zero idle clutter) via `pi-subagents` EventBus, direct `<asyncDir>` `fs.watch`, and in-process RPC reconciliation; displays heterogeneous model overrides (exception-only), scheduled-run badges (`schedules`), schedule origin markers, single-tool hang durations, and deadline/wrap-up/budget pressure alerts.
- **Minimalist Responsive Multi-Line Layout**: Colored BMP Nerd Font icons (guaranteed `visibleWidth === 1`), transparent background, 1/2/3-line modes (`auto`, `compact`, `balanced`, `detailed`), and priority-based graceful degradation (`full → compact → minimal → drop`) with zero line overflow.

## Installation

```bash
# Try for a single session
pi -e /path/to/pi-extensions

# Or install persistently as a local package
pi install /path/to/pi-extensions
```

## Slash Command

- `/statusline` — Interactive menu
- `/statusline refresh` — Force-refresh quota and git state
- `/statusline mode <auto|compact|balanced|detailed>` — Switch layout mode live
- `/statusline quota <remaining|used>` — Switch quota percentage mode live
- `/statusline toggle` — Toggle custom statusline / default footer
- `/statusline info` — Show diagnostic summary

## Configuration

Optional settings in `~/.pi/agent/settings.json` (or trusted project `.pi/settings.json`):

```json
{
  "statusline": {
    "enabled": true,
    "layout": "auto",
    "maxLines": 2,
    "showCwd": true,
    "showExtensionStatuses": true,
    "context": { "enabled": true, "showBar": false, "barWidth": 5, "showAutoCompact": true },
    "quota": {
      "enabled": true,
      "display": "remaining",
      "showBar": true,
      "barWidth": 6,
      "showResetTime": true,
      "magpieUrl": null,
      "magpieRefreshSec": 60,
      "builtinRefreshSec": 180
    },
    "tokensPerSecond": { "enabled": true },
    "lastRound": { "enabled": true, "showCache": true, "showDuration": true },
    "sessionTotal": { "enabled": true, "showTokens": true },
    "git": { "enabled": true, "showAheadBehind": true, "showUntracked": true, "showWorktree": true, "refreshSec": 15 },
    "subagents": { "enabled": true, "maxVisible": 3, "retainCompletedSec": 30, "showSchedules": true }
  }
}
```

## Visual Verification

Run real Pi 1.8.0 PTY visual regression checks rendered at 2x Retina via macOS CoreText (using your active Rex terminal font):

```bash
npm run verify:visual            # Run affected scenarios based on git diff
npm run verify:visual:all        # Run the full S01–S11 matrix in parallel
npm run verify:visual:baseline   # Refresh saved baseline images after intentional visual changes
```

Reports (interactive HTML gallery with Before/After swipe & pixel-diff viewer + synced Markdown) are written outside Git to `~/workspace/.artifacts/pi-extensions/visual-verify/latest/index.html` and `report.md`.
