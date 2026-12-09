"""Module registry and metadata contract."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Awaitable, Callable

CATEGORIES = ("recon", "scan", "web", "inject", "vuln", "attack", "defense")
TARGET_KINDS = ("host", "url")


class SkipModule(Exception):
    """Raised by a module that cannot run in this environment (missing dep, no input)."""


@dataclass(frozen=True)
class ModuleMeta:
    name: str
    category: str
    run: Callable[[object], Awaitable[None]]
    description: str
    passive: bool = False
    targets: str = "url"
    intensity: str = "normal"


MODULES: dict[str, ModuleMeta] = {}


def module(name: str, category: str, description: str, *, passive: bool = False,
           targets: str = "url", intensity: str = "normal"):
    if category not in CATEGORIES:
        raise ValueError(f"bad category {category}")
    if targets not in TARGET_KINDS:
        raise ValueError(f"bad target kind {targets}")

    def deco(fn):
        MODULES[name] = ModuleMeta(name, category, fn, description, passive, targets, intensity)
        return fn

    return deco


def list_modules() -> list[ModuleMeta]:
    return list(MODULES.values())


def select(categories: list[str], kinds: tuple[str, ...], max_intensity: int,
           only: list[str] | None = None) -> list[ModuleMeta]:
    from .config import INTENSITY

    chosen = [
        m for m in MODULES.values()
        if m.category in categories
        and m.targets in kinds
        and INTENSITY[m.intensity] <= max_intensity
        and (not only or m.name in only)
    ]
    chosen.sort(key=lambda m: (not m.passive, m.category, m.name))
    return chosen


def load_plugins() -> list[str]:
    loaded: list[str] = []
    try:
        from importlib.metadata import entry_points

        for ep in entry_points(group="lightcode4.modules"):
            try:
                ep.load()
                loaded.append(ep.name)
            except Exception:
                continue
    except Exception:
        pass
    return loaded