"""LightCode4 Python SDK — zero-dependency client, / Slash Command Router, @ Context Resolver & Terminal REPL."""

from .client import LightCodeClient, LightCodeError
from .commands import (
    PreprocessedPrompt,
    ResolvedContext,
    SlashCommand,
    SuggestionItem,
    discover_slash_commands,
    expand_slash_command,
    fuzzy_score,
    get_autocomplete_suggestions,
    preprocess_prompt,
    resolve_at_mentions,
)

__all__ = [
    "LightCodeClient",
    "LightCodeError",
    "SlashCommand",
    "ResolvedContext",
    "PreprocessedPrompt",
    "SuggestionItem",
    "discover_slash_commands",
    "expand_slash_command",
    "resolve_at_mentions",
    "preprocess_prompt",
    "fuzzy_score",
    "get_autocomplete_suggestions",
]
__version__ = "1.0.0"
