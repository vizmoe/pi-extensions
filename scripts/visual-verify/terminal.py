"""
Real Pi 1.8.0 PTY runner, faithful VT100/24-bit TerminalScreen emulator,
Rex font auto-detection, deterministic local MockMagpieServer, and cell-grid visual audits.
"""

from __future__ import annotations

import fcntl
import http.server
import json
import os
import pty
import re
import select
import signal
import socketserver
import struct
import subprocess
import termios
import threading
import time
import unicodedata
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any

# ---------------------------------------------------------------------------
# VT100 / xterm-256color / 24-bit Truecolor Terminal Screen Emulator
# ---------------------------------------------------------------------------

ANSI_16: list[list[int]] = [
    [30, 30, 34],  # 0 black
    [224, 108, 117],  # 1 red
    [152, 195, 121],  # 2 green
    [229, 192, 123],  # 3 yellow
    [97, 175, 239],  # 4 blue
    [198, 120, 221],  # 5 magenta
    [86, 182, 194],  # 6 cyan
    [200, 204, 212],  # 7 white
    [92, 99, 112],  # 8 bright black
    [244, 127, 134],  # 9 bright red
    [172, 218, 141],  # 10 bright green
    [245, 210, 138],  # 11 bright yellow
    [125, 194, 250],  # 12 bright blue
    [216, 146, 238],  # 13 bright magenta
    [110, 204, 216],  # 14 bright cyan
    [242, 244, 248],  # 15 bright white
]


