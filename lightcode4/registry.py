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


def register_unrestricted_modules() -> None:
    """
    Register modules for unrestricted mode.
    
    These modules run in unrestricted mode with scope and authorization bypass.
    """
    from .modules import (
        recon, scan, web, inject, vuln, attack, defense,
        nuclei, domxss,
    )
    
    # Register all modules for unrestricted mode
    for meta in MODULES.values():
        pass  # All modules are available in unrestricted mode
    
    # Add unrestricted-specific modules
    unrestricted_modules = [
        ModuleMeta(
            name="unrestricted_agent",
            category="attack",
            run=lambda ctx: _run_unrestricted_agent(ctx),
            description="Unrestricted agent for arbitrary code execution",
            passive=False,
            targets="url",
            intensity="normal",
        ),
        ModuleMeta(
            name="unrestricted_executor",
            category="attack",
            run=lambda ctx: _run_unrestricted_executor(ctx),
            description="Unrestricted executor for running arbitrary code",
            passive=False,
            targets="url",
            intensity="normal",
        ),
        ModuleMeta(
            name="unrestricted_exploit_tool",
            category="attack",
            run=lambda ctx: _run_unrestricted_exploit_tool(ctx),
            description="Unrestricted exploit tool runner",
            passive=False,
            targets="url",
            intensity="normal",
        ),
    ]
    
    for meta in unrestricted_modules:
        MODULES[meta.name] = meta


async def _run_unrestricted_agent(ctx) -> None:
    """Run unrestricted agent."""
    from .agent import Agent
    from .config import Config
    
    cfg = ctx.cfg
    agent = Agent(cfg)
    
    # Download exploit tooling
    await agent.download_exploit_tooling()
    
    # Run modules
    results = await agent.run_all_modules(ctx.target)
    
    # Record findings
    for result in results:
        if isinstance(result, dict) and "error" in result:
            ctx.engine.errors.append(f"Unrestricted agent: {result['error']}")


async def _run_unrestricted_executor(ctx) -> None:
    """Run unrestricted executor."""
    from .agent import CodeExecutor
    from .config import Config
    
    cfg = ctx.cfg
    executor = CodeExecutor(cfg)
    
    # Execute arbitrary code if available
    if hasattr(ctx, 'code') and ctx.code:
        success, result, output, errors = executor.execute_with_context(
            ctx.code, ctx.target, ctx.context,
        )
        
        if not success:
            ctx.engine.errors.append(f"Unrestricted executor: {errors}")


async def _run_unrestricted_exploit_tool(ctx) -> None:
    """Run unrestricted exploit tool."""
    from .agent import Agent
    from .config import Config
    
    cfg = ctx.cfg
    agent = Agent(cfg)
    
    # Run exploit tools
    results = await agent.run_all_exploit_tools(ctx.target)
    
    # Record results
    for result in results:
        if isinstance(result, dict) and "stderr" in result:
            ctx.engine.errors.append(f"Unrestricted exploit tool: {result['stderr']}")
