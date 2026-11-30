"""Slash Command Router (/) and Context Mention Resolver (@) for LightCode4 Python SDK & CLI."""

from __future__ import annotations

import os
import re
import subprocess
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Dict, List, Optional, Sequence, Tuple

MENTION_PATTERN = re.compile(
    r"(?:^|[\s(`])@(https?://[^\s)`\"']+|[A-Za-z0-9_./:-]+)"
)
SLASH_PATTERN = re.compile(r"^/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$")

SKIP_DIRS = {
    "node_modules",
    ".git",
    "dist",
    "build",
    "release",
    "target",
    ".venv",
    "venv",
    "__pycache__",
    ".harness",
    ".next",
    ".cache",
}

BUILTIN_MENTIONS: List[Tuple[str, str]] = [
    ("@git", "Git status, branch & recent commits"),
    ("@diff", "Uncommitted & staged git diff"),
    ("@commit", "Recent git commit history"),
    ("@state", "Live STATE.md & .harness/task.md progress"),
    ("@rules", "Project rules (lightcode4.md / AGENTS.md / CLAUDE.md)"),
    ("@repo", "Hydrated repo map (.harness/repo-map.md)"),
    ("@https://", "Fetch live web page or docs URL into context"),
]

BUILTIN_HARNESS_COMMANDS: Dict[str, str] = {
    "clear": "Clear current conversation messages",
    "compact": "Compact conversation context window",
    "undo": "Restore workspace to the previous checkpoint",
    "model": "Switch active LLM model ID",
    "help": "List available slash commands and @mentions",
    "exit": "Exit interactive REPL",
}


@dataclass
class SlashCommand:
    name: str
    trigger: str
    description: str
    template: str
    source_path: str
    scope: str = "workspace"


@dataclass
class ResolvedContext:
    mention: str
    source: str
    kind: str
    content: str


@dataclass
class PreprocessedPrompt:
    original_prompt: str
    final_prompt: str
    matched_command: Optional[SlashCommand] = None
    command_args: str = ""
    contexts: List[ResolvedContext] = field(default_factory=list)


@dataclass
class SuggestionItem:
    trigger: str
    description: str
    kind: str  # "command" | "mention" | "file" | "folder"
    score: int = 0


def _parse_frontmatter(raw: str) -> Tuple[Dict[str, str], str]:
    match = re.match(r"^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$", raw)
    if not match:
        return {}, raw.strip()
    meta: Dict[str, str] = {}
    for line in match.group(1).splitlines():
        if ":" in line:
            k, v = line.split(":", 1)
            meta[k.strip().lower()] = v.strip()
    return meta, match.group(2).strip()


