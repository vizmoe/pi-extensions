# pi-extensions

Zero-subprocess extensions for [Pi coding agent](https://pi.dev) (always targeting the latest `@earendil-works/pi-coding-agent`, Node `>=22.19.0`).

| Extension | Entrypoint | Interface | Summary |
| --- | --- | --- | --- |
| **`statusline`** | [`extensions/statusline/index.ts`](extensions/statusline/index.ts) | Footer + `/statusline` | Responsive multi-line statusline with live rainbow model shimmer, hybrid built-in & Magpie quotas, execution/TTFT supervision, pure-TS `.git` reader, and `pi-subagents` + `pi-btw` telemetry. |
| **`pi-btw`** | [`extensions/btw/index.ts`](extensions/btw/index.ts) | `/btw`, `/side`, `/btw:*` | Prefix-sharing read-only sidechain modal with mid-execution fork surgery, tree-anchored persistence, `←`/`→` thread history cycling, `pi-subagents` promotion, and multi-model debate. |
| **`pi-interview`** | [`extensions/interview/index.ts`](extensions/interview/index.ts) | `interview` tool + `/interview` | Terminal-first structured elicitation with rich offline media, multimodal image attachments, and live-synced optional [Glimpse](https://github.com/HazAT/glimpse) native WebView & loopback Web UI surfaces. |

## Install

Install from GitHub:

```bash
pi install git:github.com/vizmoe/pi-extensions
```

Or run from a local checkout:

```bash
# Single session
pi -e /path/to/pi-extensions

# Persistent install
pi install /path/to/pi-extensions
```

### Optional Companions

- **[`pi-subagents`](https://github.com/nicobailon/pi-subagents)** (`pi install npm:pi-subagents`): unlocks live subagent task/schedule rows and unified session cost attribution in `statusline`, `/btw:promote` write-capable handoffs, and `/btw:debate --via=subagents`.
- **[`glimpseui`](https://github.com/HazAT/glimpse)** (`pi install npm:glimpseui`): enables `pi-interview`'s optional floating, no-Dock OS-native WebView surface alongside the terminal UI.
- **Nerd Font**: UI glyphs use curated single-cell [Nerd Fonts](https://github.com/ryanoasis/nerd-fonts) icons calibrated in [`extensions/shared/icons.ts`](extensions/shared/icons.ts), uniform regular weight (zero bold SGR), and pure ASCII `...` truncation.

---

## `statusline`

A minimalist, zero-subprocess multi-line footer designed for high-density live observability without horizontal jitter.

### Highlights

- **Model, Rainbow Shimmer & Fast Mode**: Active model name rendered with a live Pi Radius-style smoothstep sRGB rainbow shimmer (`20 fps`, auto-paused on focus loss), smart `provider/model` disambiguation, Pi native `thinking*` badges across all 7 levels (`off` -> `max`), and a Fast Mode toggle/indicator for supported OpenAI Responses / Codex / Magpie models.
- **Context Window**: Dynamic severity coloring (`<60%` / `60-79%` / `>=80%`), optional micro progress bar, percentage, `used/window` token readout, branch compaction cycle count (`c2`, shown when `>=1`), and O(1) live streaming context overlays during generation.
- **Hybrid Quota Telemetry & Reset Countdowns**:
  - **Built-in Pi providers**: Covers every built-in hosted provider shipped with Pi plus the local `llama.cpp` router, combining in-process active polling (including GitHub Copilot Enterprise and regional OpenRouter URLs) with zero-overhead passive in-band capture (`after_provider_response` IETF `RateLimit`/`RateLimit-Policy`, `anthropic-ratelimit-*`, `x-codex-*`, `x-ratelimit-*`, and 429 reset/spend-cap windows).
  - **Optional Magpie local gateway**: Reads live quotas from `GET /v1/magpie/quotas` with automatic `~/.config/magpie/quotas.json` + `served.json` fallback, `fs.watch` updates, multi-pool filtering, and `group/*` last-served routing attribution.
  - **Cross-process coherence**: Partition-keyed atomic cache with transactional lock files, monotonic reset-epoch guards, token-owned singleflight fetch leases, status-aware negative caching, per-partition half-open circuit breakers, focus-in `stale-while-revalidate`, and auto-ticking reset countdowns.
- **Execution Supervision, Telemetry & Spend (Auto-Collapsing Row 2)**:
  - **In-flight execution**: Replaces the idle last-round slot in-place with mutually exclusive phase tracking (`prefill`, `thinking`, `streaming`, `tool_exec`, `compacting`, `retrying`, `awaiting_input`), 1-based agent-loop turn (`T1`, `T2`...), live elapsed clock, parallel tool fan-out (`bash x2`), `>=30s` amber hang timers, HTTP `429/5xx` retry backoff countdowns, pending `steer`/`followUp` queue counts, and in-flight tool error tallies.
  - **TTFT, stalls & throughput**: Monotonic Time-to-First-Token (`<1.5s` green, `1.5-4s` neutral, `4-10s` amber, `>=10s` red), mid-stream silent stall alerts (`>=1s`), and output rate (`tok/s`) using monotonic `AssistantMessage.durationMs`.
  - **Branch-aware spend & subscription estimation**: Deduplicates cumulative session cost across parent turns, foreground/slash/async/scheduled `pi-subagents`, and `pi-btw` (`btw:ledger:v1:*`). Automatically estimates API-equivalent value (`~` prefix) for zero-priced subscription catalogs from `@earendil-works/pi-ai` built-in catalogs (no hand-maintained price tables) and hides empty `$0` aborted turns. `/statusline info` and fullscreen right-click disclose critical-path attribution (`llm`, parallel-union `tool`, `wait`), Prompt Cache Hit Ratio, and parent/subagent/BTW spend breakdown.
- **Pure-TypeScript Git Status**: Direct `.git` reader parsing `HEAD`, worktree `.git` pointers, packed/loose refs, binary `.git/index` (v2/v3/v4, SHA-1/SHA-256), loose and packfile v2 objects, `.gitignore` rules, nanosecond/racy-git stat checks, streaming large-file hashing, staged/unstaged/untracked/conflicted counts, explicit scan-accuracy degradation badges (`~?` when large-file or scan-budget limits hit), bidirectional commit-walk ahead/behind with commit-header LRU caching, and rebase/merge state with `fs.watch` auto-refresh.
- **Subagents & Schedules (Row 4+)**: Live per-task rows (capped at `maxVisible: 3` with per-state overflow rollup), elastic tool-argument expansion across spare terminal width, canonical deduplication across `status.json`, `events.jsonl`, `subagent:child-status`, and RPC `asyncSnapshot`, heterogeneous model override tags, tool-hang & budget-pressure alerts, and a dedicated upcoming schedule row.
- **Responsive Layout & Fullscreen Direct Manipulation**: Stratified 3-line default (`auto` / `detailed`), 2-line (`balanced`), and 1-line (`compact`) modes with priority degradation (`full -> compact -> minimal -> drop`) and zero overflow. In Pi fullscreen mode (`tui.mode === "fullscreen"`), supports non-focus-stealing hover underlines, wheel scrolling (`thinking`, `fast_mode`, `quota %`), left/right click inspection and ambient `btw` modal re-entry (`btw:open:v1`), and zero-subprocess OSC 52 path copy.

### Commands

| Command | Action |
| --- | --- |
| `/statusline` | Open interactive configuration menu |
| `/statusline refresh` | Force-refresh quota, git, and subagent state |
| `/statusline mode <auto\|compact\|balanced\|detailed>` | Switch layout mode live |
| `/statusline quota <remaining\|used>` | Switch quota percentage display live |
| `/statusline fast <on\|off\|toggle\|auto>` | Override or restore Fast Mode for the active model |
| `/statusline toggle` | Toggle between custom statusline and Pi's default footer |
| `/statusline info` | Show telemetry, quota capability, and spend diagnostics |

---

## `pi-btw`

A prefix-sharing sidechain modal (`/btw`, `/side`) for fast read-only tangent investigations, multi-model debates, and promotable handoffs without polluting the main conversation.

### Highlights

- **Prefix Invariance & Mid-Execution Fork Surgery**: Captures the parent's `context_with_system` snapshot (`tools -> system -> messages`) verbatim, injects `<btw_instructions>` only at the first BTW user turn, routes same-model `x-session-affinity` / `prompt_cache_key` to reuse the parent prompt cache, applies tail-only **Fork Surgery** when opened mid-tool-execution, and preserves signed Anthropic `thinking` blocks on same-model forks while safely downgrading/stripping cross-model.
- **Execution-Boundary Read-Only Gate & Stateful Promotion**: Preserves parent tool declarations for cache prefix invariance while blocking non-read-only tool calls at `tool_call` (`read`, `grep`, `find`, `ls` allowed by default). `/btw:promote [--worktree] [--agent=worker] [goal]` hands off to `pi-subagents` via `subagents:rpc:v1:*` (automatically enabling `worktree: true` when parent file overlap is detected) and routes follow-ups to `steer`/`resume`.
- **Tree-Anchored Persistence & Drift Management**: Binds threads to `(parentSessionId, anchorLeafId)` without mutating the parent JSONL, persisting canonical `SessionManager` entries under cross-process file locking. Defaults to `ephemeral` threads with explicit `/btw:save` / `/btw:name`, snapshot drift/compaction/orphan badges, tail-only `/btw:sync`, `/btw:refork`, and selective `/btw:inject` / `/btw:copy` (`last` | `summary` | `all`).
- **Multi-Model Debate**: `/btw:debate [--models=m1,m2] [--rounds=2] [--via=direct|subagents] <topic>` distills a compact brief and runs multi-round cross-examination and synthesis across heterogeneous models.
- **Centered Modal Sheet & Ambient Statusline Integration**: Renders as a centered modal sheet (`center`) or borderless full view (`full`) with IME hardware `CURSOR_MARKER`, `Esc`-only back-out / stream abort / close with deterministic focus return, `←`/`→` session BTW history cycling when the composer is empty, searchable threads drawer (`Tab` all-sessions scope, `Ctrl+R` rename, `Ctrl+D` delete), and branch-scoped `btw:ledger:v1:*` accounting + click-to-reopen `btw:open:v1` badges in `statusline` plus parent `cache_warming_decision` keepalive.

### Commands

| Command | Action |
| --- | --- |
| `/btw [question]` (alias `/side`) | Open or resume centered BTW sheet and optionally ask a question |
| `/btw:new [question]` | Start a fresh BTW thread anchored at the current parent leaf |
| `/btw:name <title>` / `/btw:save` | Name and/or persist the current ephemeral thread |
| `/btw:list [--all]` / `/btw:search [--all] <query>` | Browse or search threads in the modal drawer |
| `/btw:resume [id-or-name]` / `/btw:delete [id-or-name]` | Resume or delete a BTW thread without touching parent history |
| `/btw:promote [--worktree] [--agent=worker] [goal]` | Promote current read-only thread to a write-capable `pi-subagents` run |
| `/btw:debate [--models=m1,m2] [--rounds=2] [--via=direct\|subagents] <topic>` | Run multi-model cross-examination debate |
| `/btw:sync` / `/btw:refork` | Append incremental main-session updates at the tail or re-anchor fresh |
| `/btw:steer <msg>` | Steer an in-flight BTW turn immediately (or queue cleanly when idle) |
| `/btw:inject [last\|summary\|all]` / `/btw:copy [last\|summary\|all]` | Reintegrate BTW output into main editor or copy via OSC 52 |
| `/btw:model [provider/id\|reset]` / `/btw:thinking [level\|reset]` | Override BTW-only model or thinking effort (`off`..`max`) |
| `/btw:doctor [--check]` / `/btw:status` | Audit/repair persisted thread store (`schemaVersion: 2`) or inspect runtime diagnostics |
| `/btw:layout [center\|full]` / `/btw:close` | Switch sheet layout or close while preserving thread and draft |

---

## `pi-interview`

A terminal-first structured elicitation tool (`interview`) with offline rich media, multimodal attachments, and progressive desktop/browser enhancement.

### Highlights

- **Tool-Boundary Form Elicitation & Three-Action Outcomes**: Registers `interview` (`executionMode: "sequential"`, TypeBox `parameters` + `outputSchema`, forgiving `prepareArguments`) supporting `single`, `multi`, `text`, `confirm`, and read-only `info` panels, mixed-initiative custom answers, per-question/global notes, and explicit `accept` (validated `structuredContent` + attached `ImageContent`), `decline`, or `cancel` outcomes with resumable drafts.
- **Rich Offline Media & Multimodal Attachments**: Supports offline-rendered `markdown`, `code`, colored `diff`, comparison `table`, `chart` (TUI fractional bars + Glimpse/Web SVG), `mermaid` (`lovely-mermaid` Unicode diagrams in TUI + offline SVG in Glimpse/Web), local/`data:` `image`, and `<iframe sandbox="">` `html` blocks. Users can paste (`Cmd+V`), drag-and-drop, or pick images in Glimpse/Web to return multimodal `ImageContent` directly to the model.
- **Tri-Surface MVU & Structured Concurrency**: A single pure Model-View-Update reducer ([`extensions/interview/state.ts`](extensions/interview/state.ts)) keeps the terminal-first TUI, optional floating/no-Dock [Glimpse](https://github.com/HazAT/glimpse) native WebView, and optional pure-Node loopback HTTP/SSE Web UI (`127.0.0.1` + bearer token + SSH tunnel hint) in live sync with dedicated attachment uploads (`24 MiB` total budget), retry backoff, and `baseRevision` `409 Conflict` detection, plus graceful RPC dialog and non-interactive fallbacks. Closing Glimpse preserves drafts in TUI; submitting or aborting on any surface atomically disposes all siblings.
- **Security & Host Coordination**: Enforces Pi project trust (`ctx.isProjectTrusted()`) before loading project-local `glimpseui` modules, nonce-based CSP, host-side payload/MIME sanitization, strict loopback `Host` header rejection, zero direct subprocesses in `extensions/`, and OSC 7501 `blocked: { kind: "question" }` (`statusline` `awaiting_input`).

### Commands

| Command | Action |
| --- | --- |
| `/interview [status]` | Show active transport, Glimpse/Web capability, and resumable draft status |
| `/interview resume` | Reopen the last cancelled interview with its saved draft |
| `/interview glimpse <auto\|on-demand\|off>` | Set Glimpse native WebView progressive enhancement mode |
| `/interview float <on\|off>` / `/interview nodock <on\|off>` | Toggle floating window level and macOS Dock hiding |
| `/interview web <on-demand\|auto\|always\|off>` | Set pure-Node loopback HTTP/SSE browser surface mode |
| `/interview demo` | Launch a self-contained demo showcasing question types and rich media |

---

## Configuration

All three extensions read optional configuration from `~/.pi/agent/settings.json` (under `"statusline"`, `"btw"`, and `"interview"`) and—when trusted by Pi—project-level `.pi/settings.json`. `pi-btw` and `pi-interview` also support standalone `~/.pi/agent/pi-btw.json` and `~/.pi/agent/pi-interview.json`.

Supported environment overrides:
- `PI_CACHE_RETENTION=long` — extends `btw.parentCacheTtlMs` to at least 1 hour.
- `PI_INTERVIEW_GLIMPSE`, `PI_INTERVIEW_WEB`, `PI_INTERVIEW_GLIMPSE_FLOATING`, `PI_INTERVIEW_GLIMPSE_NO_DOCK`, `PI_INTERVIEW_PRESEED` (JSON).

<details>
<summary>Default <code>statusline</code> configuration (<code>extensions/statusline/config.ts</code>)</summary>

```json
{
  "statusline": {
    "enabled": true,
    "layout": "auto",
    "maxLines": 3,
    "showCwd": true,
    "showExtensionStatuses": true,
    "context": { "enabled": true, "showBar": false, "barWidth": 5 },
    "fastMode": { "enabled": true },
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

</details>

<details>
<summary>Default <code>btw</code> configuration (<code>extensions/btw/config.ts</code>)</summary>

```json
{
  "btw": {
    "enabled": true,
    "defaultLayout": "center",
    "readonlyTools": ["read", "grep", "find", "ls"],
    "defaultPromoteAgent": "worker",
    "autoWorktreeOnOverlap": true,
    "keepParentCacheWarm": true,
    "parentCacheTtlMs": 300000,
    "childCacheRetention": "short",
    "persistEphemeral": false,
    "ephemeralMaxAgeMs": 86400000,
    "debateDefaultRounds": 2,
    "debateDefaultModels": [],
    "debateTransport": "auto"
  }
}
```

</details>

<details>
<summary>Default <code>interview</code> configuration (<code>extensions/interview/config.ts</code>)</summary>

```json
{
  "interview": {
    "enabled": true,
    "glimpse": "auto",
    "glimpseWidth": 760,
    "glimpseHeight": 660,
    "glimpseFloating": true,
    "glimpseNoDock": true,
    "glimpseFrameless": false,
    "web": "on-demand",
    "webPort": 8377,
    "preselectRecommended": false,
    "noninteractivePolicy": "unavailable",
    "emitBell": true
  }
}
```

</details>

---

## Development & Verification

Core invariants enforced by the test suite:
- **Zero direct subprocesses** anywhere under `extensions/` (verified by [`tests/git.test.ts`](tests/git.test.ts)).
- **Uniform regular typography** (zero bold SGR codes), calibrated Nerd Font spacing (`WIDE_ICONS` / `iconGap`), and pure ASCII `...` truncation.

```bash
npm run check                    # Biome + Ruff format/lint, TypeScript typecheck, and unit tests
npm run quota:contract           # Verify built-in provider quota contracts against fixtures
npm run bench                    # Interleaved 1x/10x/100x scaling benchmark (usage, git, BTW viewport)
npm run secrets:scan             # Gitleaks working-tree and git-history secret scan
```

### Visual Regression Suite (macOS)

Runs real Pi PTY captures across scenarios `S01`-`S17` (`S01`-`S13` for `statusline`, `S14`-`S17` for `pi-btw`), rendered at 2x Retina via macOS CoreText with automated cell-grid audits (zero overflow, zero bold SGR, wide-icon spacing, zero `U+2026` ellipsis) and pixel-diff reports:

```bash
npm run verify:visual            # Run affected scenarios based on git diff
npm run verify:visual:all        # Run the full S01-S17 matrix in parallel
npm run verify:visual:baseline   # Refresh saved baselines after intentional visual changes
```

Interactive HTML galleries (`index.html`, with Before/After swipe & pixel-diff viewer) and Markdown summaries (`report.md`) are written outside Git to `~/workspace/.artifacts/pi-extensions/visual-verify/latest/`.

---

## Credits

Built on the Pi ecosystem and inspired by the work of its community:

### Core Platform & Libraries

- **[Pi (`earendil-works/pi`)](https://github.com/earendil-works/pi)** ([pi.dev](https://pi.dev)) by Mario Zechner / [Earendil Works](https://github.com/earendil-works) — The coding agent CLI, unified LLM SDK (`@earendil-works/pi-ai`), agent runtime, and TUI (`@earendil-works/pi-tui`) targeted by all three extensions, including the built-in provider catalogs used for quota telemetry and subscription cost estimation, as well as the Radius-style rainbow model shimmer algorithm.
- **[`glimpse`](https://github.com/HazAT/glimpse)** (`glimpseui`) by [Daniel Griesser (`@HazAT`)](https://github.com/HazAT) — Cross-platform OS-native WebView micro-UI powering `pi-interview`'s optional floating / no-Dock progressive enhancement surface.
- **[`lovely-mermaid`](https://github.com/xl0/lovely-mermaid)** by [Alexey Zaytsev (`@xl0`)](https://github.com/xl0) — Unicode box-drawing Mermaid renderer (bundled with Pi) used by `pi-interview` for offline terminal diagrams.
- **[Nerd Fonts](https://github.com/ryanoasis/nerd-fonts)** by [Ryan L McIntyre (`@ryanoasis`)](https://github.com/ryanoasis) — Iconic glyph collections calibrated in [`extensions/shared/icons.ts`](extensions/shared/icons.ts) for single-cell terminal alignment.

### Pi Ecosystem Integrations & Inspirations

- **[`pi-subagents`](https://github.com/nicobailon/pi-subagents)** by [Nico Bailon (`@nicobailon`)](https://github.com/nicobailon) — Subagent delegation and scheduled workflow extension integrated directly by `statusline` (live task/schedule rows, RPC/`fs.watch` reconciliation, unified cost attribution) and `pi-btw` (`/btw:promote` worktree-aware handoff and `/btw:debate --via=subagents`).
- **[`pi-powerline-footer`](https://github.com/nicobailon/pi-powerline-footer)** by [Nico Bailon (`@nicobailon`)](https://github.com/nicobailon) — Pioneering custom footer extension that inspired statusline layout and workspace telemetry patterns in Pi.
- **[`narumiruna/pi-extensions`](https://github.com/narumiruna/pi-extensions)** (`@narumitw/pi-statusline` & `@narumitw/pi-usage`) by [`@narumiruna`](https://github.com/narumiruna) — Pi statusline and provider usage/quota/Fast Mode extensions that inspired built-in provider quota tracking and reset countdowns.
- **[`pi-btw`](https://github.com/dbachelder/pi-btw)** by [Dan Bachelder (`@dbachelder`)](https://github.com/dbachelder) — The original Pi `/btw` side-conversation extension that pioneered parallel sidechain questioning in Pi.
- **[`pi-interview-tool`](https://github.com/nicobailon/pi-interview-tool)** by [Nico Bailon (`@nicobailon`)](https://github.com/nicobailon) — Interactive form elicitation extension for Pi with keyboard navigation, themes, and image attachments that inspired `pi-interview`.
- **[`rpiv-mono`](https://github.com/juicesharp/rpiv-mono)** (`@juicesharp/rpiv-ask-user-question`) by [`@juicesharp`](https://github.com/juicesharp) — Structured questionnaire extension with typed options that informed `pi-interview`'s tool-boundary elicitation ergonomics.

## License

MIT — see [`package.json`](package.json).
