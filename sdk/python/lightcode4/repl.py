"""Interactive Terminal Command & Context Palette REPL for LightCode4.

Triggers a live fuzzy-search dropdown menu whenever you type `/` (Slash Commands)
or `@` (Context Mentions). Uses `prompt_toolkit` when installed, and automatically
falls back to a zero-dependency raw-TTY ANSI dropdown menu using Python stdlib.

Usage:
    python3 -m lightcode4.repl --workspace . --url http://127.0.0.1:4310
    python3 -m lightcode4.repl --workspace . --preview
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path
from typing import List, Optional

from .client import LightCodeClient
from .commands import (
    SuggestionItem,
    discover_slash_commands,
    get_autocomplete_suggestions,
    preprocess_prompt,
)

ANSI_RESET = "\033[0m"
ANSI_BOLD = "\033[1m"
ANSI_DIM = "\033[2m"
ANSI_CYAN = "\033[36m"
ANSI_YELLOW = "\033[33m"
ANSI_GREEN = "\033[32m"
ANSI_REV = "\033[7m"
ANSI_CLEAR_DOWN = "\033[J"


def _apply_completion(buf: str, trigger: str) -> str:
    if buf.startswith("/") and " " not in buf:
        return trigger + " "
    idx = buf.rfind("@")
    if idx >= 0:
        return buf[:idx] + trigger + " "
    return buf + trigger + " "


def _read_prompt_toolkit(workspace: Path) -> Optional[str]:
    """Use `prompt_toolkit` with live fuzzy dropdown when installed."""
    from prompt_toolkit import PromptSession  # type: ignore
    from prompt_toolkit.completion import Completer, Completion  # type: ignore

    class LightCodeCompleter(Completer):
        def get_completions(self, document, complete_event):  # type: ignore
            text = document.text_before_cursor
            suggestions = get_autocomplete_suggestions(text, workspace, limit=10)
            if not suggestions:
                return
            if text.startswith("/") and " " not in text:
                start_pos = -len(text)
            else:
                at_idx = text.rfind("@")
                start_pos = -(len(text) - at_idx) if at_idx >= 0 else 0
            for s in suggestions:
                yield Completion(
                    s.trigger + " ",
                    start_position=start_pos,
                    display=s.trigger,
                    display_meta=f"[{s.kind}] {s.description}",
                )

    session = PromptSession(completer=LightCodeCompleter(), complete_while_typing=True)
    try:
        return session.prompt("lightcode4> ")
    except (EOFError, KeyboardInterrupt):
        return None


def _read_stdlib_tty_prompt(workspace: Path) -> Optional[str]:
    """Zero-dependency interactive terminal prompt with live `/` & `@` fuzzy dropdown."""
    if not sys.stdin.isatty():
        try:
            return input("lightcode4> ")
        except EOFError:
            return None

    import termios
    import tty

    fd = sys.stdin.fileno()
    old_settings = termios.tcgetattr(fd)
    buf = ""
    sel_idx = 0
    prompt_prefix = f"{ANSI_BOLD}{ANSI_CYAN}lightcode4>{ANSI_RESET} "

    def render() -> List[SuggestionItem]:
        suggestions = get_autocomplete_suggestions(buf, workspace, limit=7)
        nonlocal sel_idx
        if suggestions:
            sel_idx = max(0, min(sel_idx, len(suggestions) - 1))
        else:
            sel_idx = 0

        sys.stdout.write(f"\r{ANSI_CLEAR_DOWN}{prompt_prefix}{buf}")
        if suggestions:
            sys.stdout.write("\n")
            for i, item in enumerate(suggestions):
                marker = ">" if i == sel_idx else " "
                line = f" {marker} {item.trigger:<24} {ANSI_DIM}[{item.kind}] {item.description[:52]}{ANSI_RESET}"
                if i == sel_idx:
                    sys.stdout.write(f"{ANSI_REV}{line}{ANSI_RESET}\n")
                else:
                    sys.stdout.write(f"{line}\n")
            # Move cursor back up to input line
            sys.stdout.write(f"\033[{len(suggestions) + 1}A\r\033[{len('lightcode4> ') + len(buf)}C")
        sys.stdout.flush()
        return suggestions

    try:
        tty.setraw(fd)
        suggestions = render()
        while True:
            ch = sys.stdin.read(1)
            if not ch:
                return None
            if ch in ("\x03", "\x04"):  # Ctrl+C / Ctrl+D
                sys.stdout.write(f"\r{ANSI_CLEAR_DOWN}\n")
                sys.stdout.flush()
                return None
            if ch in ("\r", "\n"):
                if suggestions and (buf.startswith("/") and " " not in buf or buf.endswith("@")):
                    buf = _apply_completion(buf, suggestions[sel_idx].trigger).strip()
                sys.stdout.write(f"\r{ANSI_CLEAR_DOWN}{prompt_prefix}{buf}\n")
                sys.stdout.flush()
                return buf
            if ch == "\t":  # Tab accepts highlighted dropdown item
                if suggestions:
                    buf = _apply_completion(buf, suggestions[sel_idx].trigger)
                    sel_idx = 0
                suggestions = render()
                continue
            if ch in ("\x7f", "\x08"):  # Backspace
                buf = buf[:-1]
                suggestions = render()
                continue
            if ch == "\x1b":  # Escape sequence (arrows)
                nxt = sys.stdin.read(1)
                if nxt == "[":
                    code = sys.stdin.read(1)
                    if code == "A" and suggestions:  # Up
                        sel_idx = (sel_idx - 1) % len(suggestions)
                    elif code == "B" and suggestions:  # Down
                        sel_idx = (sel_idx + 1) % len(suggestions)
                suggestions = render()
                continue
            if ord(ch) >= 32:
                buf += ch
                suggestions = render()
    finally:
        termios.tcsetattr(fd, termios.TCSADRAIN, old_settings)


def read_interactive_line(workspace: Path) -> Optional[str]:
    try:
        import prompt_toolkit  # type: ignore  # noqa: F401
        return _read_prompt_toolkit(workspace)
    except ImportError:
        return _read_stdlib_tty_prompt(workspace)


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        prog="lightcode4-repl",
        description="LightCode4 Interactive Terminal REPL with / Slash Commands and @ Context Mentions",
    )
    parser.add_argument("--workspace", default=".", help="Workspace root directory")
    parser.add_argument("--url", default="http://127.0.0.1:4310", help="LightCode4 server URL")
    parser.add_argument("--session", default="py_repl", help="Session ID")
    parser.add_argument("--preview", action="store_true", help="Only print expanded prompt & <context> blocks without calling server")
    args = parser.parse_args(argv)

    workspace = Path(args.workspace).resolve()
    cmds = discover_slash_commands(workspace)
    print(f"{ANSI_BOLD}LightCode4 Command & Context Palette{ANSI_RESET} ({workspace})")
    print(f"{ANSI_DIM}Loaded {len(cmds)} slash commands · Type / for commands, @ for files/git/state/URLs, Tab to autocomplete, /exit to quit.{ANSI_RESET}\n")

    client = None if args.preview else LightCodeClient(base_url=args.url)

    while True:
        line = read_interactive_line(workspace)
        if line is None:
            break
        raw = line.strip()
        if not raw:
            continue
        if raw in ("/exit", "/quit"):
            break
        if raw == "/help":
            for c in discover_slash_commands(workspace):
                print(f"  {ANSI_CYAN}{c.trigger:<16}{ANSI_RESET} {c.description}")
            print(f"  {ANSI_YELLOW}@git @diff @state @rules @repo @<file> @<folder/> @https://...{ANSI_RESET}")
            continue

        pre = preprocess_prompt(raw, workspace)
        if pre.matched_command:
            print(f"{ANSI_GREEN}[/{pre.matched_command.name}]{ANSI_RESET} expanded from {pre.matched_command.source_path}")
        if pre.contexts:
            sources = ", ".join(c.source for c in pre.contexts)
            print(f"{ANSI_YELLOW}[@context]{ANSI_RESET} attached {len(pre.contexts)} block(s): {sources}")

        if args.preview or client is None:
            print(f"\n{ANSI_DIM}--- Expanded Prompt ---{ANSI_RESET}\n{pre.final_prompt}\n")
            continue

        try:
            for ev in client.chat_stream(pre.final_prompt, session_id=args.session):
                if ev.get("type") == "text_delta":
                    sys.stdout.write(ev.get("text", ""))
                    sys.stdout.flush()
            print("\n")
        except Exception as exc:
            print(f"\nError communicating with {args.url}: {exc}\n")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