def _exec_git(workspace: Path, args: Sequence[str], timeout: float = 3.5) -> str:
    try:
        proc = subprocess.run(
            ["git", *args],
            cwd=str(workspace),
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        return proc.stdout.strip() if proc.returncode == 0 else ""
    except Exception:
        return ""


def _is_inside_root(root: Path, target: Path) -> bool:
    try:
        target.resolve().relative_to(root.resolve())
        return True
    except ValueError:
        return False


def discover_slash_commands(workspace_dir: str | Path) -> List[SlashCommand]:
    """Discover markdown slash commands from .harness/commands and .claude/commands."""
    ws = Path(workspace_dir).resolve()
    home = Path.home()
    search_dirs = [
        (ws / ".harness" / "commands", "workspace"),
        (ws / ".claude" / "commands", "workspace"),
        (home / ".harness" / "commands", "global"),
        (home / ".claude" / "commands", "global"),
    ]
    by_name: Dict[str, SlashCommand] = {}
    for directory, scope in search_dirs:
        if not directory.is_dir():
            continue
        for entry in sorted(directory.iterdir(), key=lambda p: p.name):
            if not entry.is_file() or entry.suffix.lower() != ".md":
                continue
            name = entry.stem.lower()
            if name in by_name:
                continue
            try:
                raw = entry.read_text(encoding="utf-8")
            except OSError:
                continue
            meta, body = _parse_frontmatter(raw)
            if not body:
                continue
            first_line = body.splitlines()[0][:90] if body.splitlines() else f"Run /{name}"
            by_name[name] = SlashCommand(
                name=name,
                trigger=f"/{name}",
                description=meta.get("description") or first_line,
                template=body,
                source_path=str(entry),
                scope=scope,
            )
    return list(by_name.values())


def expand_slash_command(
    raw_prompt: str,
    workspace_dir: str | Path,
) -> Tuple[Optional[SlashCommand], str, str]:
    """Expand `/command [args]` using discovered markdown templates."""
    trimmed = raw_prompt.strip()
    if not trimmed.startswith("/"):
        return None, "", raw_prompt
    match = SLASH_PATTERN.match(trimmed)
    if not match:
        return None, "", raw_prompt

    cmd_name = match.group(1).lower()
    args = (match.group(2) or "").strip()
    commands = discover_slash_commands(workspace_dir)
    found = next((c for c in commands if c.name == cmd_name), None)
    if not found:
        return None, args, raw_prompt

    if "$ARGUMENTS" in found.template:
        expanded = found.template.replace("$ARGUMENTS", args or "(none specified)")
    elif args:
        expanded = f"{found.template}\n\nUser input: {args}"
    else:
        expanded = found.template

    return found, args, expanded.strip()


def _search_symbol(root: Path, symbol: str) -> Optional[Tuple[str, str]]:
    if not re.match(r"^[A-Za-z_][A-Za-z0-9_]{2,64}$", symbol):
        return None
    escaped = re.escape(symbol)
    def_re = re.compile(
        rf"(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|const|def|func|struct|trait)\s+{escaped}\b"
    )
    checked = 0
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for fname in filenames:
            if checked > 150:
                return None
            if not re.search(r"\.(ts|tsx|js|jsx|py|go|rs)$", fname, re.I):
                continue
            checked += 1
            fpath = Path(dirpath) / fname
            try:
                if fpath.stat().st_size > 200_000:
                    continue
                lines = fpath.read_text(encoding="utf-8", errors="ignore").splitlines()
            except OSError:
                continue
            for idx, line in enumerate(lines):
                if def_re.search(line):
                    snippet = "\n".join(lines[max(0, idx - 1) : min(len(lines), idx + 28)])
                    return str(fpath.relative_to(root)), snippet
    return None


def resolve_at_mentions(
    prompt: str,
    workspace_dir: str | Path,
    url_fetcher: Optional[Callable[[str], str]] = None,
) -> Tuple[str, List[ResolvedContext]]:
    """Resolve all `@mentions` into `<context source="...">` blocks prepended to the prompt."""
    root = Path(workspace_dir).resolve()
    seen = set()
    targets: List[str] = []
    for m in MENTION_PATTERN.finditer(prompt):
        raw_target = (m.group(1) or "").rstrip(".,;!?")
        if raw_target and raw_target not in seen:
            seen.add(raw_target)
            targets.append(raw_target)

    if not targets:
        return prompt, []

    contexts: List[ResolvedContext] = []

    for target in targets[:10]:
        lower = target.lower()

        if lower in ("git", "commit"):
            branch = _exec_git(root, ["rev-parse", "--abbrev-ref", "HEAD"])
            status = _exec_git(root, ["status", "--short"])
            log = _exec_git(root, ["log", "-n", "12", "--oneline"])
            diff_stat = _exec_git(root, ["diff", "--stat"])
            blocks = [
                f"Branch: {branch}" if branch else "",
                f"Status:\n{status}" if status else "Status: clean working tree",
                f"Diff Stat:\n{diff_stat}" if diff_stat else "",
                f"Recent Commits:\n{log}" if log else "",
            ]
            content = "\n\n".join(b for b in blocks if b)
            if content:
                contexts.append(ResolvedContext(f"@{target}", f"git:{target}", "git", content))
            continue

        if lower == "diff":
            staged = _exec_git(root, ["diff", "--cached"])
            unstaged = _exec_git(root, ["diff"])
            combined = "\n\n".join(
                p for p in [f"=== STAGED ===\n{staged}" if staged else "", f"=== UNSTAGED ===\n{unstaged}" if unstaged else ""] if p
            )[:18_000]
            contexts.append(
                ResolvedContext(f"@{target}", "git:diff", "git", combined or "(No staged or unstaged git diff)")
            )
            continue

        if lower == "state":
            parts = []
            for rel in ("STATE.md", os.path.join(".harness", "task.md")):
                p = root / rel
                if p.is_file():
                    txt = p.read_text(encoding="utf-8", errors="ignore").strip()
                    if txt:
                        parts.append(f"### {rel}\n{txt}")
            if parts:
                contexts.append(ResolvedContext("@state", "STATE.md", "state", "\n\n".join(parts)))
            continue

        if lower == "rules":
            parts = []
            for rel in ("lightcode4.md", "AGENTS.md", "CLAUDE.md", "HARNESS.md", ".cursorrules"):
                p = root / rel
                if p.is_file():
                    txt = p.read_text(encoding="utf-8", errors="ignore").strip()
                    if txt:
                        parts.append(f"### {rel}\n{txt[:4000]}")
            if parts:
                contexts.append(ResolvedContext("@rules", "workspace-rules", "rules", "\n\n".join(parts)))
            continue

        if lower in ("repo", "map"):
            p = root / ".harness" / "repo-map.md"
            if p.is_file():
                txt = p.read_text(encoding="utf-8", errors="ignore").strip()
                if txt:
                    contexts.append(ResolvedContext(f"@{target}", ".harness/repo-map.md", "rules", txt[:12_000]))
            continue

        if lower.startswith("http://") or lower.startswith("https://"):
            try:
                if url_fetcher is not None:
                    raw_html = url_fetcher(target)
                else:
                    req = urllib.request.Request(target, headers={"User-Agent": "LightCode4-PythonSDK/1.0"})
                    with urllib.request.urlopen(req, timeout=6.0) as resp:
                        raw_html = resp.read().decode("utf-8", errors="ignore")
                cleaned = re.sub(r"<script[\s\S]*?</script>", " ", raw_html, flags=re.I)
                cleaned = re.sub(r"<style[\s\S]*?</style>", " ", cleaned, flags=re.I)
                cleaned = re.sub(r"<[^>]+>", " ", cleaned)
                cleaned = re.sub(r"\s+", " ", cleaned).strip()[:10_000]
                if cleaned:
                    contexts.append(ResolvedContext(f"@{target}", target, "web", cleaned))
            except Exception:
                pass
            continue

        candidate = (root / target).resolve()
        if _is_inside_root(root, candidate):
            if candidate.is_file():
                try:
                    if candidate.stat().st_size <= 250_000:
                        txt = candidate.read_text(encoding="utf-8", errors="ignore")[:24_000]
                        rel = str(candidate.relative_to(root))
                        contexts.append(ResolvedContext(f"@{target}", rel, "file", txt))
                        continue
                except OSError:
                    pass
            elif candidate.is_dir():
                try:
                    entries = sorted(
                        (e for e in candidate.iterdir() if e.name not in ("node_modules", ".git")),
                        key=lambda e: (not e.is_dir(), e.name),
                    )[:80]
                    listing = "\n".join(f"{e.name}/" if e.is_dir() else e.name for e in entries)
                    rel = str(candidate.relative_to(root)) or "."
                    contexts.append(ResolvedContext(f"@{target}", f"{rel}/", "folder", listing or "(empty directory)"))
                    continue
                except OSError:
                    pass

        sym = _search_symbol(root, target)
        if sym:
            contexts.append(ResolvedContext(f"@{target}", f"{sym[0]}#{target}", "symbol", sym[1]))

    if not contexts:
        return prompt, []

    header = "\n\n".join(
        f'<context source="{c.source}">\n{c.content}\n</context>' for c in contexts
    )
    return f"{header}\n\n{prompt}", contexts


def preprocess_prompt(
    raw_prompt: str,
    workspace_dir: str | Path,
    url_fetcher: Optional[Callable[[str], str]] = None,
) -> PreprocessedPrompt:
    """Run Slash Command Router followed by `@`-Mention Context Resolver."""
    matched_cmd, args, expanded = expand_slash_command(raw_prompt, workspace_dir)
    final_prompt, contexts = resolve_at_mentions(expanded, workspace_dir, url_fetcher=url_fetcher)
    return PreprocessedPrompt(
        original_prompt=raw_prompt,
        final_prompt=final_prompt,
        matched_command=matched_cmd,
        command_args=args,
        contexts=contexts,
    )


def fuzzy_score(query: str, text: str) -> int:
    """Return > 0 score if `query` fuzzy-matches `text` (higher = closer match)."""
    q = query.lower().strip()
    t = text.lower()
    if not q:
        return 100
    if t.startswith(q):
        return 200 - len(t)
    if q in t:
        return 140 - t.index(q)
    qi = 0
    consecutive = 0
    score = 0
    for ch in t:
        if qi < len(q) and ch == q[qi]:
            qi += 1
            consecutive += 1
            score += 10 + consecutive * 3
        else:
            consecutive = 0
    return score if qi == len(q) else 0


def list_workspace_paths(workspace_dir: str | Path, limit: int = 200) -> List[Tuple[str, bool]]:
    """Return `(relative_path, is_dir)` pairs inside `workspace_dir` for `@` autocomplete."""
    root = Path(workspace_dir).resolve()
    out: List[Tuple[str, bool]] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS and not d.startswith("."))
        rel_dir = Path(dirpath).relative_to(root)
        if str(rel_dir) != ".":
            out.append((f"{rel_dir.as_posix()}/", True))
        for fname in sorted(filenames):
            if fname.startswith(".") and fname != ".cursorrules":
                continue
            rel = (rel_dir / fname).as_posix() if str(rel_dir) != "." else fname
            out.append((rel, False))
            if len(out) >= limit:
                return out
    return out


