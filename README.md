# pi-extensions

Zero-subprocess extensions for [Pi coding agent](https://pi.dev) (`@earendil-works/pi-coding-agent` v1.9+):

1. **`statusline`** (`extensions/statusline/index.ts`): Minimalist responsive multi-line statusline with native Magpie + built-in provider quotas, TTFT/execution supervision, pure-TS `.git` reader, and `pi-subagents` + `pi-btw` unified cost attribution.
2. **`pi-btw`** (`extensions/btw/index.ts`): Prefix-sharing session fork & promotable dual-workspace sidechain (`/btw`, `/side`) with execution-boundary read-only gating, mid-execution fork surgery, tree-anchored persistence & search, `pi-subagents` promotion with worktree conflict protection, multi-model debate, and Pi fullscreen split-pane interaction.
3. **`pi-interview`** (`extensions/interview/index.ts`): Terminal-first structured elicitation tool (`interview`) supporting `single`, `multi`, `text`, `confirm`, mixed-initiative custom answers, per-question/global notes, three-action responses (`accept` / `decline` / `cancel`), RPC & non-interactive fallbacks, and optional [Glimpse](https://github.com/HazAT/glimpse) native WebView progressive enhancement.

## `pi-interview` Highlights

- **Tool-Boundary Form Elicitation & Three-Action Outcomes**: Registers `interview` (`executionMode: "sequential"`, TypeBox `parameters` + `outputSchema`, forgiving `prepareArguments`) supporting `single`, `multi`, `text`, `confirm`, and read-only `info` panels, returning explicit `accept` (validated `structuredContent` + attached `ImageContent`), `decline`, or `cancel`.
- **Rich Media & Multimodal Attachments**: Supports offline-rendered `markdown`, `code`, colored `diff`, comparison `table`, `chart` (TUI fractional bars + Glimpse/Web SVG), `mermaid` (`lovely-mermaid` Unicode diagrams in TUI + offline SVG in Glimpse/Web), local/`data:` `image`, and `<iframe sandbox="">` `html` blocks; users can paste (`Cmd+V`), drag-and-drop, or pick images in Glimpse/Web to return multimodal `ImageContent` directly to the model.
- **Tri-Surface MVU & Structured Concurrency**: Single pure Model–View–Update reducer (`extensions/interview/state.ts`) keeps Terminal-first TUI, optional floating/no-Dock [Glimpse](https://github.com/HazAT/glimpse) native WebView, and optional pure-Node loopback HTTP/SSE Web UI (`127.0.0.1` + bearer token + SSH tunnel hint) in live sync; closing Glimpse preserves drafts in TUI, while submitting or aborting on any surface atomically tears down all siblings.
- **Security & Host Coordination**: Enforces nonce-based CSP, host-side payload/MIME sanitization, loopback `Host` header rejection, `extensions/` zero direct subprocesses, OSC 7501 `blocked: { kind: "question" }` (`pi-statusline` `awaiting_input`), and shared zero-bold Nerd Font design tokens.
- **Slash Commands**: `/interview status`, `/interview resume`, `/interview glimpse <auto|on-demand|off>`, `/interview float <on|off>`, `/interview nodock <on|off>`, `/interview web <on-demand|auto|always|off>`, and `/interview demo`.

## `pi-btw` Highlights

- **Prefix Invariance & Session-Affinity Forking**: Captures the parent's `context_with_system` snapshot (`tools → system → messages`) verbatim, injects `<btw_instructions>` only at the first own BTW user turn, routes same-model `x-session-affinity` / `prompt_cache_key` to the parent session, applies tail-only **Fork Surgery** when forked mid-tool-execution, and preserves signed Anthropic `thinking` blocks for same-model while safely downgrading/stripping cross-model.
- **Execution-Boundary Read-Only Gate & Stateful Promotion**: Keeps parent tool declarations unchanged while blocking non-read-only calls (`read`, `grep`, `find`, `ls` allowed) at `tool_call`. `/btw:promote [--worktree] [--agent=worker] [goal]` hands off to `pi-subagents` via `subagents:rpc:v1:*` (`context: "fork"` on same model, automatic `worktree: true` when parent file overlap is detected) and routes follow-ups to `steer`/`resume`.
- **Tree-Anchored Lifecycle & Drift Management**: Binds threads to `(parentSessionId, anchorLeafId)` without mutating parent JSONL. Default `ephemeral`; supports `/btw:name`, `/btw:save`, `/btw:list`, `/btw:search`, `/btw:resume`, `/btw:delete`, snapshot drift/compaction/orphan badges, tail-only `/btw:sync`, `/btw:refork`, and selective `/btw:inject [last|summary|all]`.
- **Multi-Model Debate**: `/btw:debate [--models=m1,m2] [--rounds=2] [--via=direct|subagents] <topic>` distills a compact brief and runs multi-round cross-examination + synthesis across heterogeneous models.
- **Fullscreen Dual-Workspace UI (`tui.mode === "fullscreen"`)**: Right-docked resizable split pane (`split`), borderless edge-to-edge (`full`), and compact floating (`float`) layouts; `Alt+/` focus toggle; focus-decoupled wheel routing; draggable left divider; IME hardware `CURSOR_MARKER`; and unified `btw:usage:v1` statusline accounting + parent `cache_warming_decision` keepalive.

## `statusline` Features

- **Model & Thinking Effort**: Active model (smart Magpie `vendor/model` display) with Pi native `thinking*` themed effort badge (`off` → `max`).
- **Context Window**: Dynamic severity color (`<60%` / `60–79%` / `≥80%`), micro progress bar, percentage, `used/window` token readout, branch compaction cycle count (`c2`, shown only when `≥1`), and live streaming context updates during active assistant generation.
- **Native Quota & Reset Countdown**:
  - **Magpie native support**: Reads live quotas over Magpie's local gateway `GET /v1/magpie/quotas` with automatic `~/.config/magpie/quotas.json` + `served.json` fallback, `fs.watch` instant updates, multi-pool filtering (`agy-cli` / `antigravity`), and `group/*` last-served routing attribution.
  - **Pi 1.9.0 built-in providers (Hybrid Quota Telemetry)**: Exhaustive Capability Matrix across all 44 built-in hosted providers (plus `llama.cpp`), combining direct in-process Active Polling (with GitHub Copilot Enterprise & regional OpenRouter URL support) and zero-overhead Passive in-band observation (`after_provider_response` IETF `RateLimit`/`RateLimit-Policy`, `anthropic-ratelimit-*`, `x-codex-*`, `x-ratelimit-*`, plus `google-ai-ultra` & spend-cap 429 capture), backed by Partition-Key per-file atomic caching with monotonic reset-epoch guards, singleflight fetch leases, status-aware Negative Caching, per-partition Circuit Breakers, and focus-in `stale-while-revalidate`.
  - Live auto-ticking reset countdown (`4d13h`, `3h15m`, `42m`) that triggers an automatic refresh when a window expires.
- **Dedicated Telemetry, Execution Supervision & Spend Row (Auto-Collapsing)**:
  - **In-Flight Supervisory Execution (`execution`)**: While a run is active, replaces the stale `lastRound` slot in-place (zero horizontal jank) with a mutually exclusive high-level phase (`prefill`, `thinking`, `streaming`, `tool_exec`, `compacting`, `retrying`, `awaiting_input`), live 1-based agent-loop turn (`T1`, `T2`…), 1s live elapsed clock, parallel tool fan-out (`bash x2`) & `≥30s` amber hang timers, HTTP `429/5xx` retry backoff with `Retry-After` countdown, pending `steer`/`followUp` input mailbox counts, and in-flight tool error tallies.
  - **Last Round, Turns & Session Total**: Branch-aware last-round tokens (input/output/cache), cost, critical-path duration, multi-turn step count (`4t`), exception-only tool errors (`2 err`) and abnormal stop-reason badges (`trunc`, `aborted`, `err`), paired with cumulative session spend (deduplicated across parent turns, foreground/wait/slash subagents, async-notified/scheduled/RPC children via event-driven RPC `cost`, and live in-flight subagent usage) and branch user-round count (`2r`) on Row 2 Right. `/statusline info` and fullscreen right-click disclose critical-path attribution (`llm`, parallel-union `tool`, `wait`), exact Prompt Cache Hit Ratio, and parent vs. subagent spend split. Row 2 auto-collapses on fresh idle sessions.
  - **TTFT & Stall Detection**: Measures monotonic Time-to-First-Token (`turn_start` → first non-empty thinking/text/toolcall delta), tracks first visible text latency (`firstTextMs`), detects mid-stream silent stalls (`≥1s`, shown only on exception), and colors TTFT semantically (`<1.5s` green, `1.5–4s` neutral, `4–10s` amber, `≥10s` red).
  - **Output Rate (`tokens_per_second`)**: Average output tokens/sec of the latest completed assistant response using Pi 1.8's monotonic `AssistantMessage.durationMs` (with live `performance.now()` fallback).
- **Fullscreen Direct Manipulation (`tui.mode === "fullscreen"`)**: Non-focus-stealing hover underline (zero bold SGR), wheel scrolling (`thinking` effort, `quota` `%` toggle), left/right clicks with transient in-place feedback (`[copied]`, `[sync]`, `[used%]`), OSC 52 path copy (zero subprocesses), quick model/context pickers, and subagent/telemetry detail inspection.
- **Zero-Subprocess Git Status**: Pure TypeScript `.git` reader — parses `.git/HEAD`, worktree `.git` pointers, packed/loose refs, binary `.git/index` (v2/v3/v4, SHA-1/SHA-256), loose & packfile v2 objects, `.gitignore` rules, staged/unstaged/untracked/conflicted counts, ahead/behind, and rebase/merge state with `fs.watch` auto-refresh. Zero `child_process` calls.
- **Subagents & Schedules (Row 4+)**: Dedicated subagent section below the workspace row — live per-task rows (capped at `maxVisible: 3` with total + per-state overflow rollup, zero idle clutter) plus a dedicated schedule row (upcoming countdown, paused count) via `pi-subagents` EventBus, direct `<asyncDir>` `fs.watch`, and in-process RPC reconciliation; displays heterogeneous model overrides (exception-only), schedule origin markers, single-tool hang durations, and deadline/wrap-up/budget pressure alerts.
- **Minimalist Responsive Multi-Line Layout**: Colored BMP Nerd Font icons (guaranteed `visibleWidth === 1`), transparent background, stratified 3-line default (`auto` / `detailed`), dense 2-line (`balanced`), and 1-line (`compact`) modes with priority-based graceful degradation (`full → compact → minimal → drop`) and zero line overflow.

## Installation

```bash
# Install from GitHub
pi install git:github.com/vizmoe/pi-extensions

# Or try for a single session from a local checkout
pi -e /path/to/pi-extensions

# Or install persistently from a local checkout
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
    "maxLines": 3,
    "showCwd": true,
    "showExtensionStatuses": true,
    "context": { "enabled": true, "showBar": false, "barWidth": 5, "showAutoCompact": true },
    "quota": {
      "enabled": true,
      "display": "remaining",
      "showBar": true,
      "barWidth": 6,
      "showResetTime": true,
      "allowPrivateEndpoints": true,
      "showRateLimits": true,
      "magpieUrl": null,
      "magpieRefreshSec": 60,
      "builtinRefreshSec": 180
    },
    "tokensPerSecond": { "enabled": true },
    "ttft": { "enabled": true },
    "execution": { "enabled": true },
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
npm run verify:visual:all        # Run the full S01–S13 matrix in parallel
npm run verify:visual:baseline   # Refresh saved baseline images after intentional visual changes
```

Reports (interactive HTML gallery with Before/After swipe & pixel-diff viewer + synced Markdown) are written outside Git to `~/workspace/.artifacts/pi-extensions/visual-verify/latest/index.html` and `report.md`.