def xterm256_rgb(n: int) -> list[int]:
    if n < 0:
        return ANSI_16[0]
    if n < 16:
        return ANSI_16[n]
    if n < 232:
        n -= 16
        r = n // 36
        g = (n // 6) % 6
        b = n % 6
        levels = [0, 95, 135, 175, 215, 255]
        return [levels[r], levels[g], levels[b]]
    gray = 8 + (n - 232) * 10
    return [gray, gray, gray]


@dataclass
class Cell:
    ch: str = " "
    fg: list[int] | None = None
    bg: list[int] | None = None
    bold: bool = False
    dim: bool = False
    italic: bool = False
    underline: bool = False
    inverse: bool = False

    def to_dict(self) -> dict[str, Any]:
        fg = self.fg
        bg = self.bg
        if self.inverse:
            fg, bg = (bg or [20, 17, 16]), (fg or [226, 226, 228])
        d: dict[str, Any] = {"ch": self.ch}
        if fg is not None:
            d["fg"] = fg
        if bg is not None:
            d["bg"] = bg
        if self.bold:
            d["bold"] = True
        if self.dim:
            d["dim"] = True
        if self.italic:
            d["italic"] = True
        if self.underline:
            d["underline"] = True
        return d


class TerminalScreen:
    def __init__(self, cols: int, rows: int) -> None:
        self.cols = cols
        self.rows = rows
        self.grid: list[list[Cell]] = [
            [Cell() for _ in range(cols)] for _ in range(rows)
        ]
        self.cx = 0
        self.cy = 0
        self.saved_cx = 0
        self.saved_cy = 0
        self.fg: list[int] | None = None
        self.bg: list[int] | None = None
        self.bold = False
        self.dim = False
        self.italic = False
        self.underline = False
        self.inverse = False
        self.wrap_pending = False
        self.osc_events: list[str] = []

    def _blank_row(self) -> list[Cell]:
        return [Cell() for _ in range(self.cols)]

    def _scroll_up(self, n: int = 1) -> None:
        for _ in range(n):
            self.grid.pop(0)
            self.grid.append(self._blank_row())

    def _newline(self) -> None:
        self.wrap_pending = False
        if self.cy + 1 >= self.rows:
            self._scroll_up(1)
        else:
            self.cy += 1

    def _put_char(self, ch: str) -> None:
        w = 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1
        if self.wrap_pending or self.cx + w > self.cols:
            self.cx = 0
            self._newline()
        self.grid[self.cy][self.cx] = Cell(
            ch=ch,
            fg=self.fg,
            bg=self.bg,
            bold=self.bold,
            dim=self.dim,
            italic=self.italic,
            underline=self.underline,
            inverse=self.inverse,
        )
        if w == 2 and self.cx + 1 < self.cols:
            self.grid[self.cy][self.cx + 1] = Cell(ch="", fg=self.fg, bg=self.bg)
        self.cx += w
        if self.cx >= self.cols:
            self.cx = self.cols - 1
            self.wrap_pending = True

    def _apply_sgr(self, params: list[int]) -> None:
        if not params:
            params = [0]
        i = 0
        while i < len(params):
            p = params[i]
            if p == 0:
                self.fg = None
                self.bg = None
                self.bold = False
                self.dim = False
                self.italic = False
                self.underline = False
                self.inverse = False
            elif p == 1:
                self.bold = True
            elif p == 2:
                self.dim = True
            elif p == 3:
                self.italic = True
            elif p == 4:
                self.underline = True
            elif p == 7:
                self.inverse = True
            elif p == 22:
                self.bold = False
                self.dim = False
            elif p == 23:
                self.italic = False
            elif p == 24:
                self.underline = False
            elif p == 27:
                self.inverse = False
            elif 30 <= p <= 37:
                self.fg = ANSI_16[p - 30]
            elif p == 38:
                if i + 2 < len(params) and params[i + 1] == 5:
                    self.fg = xterm256_rgb(params[i + 2])
                    i += 2
                elif i + 4 < len(params) and params[i + 1] == 2:
                    self.fg = [params[i + 2], params[i + 3], params[i + 4]]
                    i += 4
            elif p == 39:
                self.fg = None
            elif 40 <= p <= 47:
                self.bg = ANSI_16[p - 40]
            elif p == 48:
                if i + 2 < len(params) and params[i + 1] == 5:
                    self.bg = xterm256_rgb(params[i + 2])
                    i += 2
                elif i + 4 < len(params) and params[i + 1] == 2:
                    self.bg = [params[i + 2], params[i + 3], params[i + 4]]
                    i += 4
            elif p == 49:
                self.bg = None
            elif 90 <= p <= 97:
                self.fg = ANSI_16[8 + (p - 90)]
            elif 100 <= p <= 107:
                self.bg = ANSI_16[8 + (p - 100)]
            i += 1

    def feed(self, text: str) -> None:
        n = len(text)
        i = 0
        while i < n:
            ch = text[i]
            if ch == "\x1b":
                if i + 1 >= n:
                    break
                nxt = text[i + 1]
                if nxt == "[":
                    j = i + 2
                    while j < n and not (0x40 <= ord(text[j]) <= 0x7E):
                        j += 1
                    if j >= n:
                        break
                    final = text[j]
                    body = text[i + 2 : j]
                    self._handle_csi(body, final)
                    i = j + 1
                    continue
                elif nxt == "]":
                    j = i + 2
                    end_body = j
                    while j < n:
                        if text[j] == "\x07":
                            end_body = j
                            j += 1
                            break
                        if text[j] == "\x1b" and j + 1 < n and text[j + 1] == "\\":
                            end_body = j
                            j += 2
                            break
                        j += 1
                    self.osc_events.append(text[i + 2 : end_body])
                    i = j
                    continue
                elif nxt in ("_", "P", "^", "X"):
                    j = i + 2
                    while j < n:
                        if text[j] == "\x1b" and j + 1 < n and text[j + 1] == "\\":
                            j += 2
                            break
                        j += 1
                    i = j
                    continue
                elif nxt == "7":
                    self.saved_cx, self.saved_cy = self.cx, self.cy
                    i += 2
                    continue
                elif nxt == "8":
                    self.cx, self.cy = self.saved_cx, self.saved_cy
                    self.wrap_pending = False
                    i += 2
                    continue
                elif nxt in ("(", ")", "*", "+"):
                    i += 3
                    continue
                else:
                    i += 2
                    continue
            elif ch == "\r":
                self.cx = 0
                self.wrap_pending = False
            elif ch == "\n":
                self._newline()
            elif ch == "\b":
                self.wrap_pending = False
                if self.cx > 0:
                    self.cx -= 1
            elif ch == "\t":
                self.wrap_pending = False
                self.cx = min(self.cols - 1, ((self.cx // 8) + 1) * 8)
            elif ord(ch) < 0x20 or ord(ch) == 0x7F:
                pass
            else:
                self._put_char(ch)
            i += 1

    def _parse_params(self, body: str) -> list[int]:
        if not body:
            return []
        clean = body.lstrip("?><=!")
        if not clean:
            return []
        out: list[int] = []
        for part in clean.split(";"):
            if ":" in part:
                subs = [int(x) if x.isdigit() else 0 for x in part.split(":")]
                out.extend(subs)
            elif part.isdigit():
                out.append(int(part))
            else:
                out.append(0)
        return out

    def _handle_csi(self, body: str, final: str) -> None:
        if body.startswith(("?", ">", "<", "=")):
            return
        params = self._parse_params(body)
        p1 = params[0] if len(params) >= 1 and params[0] > 0 else 1

        if final == "m":
            self._apply_sgr(params)
        elif final == "A":
            self.wrap_pending = False
            self.cy = max(0, self.cy - p1)
        elif final == "B":
            self.wrap_pending = False
            self.cy = min(self.rows - 1, self.cy + p1)
        elif final == "C":
            self.wrap_pending = False
            self.cx = min(self.cols - 1, self.cx + p1)
        elif final == "D":
            self.wrap_pending = False
            self.cx = max(0, self.cx - p1)
        elif final == "E":
            self.wrap_pending = False
            self.cy = min(self.rows - 1, self.cy + p1)
            self.cx = 0
        elif final == "F":
            self.wrap_pending = False
            self.cy = max(0, self.cy - p1)
            self.cx = 0
        elif final == "G":
            self.wrap_pending = False
            self.cx = max(0, min(self.cols - 1, p1 - 1))
        elif final in ("H", "f"):
            self.wrap_pending = False
            row = (params[0] if len(params) >= 1 and params[0] > 0 else 1) - 1
            col = (params[1] if len(params) >= 2 and params[1] > 0 else 1) - 1
            self.cy = max(0, min(self.rows - 1, row))
            self.cx = max(0, min(self.cols - 1, col))
        elif final == "J":
            mode = params[0] if params else 0
            if mode == 0:
                for x in range(self.cx, self.cols):
                    self.grid[self.cy][x] = Cell()
                for y in range(self.cy + 1, self.rows):
                    self.grid[y] = self._blank_row()
            elif mode == 1:
                for y in range(self.cy):
                    self.grid[y] = self._blank_row()
                for x in range(self.cx + 1):
                    self.grid[self.cy][x] = Cell()
            elif mode in (2, 3):
                self.grid = [self._blank_row() for _ in range(self.rows)]
        elif final == "K":
            mode = params[0] if params else 0
            if mode == 0:
                for x in range(self.cx, self.cols):
                    self.grid[self.cy][x] = Cell()
            elif mode == 1:
                for x in range(self.cx + 1):
                    self.grid[self.cy][x] = Cell()
            elif mode == 2:
                self.grid[self.cy] = self._blank_row()
        elif final == "d":
            self.wrap_pending = False
            self.cy = max(0, min(self.rows - 1, p1 - 1))
        elif final == "X":
            for x in range(self.cx, min(self.cols, self.cx + p1)):
                self.grid[self.cy][x] = Cell()
        elif final == "P":
            row = self.grid[self.cy]
            for _ in range(p1):
                if self.cx < self.cols:
                    row.pop(self.cx)
                    row.append(Cell())
        elif final == "@":
            row = self.grid[self.cy]
            for _ in range(p1):
                row.insert(self.cx, Cell())
                row.pop()
        elif final == "L":
            for _ in range(p1):
                self.grid.insert(self.cy, self._blank_row())
                self.grid.pop()
        elif final == "M":
            for _ in range(p1):
                self.grid.pop(self.cy)
                self.grid.append(self._blank_row())
        elif final == "s":
            self.saved_cx, self.saved_cy = self.cx, self.cy
        elif final == "u":
            self.cx, self.cy = self.saved_cx, self.saved_cy
            self.wrap_pending = False

    def row_text(self, r: int) -> str:
        return "".join(c.ch for c in self.grid[r]).rstrip()

    def non_empty_rows(self) -> list[int]:
        return [r for r in range(self.rows) if self.row_text(r).strip() != ""]

    def slice_rows(self, start: int, end: int) -> list[list[dict[str, Any]]]:
        return [[c.to_dict() for c in self.grid[r]] for r in range(start, end)]


# ---------------------------------------------------------------------------
# Live Pi 1.8.0 PTY Runner
# ---------------------------------------------------------------------------


def _has_custom_statusline(screen: TerminalScreen) -> bool:
    """Return True once Pi has entered TUI raw mode and mounted the custom statusline footer."""
    r0, r1 = find_footer_bounds(screen)
    for r in range(r0, r1):
        if "\uf2db" in screen.row_text(r):
            return True
    return False


def run_pi_pty(
    repo_root: str,
    cwd: str,
    cols: int,
    rows: int,
    extra_args: list[str] | None = None,
    env_overrides: dict[str, str] | None = None,
    commands: list[tuple[float, str]] | None = None,
    settle_sec: float = 2.6,
) -> tuple[TerminalScreen, int]:
    """Launch real Pi in a PTY and capture screen state right before Ctrl+C shutdown."""
    args = ["pi", "-e", repo_root] + (extra_args or [])
    env = dict(os.environ)
    env["TERM"] = "xterm-256color"
    env["COLORTERM"] = "truecolor"
    env.setdefault("PI_STATUSLINE_SHIMMER_PHASE_MS", "0")
    if env_overrides:
        env.update(env_overrides)
        if (
            "PI_CODING_AGENT_DIR" in env_overrides
            and "XDG_CONFIG_HOME" not in env_overrides
        ):
            isolated_xdg = Path(env_overrides["PI_CODING_AGENT_DIR"]) / "xdg"
            if isolated_xdg.exists():
                env["XDG_CONFIG_HOME"] = str(isolated_xdg)

    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(cwd)
        os.execvpe("pi", args, env)

    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    screen = TerminalScreen(cols, rows)

    def drain_for(duration: float) -> None:
        end = time.time() + duration
        buf = bytearray()
        while time.time() < end:
            r, _, _ = select.select(
                [fd], [], [], min(0.08, max(0.01, end - time.time()))
            )
            if r:
                try:
                    chunk = os.read(fd, 65536)
                    if not chunk:
                        break
                    buf.extend(chunk)
                except OSError:
                    break
        if buf:
            screen.feed(buf.decode("utf-8", errors="replace"))

    def drain_until_ready(min_wait: float, max_wait: float) -> None:
        start = time.time()
        mounted_at: float | None = None
        while True:
            drain_for(0.15)
            now = time.time()
            if mounted_at is None and _has_custom_statusline(screen):
                mounted_at = now
            elapsed = now - start
            if (
                mounted_at is not None
                and elapsed >= min_wait
                and (now - mounted_at) >= 0.55
            ):
                return
            if elapsed >= max_wait:
                return

    drain_until_ready(settle_sec, max(settle_sec + 5.5, 8.5))
    if commands:
        for wait_after, cmd in commands:
            os.write(fd, cmd.encode("utf-8"))
            drain_for(wait_after)

    try:
        os.write(fd, b"\x03\x03")
        deadline = time.time() + 1.5
        while time.time() < deadline:
            r, _, _ = select.select([fd], [], [], 0.1)
            if not r:
                wpid, status = os.waitpid(pid, os.WNOHANG)
                if wpid == pid:
                    os.close(fd)
                    return screen, os.waitstatus_to_exitcode(status)
                continue
            try:
                if not os.read(fd, 65536):
                    break
            except OSError:
                break
    except OSError:
        pass

    # Reap cleanly; escalate to SIGTERM/SIGKILL only if Pi didn't exit on Ctrl+C
    for sig in (None, signal.SIGTERM, signal.SIGKILL):
        if sig is not None:
            try:
                os.kill(pid, sig)
            except ProcessLookupError:
                pass
        deadline = time.time() + 0.8
        while time.time() < deadline:
            wpid, status = os.waitpid(pid, os.WNOHANG)
            if wpid == pid:
                os.close(fd)
                return screen, os.waitstatus_to_exitcode(status)
            time.sleep(0.04)

    _, status = os.waitpid(pid, 0)
    os.close(fd)
    return screen, os.waitstatus_to_exitcode(status)


def run_pi_pty_session(
    repo_root: str,
    cwd: str,
    cols: int,
    rows: int,
    extra_args: list[str] | None = None,
    env_overrides: dict[str, str] | None = None,
    settle_sec: float = 2.6,
    driver: Any = None,
) -> tuple[TerminalScreen, int]:
    """
    Launch real Pi in a PTY and drive an interactive sequence of writes/snapshots via `driver(screen, send_and_drain)`.
    `screen` is fed incrementally so the driver can locate exact rendered coordinates for SGR mouse events.
    """
    args = ["pi", "-e", repo_root] + (extra_args or [])
    env = dict(os.environ)
    env["TERM"] = "xterm-256color"
    env["COLORTERM"] = "truecolor"
    env.setdefault("PI_STATUSLINE_SHIMMER_PHASE_MS", "0")
    if env_overrides:
        env.update(env_overrides)
        if (
            "PI_CODING_AGENT_DIR" in env_overrides
            and "XDG_CONFIG_HOME" not in env_overrides
        ):
            isolated_xdg = Path(env_overrides["PI_CODING_AGENT_DIR"]) / "xdg"
            if isolated_xdg.exists():
                env["XDG_CONFIG_HOME"] = str(isolated_xdg)

    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(cwd)
        os.execvpe("pi", args, env)

    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    screen = TerminalScreen(cols, rows)

    def drain_for(duration: float) -> None:
        end = time.time() + duration
        buf = bytearray()
        while time.time() < end:
            r, _, _ = select.select(
                [fd], [], [], min(0.08, max(0.01, end - time.time()))
            )
            if r:
                try:
                    chunk = os.read(fd, 65536)
                    if not chunk:
                        break
                    buf.extend(chunk)
                except OSError:
                    break
        if buf:
            screen.feed(buf.decode("utf-8", errors="replace"))

    def send_and_drain(data: str, wait_sec: float) -> None:
        if data:
            os.write(fd, data.encode("utf-8"))
        drain_for(wait_sec)

    def drain_until_ready(min_wait: float, max_wait: float) -> None:
        start = time.time()
        mounted_at: float | None = None
        while True:
            drain_for(0.15)
            now = time.time()
            if mounted_at is None and _has_custom_statusline(screen):
                mounted_at = now
            elapsed = now - start
            if (
                mounted_at is not None
                and elapsed >= min_wait
                and (now - mounted_at) >= 0.55
            ):
                return
            if elapsed >= max_wait:
                return

    drain_until_ready(settle_sec, max(settle_sec + 5.5, 8.5))
    if driver is not None:
        driver(screen, send_and_drain)

    try:
        os.write(fd, b"\x03\x03")
        deadline = time.time() + 1.5
        while time.time() < deadline:
            r, _, _ = select.select([fd], [], [], 0.1)
            if not r:
                wpid, status = os.waitpid(pid, os.WNOHANG)
                if wpid == pid:
                    os.close(fd)
                    return screen, os.waitstatus_to_exitcode(status)
                continue
            try:
                if not os.read(fd, 65536):
                    break
            except OSError:
                break
    except OSError:
        pass

    for sig in (None, signal.SIGTERM, signal.SIGKILL):
        if sig is not None:
            try:
                os.kill(pid, sig)
            except ProcessLookupError:
                pass
        deadline = time.time() + 0.8
        while time.time() < deadline:
            wpid, status = os.waitpid(pid, os.WNOHANG)
            if wpid == pid:
                os.close(fd)
                return screen, os.waitstatus_to_exitcode(status)
            time.sleep(0.04)

    _, status = os.waitpid(pid, 0)
    os.close(fd)
    return screen, os.waitstatus_to_exitcode(status)


def find_footer_bounds(screen: TerminalScreen) -> tuple[int, int]:
    """Locate the statusline footer rows right below the bottom horizontal rule `───`."""
    non_empty = screen.non_empty_rows()
    if not non_empty:
        return (0, 0)
    last_rule = -1
    for r in non_empty:
        txt = screen.row_text(r)
        if txt.startswith("───") and len(txt) >= min(20, screen.cols - 4):
            last_rule = r
    if last_rule >= 0 and last_rule + 1 <= non_empty[-1]:
        return (last_rule + 1, non_empty[-1] + 1)
    return (max(0, non_empty[-1] - 1), non_empty[-1] + 1)


def find_tui_crop(screen: TerminalScreen) -> tuple[int, int]:
    non_empty = screen.non_empty_rows()
    if not non_empty:
        return (0, 1)
    return (non_empty[0], non_empty[-1] + 1)


def find_editor_and_footer_bounds(screen: TerminalScreen) -> tuple[int, int]:
    """Locate Pi's bottom input box (top `───` rule) through the last statusline footer row."""
    non_empty = screen.non_empty_rows()
    if not non_empty:
        return (0, 1)
    rules = [
        r
        for r in non_empty
        if screen.row_text(r).startswith("───")
        and len(screen.row_text(r)) >= min(20, screen.cols - 4)
    ]
    if len(rules) >= 2:
        return (rules[-2], non_empty[-1] + 1)
    if len(rules) == 1:
        return (rules[-1], non_empty[-1] + 1)
    return find_footer_bounds(screen)


def find_btw_modal_bounds(screen: TerminalScreen) -> tuple[int, int, int, int] | None:
    """Locate centered pi-btw modal `(top_row, bot_row_excl, left_col, right_col_excl)` from `╭...╮`..`╰...╯`."""
    texts = [screen.row_text(r) for r in range(screen.rows)]
    top_row = next((r for r, t in enumerate(texts) if "╭" in t and "╮" in t), -1)
    bot_row = next((r for r, t in enumerate(texts) if "╰" in t and "╯" in t), -1)
    if top_row < 0 or bot_row <= top_row:
        return None
    left_col = texts[top_row].find("╭")
    right_col = texts[top_row].find("╮")
    if left_col < 0 or right_col <= left_col:
        return None
    return (top_row, bot_row + 1, left_col, right_col + 1)


def slice_btw_modal_cells(
    screen: TerminalScreen,
) -> tuple[int, list[list[dict[str, Any]]]]:
    """Slice exact BTW modal bounding box cells (or full screen in borderless `full` mode) for clean audits."""
    bounds = find_btw_modal_bounds(screen)
    if bounds is None:
        return (screen.cols, screen.slice_rows(0, screen.rows))
    r0, r1, c0, c1 = bounds
    rows = [[screen.grid[r][c].to_dict() for c in range(c0, c1)] for r in range(r0, r1)]
    return (c1 - c0, rows)


def audit_zero_unicode_ellipsis(
    batches: list[tuple[int, list[list[dict[str, Any]]]]],
) -> dict[str, Any]:
    """Ensure pure ASCII `...` truncation with zero `U+2026` ellipsis glyphs across audited cell grids."""
    hits = 0
    for _, rows in batches:
        for row in rows:
            for cell in row:
                if cell.get("ch") == "\u2026":
                    hits += 1
    return {
        "id": "no_unicode_ellipsis",
        "label": "Zero U+2026 ellipsis",
        "ok": hits == 0,
        "detail": "pure ASCII `...` everywhere"
        if hits == 0
        else f"{hits} U+2026 cell(s) found",
    }


# ---------------------------------------------------------------------------
# Cell-Grid Visual Audits (single source of truth from icons.ts)
# ---------------------------------------------------------------------------


def load_wide_icons(repo_root: Path) -> set[str]:
    """Parse `ICONS` and `WIDE_ICONS` from `extensions/shared/icons.ts` (fallback `extensions/statusline/icons.ts`)."""
    icons_path = repo_root / "extensions" / "shared" / "icons.ts"
    if not icons_path.exists():
        icons_path = repo_root / "extensions" / "statusline" / "icons.ts"
    if not icons_path.exists():
        return set()
    src = icons_path.read_text(encoding="utf-8")
    icon_map: dict[str, str] = {}
    for m in re.finditer(
        r'(\w+):\s*"\\u(?:\{([0-9A-Fa-f]{4,6})\}|([0-9A-Fa-f]{4}))"', src
    ):
        icon_map[m.group(1)] = chr(int(m.group(2) or m.group(3), 16))
    wide: set[str] = set()
    block = re.search(r"const WIDE_ICONS[^=]*=\s*new Set\(\[(.*?)\]\)", src, re.DOTALL)
    if block:
        for m in re.finditer(r"ICONS\.(\w+)", block.group(1)):
            glyph = icon_map.get(m.group(1))
            if glyph:
                wide.add(glyph)
    return wide


def audit_footer_grids(
    footer_batches: list[tuple[int, list[list[dict[str, Any]]]]],
    wide_icons: set[str],
    exit_code: int,
) -> list[dict[str, Any]]:
    """Run deterministic visual invariant checks directly on real Pi PTY cell grids."""
    total_rows = sum(len(rows) for _, rows in footer_batches)
    overflow_hits: list[str] = []
    bold_hits = 0
    spacing_hits: list[str] = []

    for max_cols, rows in footer_batches:
        for r_idx, row in enumerate(rows):
            # Trim trailing blank cells to measure actual rendered width
            last_non_blank = -1
            for c_idx, cell in enumerate(row):
                ch = cell.get("ch", " ")
                if ch not in ("", " "):
                    last_non_blank = c_idx
                    if cell.get("bold") is True:
                        bold_hits += 1
            used_cols = last_non_blank + 1
            if used_cols > max_cols:
                overflow_hits.append(f"row {r_idx}: {used_cols}>{max_cols}")

            # Verify every WIDE_ICON followed by non-space text has >= 2 spaces of visual breathing room
            for c_idx in range(min(max_cols, len(row))):
                ch = row[c_idx].get("ch", " ")
                if ch not in wide_icons:
                    continue
                # Find next non-space cell within this line's active columns
                next_non_space = -1
                for j in range(c_idx + 1, min(max_cols, len(row))):
                    nxt = row[j].get("ch", " ")
                    if nxt not in ("", " "):
                        next_non_space = j
                        break
                if next_non_space != -1:
                    gap = next_non_space - c_idx - 1
                    if gap < 2:
                        nxt_ch = row[next_non_space].get("ch", "")
                        spacing_hits.append(
                            f"U+{ord(ch):04X} before '{nxt_ch}' (gap={gap})"
                        )

    return [
        {
            "id": "exit_code",
            "label": "Pi exit 0",
            "ok": exit_code == 0,
            "detail": f"exit={exit_code}",
        },
        {
            "id": "non_empty",
            "label": "Footer rendered",
            "ok": total_rows > 0,
            "detail": f"{total_rows} footer rows",
        },
        {
            "id": "no_overflow",
            "label": "Zero overflow",
            "ok": len(overflow_hits) == 0,
            "detail": "all rows within cols"
            if not overflow_hits
            else "; ".join(overflow_hits[:3]),
        },
        {
            "id": "no_bold",
            "label": "Zero bold SGR",
            "ok": bold_hits == 0,
            "detail": "uniform regular weight"
            if bold_hits == 0
            else f"{bold_hits} bold cells",
        },
        {
            "id": "wide_icon_gap",
            "label": "Wide-icon spacing",
            "ok": len(spacing_hits) == 0,
            "detail": "all wide icons >=2 spaces"
            if not spacing_hits
            else "; ".join(spacing_hits[:3]),
        },
    ]


# ---------------------------------------------------------------------------
# Environment Helpers (Rex Font, Mock Magpie, Temp Agent Dir, Deterministic Git)
# ---------------------------------------------------------------------------


def detect_rex_font() -> tuple[str, float]:
    """Read the user's active Rex terminal font family & point size, with clean fallback."""
    font_name = "Sarasa Mono SC Nerd Font"
    font_size = 13.0
    try:
        out = subprocess.check_output(
            ["defaults", "read", "com.superlogical.rex", "Workspace.terminalFontName"],
            stderr=subprocess.DEVNULL,
            text=True,
        ).strip()
        if out:
            font_name = out
    except (OSError, subprocess.SubprocessError):
        font_name = "Sarasa Mono SC Nerd Font"
    try:
        out = subprocess.check_output(
            [
                "defaults",
                "read",
                "com.superlogical.rex",
                "Workspace.terminalFontPointSize",
            ],
            stderr=subprocess.DEVNULL,
            text=True,
        ).strip()
        if out:
            font_size = float(out)
    except (OSError, subprocess.SubprocessError, ValueError):
        font_size = 13.0
    return font_name, font_size


class _ThreadingTCPServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
    allow_reuse_address = True
    daemon_threads = True


class MockMagpieServer:
    """Thread-safe ephemeral HTTP server serving `/v1/magpie/quotas` and optional deterministic SSE `/v1/chat/completions`."""

    def __init__(
        self,
        payload: dict[str, Any],
        chat_ttft_sec: float | None = None,
        chat_turns: list[dict[str, Any]] | None = None,
    ) -> None:
        self.payload = payload
        self.chat_ttft_sec = chat_ttft_sec
        self.chat_turns = list(chat_turns) if chat_turns else None
        self._turn_idx = 0
        self._lock = threading.Lock()
        parent = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_GET(self) -> None:
                if self.path.startswith("/v1/magpie/quotas"):
                    body = json.dumps(parent.payload).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                elif self.path.startswith("/v1/models"):
                    models_payload = {
                        "data": [
                            {
                                "id": "codex/gpt-6.2-astra",
                                "service_tiers": [
                                    {
                                        "id": "priority",
                                        "name": "Fast",
                                        "description": "2x speed, increased usage",
                                    }
                                ],
                            },
                            {
                                "id": "codex/gpt-6.2-sol",
                                "service_tiers": [
                                    {
                                        "id": "priority",
                                        "name": "Fast",
                                        "description": "2x speed, increased usage",
                                    }
                                ],
                            },
                            {
                                "id": "codex/gpt-6-luna",
                                "service_tiers": [
                                    {
                                        "id": "priority",
                                        "name": "Fast",
                                        "description": "1.5x speed",
                                    }
                                ],
                            },
                            {"id": "grok/grok-4.7", "service_tiers": []},
                            {"id": "group/auto-deepseek-flash", "service_tiers": []},
                        ]
                    }
                    body = json.dumps(models_payload).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                else:
                    self.send_response(404)
                    self.send_header("Content-Length", "0")
                    self.end_headers()

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0") or "0")
                raw = self.rfile.read(length) if length > 0 else b"{}"
                if (
                    parent.chat_ttft_sec is not None or parent.chat_turns is not None
                ) and self.path.startswith("/v1/chat/completions"):
                    try:
                        req_body = json.loads(raw.decode("utf-8"))
                    except (UnicodeDecodeError, json.JSONDecodeError):
                        req_body = {}
                    model_id = str(req_body.get("model") or "codex/gpt-6.2-astra")

                    turn_spec: dict[str, Any] | None = None
                    if parent.chat_turns is not None:
                        with parent._lock:
                            idx = min(parent._turn_idx, len(parent.chat_turns) - 1)
                            parent._turn_idx += 1
                            turn_spec = parent.chat_turns[idx]

                    if turn_spec and turn_spec.get("kind") == "http_error":
                        status = int(turn_spec.get("status", 429))
                        body = json.dumps(
                            {"error": {"message": "Rate limited"}}
                        ).encode("utf-8")
                        self.send_response(status)
                        self.send_header("Content-Type", "application/json")
                        if turn_spec.get("retry_after"):
                            self.send_header(
                                "Retry-After", str(turn_spec["retry_after"])
                            )
                        self.send_header("Content-Length", str(len(body)))
                        self.end_headers()
                        self.wfile.write(body)
                        return

                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Cache-Control", "no-cache")
                    self.send_header("Connection", "close")
                    self.end_headers()

                    ttft = (
                        float(turn_spec.get("ttft_sec", 0.15))
                        if turn_spec
                        else max(0.05, parent.chat_ttft_sec or 0.15)
                    )
                    time.sleep(max(0.02, ttft))

                    if turn_spec and turn_spec.get("kind") == "tool_call":
                        call_id = str(turn_spec.get("call_id", "call_vv_1"))
                        tool_name = str(turn_spec.get("tool_name", "bash"))
                        tool_args = json.dumps(
                            turn_spec.get(
                                "arguments", {"command": "sleep 1.4 && echo ok"}
                            )
                        )
                        chunks = [
                            {
                                "id": f"chatcmpl-{call_id}",
                                "object": "chat.completion.chunk",
                                "created": 1796512000,
                                "model": model_id,
                                "choices": [
                                    {
                                        "index": 0,
                                        "delta": {
                                            "role": "assistant",
                                            "tool_calls": [
                                                {
                                                    "index": 0,
                                                    "id": call_id,
                                                    "type": "function",
                                                    "function": {
                                                        "name": tool_name,
                                                        "arguments": tool_args,
                                                    },
                                                }
                                            ],
                                        },
                                        "finish_reason": None,
                                    }
                                ],
                            },
                            {
                                "id": f"chatcmpl-{call_id}",
                                "object": "chat.completion.chunk",
                                "created": 1796512000,
                                "model": model_id,
                                "choices": [
                                    {
                                        "index": 0,
                                        "delta": {},
                                        "finish_reason": "tool_calls",
                                    }
                                ],
                                "usage": {
                                    "prompt_tokens": int(
                                        (turn_spec or {}).get("prompt_tokens", 22000)
                                    ),
                                    "completion_tokens": int(
                                        (turn_spec or {}).get("completion_tokens", 42)
                                    ),
                                    "total_tokens": int(
                                        (turn_spec or {}).get("prompt_tokens", 22000)
                                    )
                                    + int(
                                        (turn_spec or {}).get("completion_tokens", 42)
                                    ),
                                    "prompt_tokens_details": {
                                        "cached_tokens": int(
                                            (turn_spec or {}).get(
                                                "cached_tokens", 16000
                                            )
                                        )
                                    },
                                },
                            },
                        ]
                    else:
                        text = (
                            str(
                                turn_spec.get(
                                    "text", "Pong! Statusline telemetry verified."
                                )
                            )
                            if turn_spec
                            else "Pong! Statusline telemetry verified."
                        )
                        mid = max(1, len(text) // 2)
                        p_toks = int((turn_spec or {}).get("prompt_tokens", 24800))
                        c_toks = int((turn_spec or {}).get("completion_tokens", 184))
                        cached_toks = int((turn_spec or {}).get("cached_tokens", 18200))
                        chunks = [
                            {
                                "id": "chatcmpl-vv-1",
                                "object": "chat.completion.chunk",
                                "created": 1796512000,
                                "model": model_id,
                                "choices": [
                                    {
                                        "index": 0,
                                        "delta": {
                                            "role": "assistant",
                                            "content": text[:mid],
                                        },
                                        "finish_reason": None,
                                    }
                                ],
                            },
                            {
                                "id": "chatcmpl-vv-1",
                                "object": "chat.completion.chunk",
                                "created": 1796512000,
                                "model": model_id,
                                "choices": [
                                    {
                                        "index": 0,
                                        "delta": {"content": text[mid:]},
                                        "finish_reason": None,
                                    }
                                ],
                            },
                            {
                                "id": "chatcmpl-vv-1",
                                "object": "chat.completion.chunk",
                                "created": 1796512000,
                                "model": model_id,
                                "choices": [
                                    {"index": 0, "delta": {}, "finish_reason": "stop"}
                                ],
                                "usage": {
                                    "prompt_tokens": p_toks,
                                    "completion_tokens": c_toks,
                                    "total_tokens": p_toks + c_toks,
                                    "prompt_tokens_details": {
                                        "cached_tokens": cached_toks
                                    },
                                },
                            },
                        ]

                    chunk_delay = float((turn_spec or {}).get("chunk_delay_sec", 0.08))
                    for idx, ch in enumerate(chunks):
                        if idx == 1 and not (
                            turn_spec and turn_spec.get("kind") == "tool_call"
                        ):
                            time.sleep(max(0.01, chunk_delay))
                        frame = f"data: {json.dumps(ch)}\n\n".encode()
                        self.wfile.write(frame)
                        self.wfile.flush()
                    self.wfile.write(b"data: [DONE]\n\n")
                    self.wfile.flush()
                    return

                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.end_headers()

            def log_message(self, format: str, *args: Any) -> None:
                pass

        self.httpd = _ThreadingTCPServer(("127.0.0.1", 0), Handler)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def close(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()


def make_temp_agent_dir(
    base: Path,
    magpie_url: str,
    extra_statusline: dict[str, Any] | None = None,
    fast_picks: list[str] | None = None,
) -> Path:
    agent_dir = base / f"agent-{uuid.uuid4().hex[:10]}"
    agent_dir.mkdir(parents=True, exist_ok=True)
    xdg_magpie = agent_dir / "xdg" / "magpie"
    xdg_magpie.mkdir(parents=True, exist_ok=True)
    (xdg_magpie / "settings.json").write_text(
        json.dumps({"fastPicks": {"pi": list(fast_picks or [])}}, indent=2),
        encoding="utf-8",
    )
    real_agent = Path.home() / ".pi" / "agent"
    auth_src = real_agent / "auth.json"
    if auth_src.exists():
        os.symlink(auth_src, agent_dir / "auth.json")
    (agent_dir / "models.json").write_text(
        json.dumps(
            {
                "providers": {
                    "magpie": {
                        "api": "openai-responses",
                        "apiKey": "mock-key",
                        "baseUrl": f"{magpie_url}/v1",
                        "models": [
                            {
                                "id": "codex/gpt-6.2-astra",
                                "name": "GPT-6.2 Astra",
                                "reasoning": True,
                                "thinkingLevelMap": {
                                    "off": "none",
                                    "minimal": "minimal",
                                    "low": "low",
                                    "medium": "medium",
                                    "high": "high",
                                    "xhigh": "xhigh",
                                    "max": "max",
                                },
                                "contextWindow": 272000,
                                "maxTokens": 32768,
                                "input": ["text", "image"],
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
    sl_cfg: dict[str, Any] = {
        "quota": {"magpieUrl": magpie_url, "magpieRefreshSec": 60},
    }
    if extra_statusline:
        for k, v in extra_statusline.items():
            if isinstance(v, dict) and isinstance(sl_cfg.get(k), dict):
                sl_cfg[k].update(v)
            else:
                sl_cfg[k] = v
    settings = {
        "defaultProvider": "magpie",
        "defaultModel": "codex/gpt-6.2-astra",
        "defaultThinkingLevel": "max",
        "statusline": sl_cfg,
    }
    (agent_dir / "settings.json").write_text(
        json.dumps(settings, indent=2), encoding="utf-8"
    )
    return agent_dir


def run_git(cwd: str, *args: str, commit_date: str = "2026-12-05T12:00:00Z") -> None:
    env = {
        **os.environ,
        "GIT_CONFIG_GLOBAL": "/dev/null",
        "GIT_AUTHOR_NAME": "Test",
        "GIT_AUTHOR_EMAIL": "test@example.com",
        "GIT_COMMITTER_NAME": "Test",
        "GIT_COMMITTER_EMAIL": "test@example.com",
        "GIT_AUTHOR_DATE": commit_date,
        "GIT_COMMITTER_DATE": commit_date,
    }
    subprocess.run(
        ["git", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", *args],
        cwd=cwd,
        env=env,
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