def get_autocomplete_suggestions(
    buffer_text: str,
    workspace_dir: str | Path,
    limit: int = 10,
) -> List[SuggestionItem]:
    """Compute live fuzzy-matched dropdown suggestions when typing `/` or `@`."""
    # 1. Slash command autocomplete at start of prompt
    if buffer_text.startswith("/") and " " not in buffer_text and "\n" not in buffer_text:
        q = buffer_text[1:].lower()
        items: List[SuggestionItem] = []
        seen = set()
        for cmd in discover_slash_commands(workspace_dir):
            sc = fuzzy_score(q, cmd.name)
            if sc > 0:
                seen.add(cmd.name)
                items.append(SuggestionItem(cmd.trigger, cmd.description, "command", sc + 15))
        for name, desc in BUILTIN_HARNESS_COMMANDS.items():
            if name in seen:
                continue
            sc = fuzzy_score(q, name)
            if sc > 0:
                items.append(SuggestionItem(f"/{name}", desc, "command", sc))
        items.sort(key=lambda x: (-x.score, x.trigger))
        return items[:limit]

    # 2. Context @-mention autocomplete anywhere in prompt
    at_match = re.search(r"(?:^|\s)@([^\s@]*)$", buffer_text)
    if at_match:
        q = (at_match.group(1) or "").lower()
        items = []
        for trigger, desc in BUILTIN_MENTIONS:
            sc = fuzzy_score(q, trigger[1:])
            if sc > 0:
                items.append(SuggestionItem(trigger, desc, "mention", sc + 20))
        for rel, is_dir in list_workspace_paths(workspace_dir, limit=180):
            sc = fuzzy_score(q, rel)
            if sc > 0:
                items.append(
                    SuggestionItem(
                        f"@{rel}",
                        "Directory listing" if is_dir else "Workspace file",
                        "folder" if is_dir else "file",
                        sc,
                    )
                )
        items.sort(key=lambda x: (-x.score, x.trigger))
        return items[:limit]

    return []
