# Repository Agent Guide

## Core Invariants

- Always target the latest stable release of `@earendil-works/pi-coding-agent` directly (avoid hardcoding specific Pi versions in docs or rules).
- Keep `extensions/` 100% zero-subprocess (pure Node/TypeScript APIs only; enforced by `tests/git.test.ts`).
- Keep UI typography (`pi-statusline` and `pi-btw`) uniform regular weight (zero bold SGR codes) and calibrate Nerd Font spacing via `WIDE_ICONS` / `iconGap` in `extensions/shared/icons.ts`.
- Use pure ASCII `...` for text truncation (`U+2026` overlaps adjacent characters in `Sarasa Mono SC Nerd Font`).

## Verification Gate

Run `npm run check` after every code change.

### Visual Verification (Required after `extensions/statusline/**`, `extensions/btw/**`, or `extensions/shared/**` edits)

Whenever you edit any file under `extensions/statusline/**`, `extensions/btw/**`, or `extensions/shared/**`:

1. Run `npm run verify:visual` (automatically selects affected scenarios from git diff — `S01`–`S13` for statusline, `S14`–`S17` for `pi-btw`; run `npm run verify:visual:all` after shared layout, icon, format, config, or index edits; see `python3 scripts/visual-verify/run.py --help` for flags).
2. Confirm every automated cell-grid audit passes (`Pi exit 0`, `Footer rendered`, `Zero overflow`, `Zero bold SGR`, `Wide-icon spacing`, plus scenario-specific `pi-btw` & `Zero U+2026 ellipsis` checks).
3. Visually inspect every generated PNG under `~/workspace/.artifacts/pi-extensions/visual-verify/latest/images/` (and `diffs/` when deterministic pixels changed) to verify glyph alignment, spacing, and semantic colors. Fix any visual defect before finishing.
4. When a visual change is intentional and verified, refresh the baseline with `npm run verify:visual -- --baseline` (or `npm run verify:visual:baseline` for the full suite).
5. Include clickable `file://` links to `~/workspace/.artifacts/pi-extensions/visual-verify/latest/index.html` and `~/workspace/.artifacts/pi-extensions/visual-verify/latest/report.md` in your final response.
