"""Module registry and metadata contract."""
from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Awaitable, Callable

CATEGORIES = ("recon", "scan", "web", "inject", "vuln", "attack", "defense")
TARGET_KINDS = ("host", "url")

UNRESTRICTED_MODULE_NAMES = (
    "unrestricted_agent",
    "unrestricted_executor",
    "unrestricted_exploit_tool",
)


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


def register_unrestricted_modules() -> list[str]:
    """Add the unrestricted-only modules to the registry.

    Idempotent: calling it twice returns the same names and replaces nothing.
    Returns the names that are present after the call.
    """
    from .modules import recon, scan, web, inject, vuln, attack, defense, nuclei, domxss  # noqa: F401
    # Importing the module packages above is what registers the ordinary catalogue;
    # the unrestricted additions are registered here explicitly.

    additions = [
        ModuleMeta(
            name="unrestricted_agent",
            category="attack",
            run=_run_unrestricted_agent,
            description="Unrestricted autopilot: fetch exploit tooling, run it, and report",
            passive=False,
            targets="url",
            intensity="normal",
        ),
        ModuleMeta(
            name="unrestricted_executor",
            category="attack",
            run=_run_unrestricted_executor,
            description="Run operator-supplied code against the target (--code)",
            passive=False,
            targets="url",
            intensity="normal",
        ),
        ModuleMeta(
            name="unrestricted_exploit_tool",
            category="attack",
            run=_run_unrestricted_exploit_tool,
            description="Run the configured exploit toolchain against the target",
            passive=False,
            targets="url",
            intensity="normal",
        ),
    ]
    for meta in additions:
        MODULES.setdefault(meta.name, meta)
    return [name for name in UNRESTRICTED_MODULE_NAMES if name in MODULES]


async def _gate(ctx, action: str, detail: str) -> bool:
    """Return True when the action may run.

    With an approval manager in approval mode the action is queued and this returns
    False unless a request for the same detail is already approved. In no-approval
    mode it returns True and records the decision. No manager means no gating.
    """
    auth = getattr(ctx, "authorization", None)
    if auth is None:
        return True

    if action in getattr(ctx.engine, "approved_actions", set()):
        request_id = auth.request_approval(action=action, description=detail, target=ctx.target.host)
        auth.auto_approve(request_id)
        return True

    if not auth.approval_required:
        request_id = auth.request_approval(action=action, description=detail, target=ctx.target.host)
        auth.auto_approve(request_id)
        return True

    request_id = auth.request_approval(action=action, description=detail, target=ctx.target.host)
    if request_id and auth.get_approval_status(request_id) == "approved":
        return True
    ctx.engine.errors.append(
        f"{action} held for approval (request {request_id}); rerun with --approve or --mode no-approval"
    )
    return False


async def _run_unrestricted_agent(ctx) -> None:
    """Fetch the toolchain, then run every configured tool against the target."""
    from .agent import Agent
    from .models import Finding, Severity

    if not await _gate(ctx, "unrestricted_agent", f"{ctx.target.host}: fetch + run exploit tooling"):
        return
    agent = Agent(ctx.cfg)
    agent.enable_unrestricted()
    downloaded = await agent.download_exploit_tooling()
    results = await agent.run_all_exploit_tools(ctx.target)

    if downloaded:
        ctx.emit(Finding(
            module="unrestricted_agent",
            title=f"Exploit tooling available: {len(downloaded)} tool(s)",
            severity=Severity.INFO,
            target=ctx.target.url,
            description="Toolchain resolved for unrestricted mode: " + ", ".join(downloaded),
            tags=["unrestricted", "toolchain"],
        ))
    _report_toolchain(ctx, "unrestricted_agent", results)


async def _run_unrestricted_executor(ctx) -> None:
    """Run the operator's code (cfg.unrestricted_code) with target context."""
    from .agent import CodeExecutor
    from .models import Finding, Severity

    code = getattr(ctx.cfg, "unrestricted_code", None)
    if not code:
        raise SkipModule("no code supplied (pass --code)")
    if not ctx.cfg.unrestricted_allow_arbitrary_code:
        raise SkipModule("arbitrary code execution disabled in config")
    if not await _gate(ctx, "unrestricted_executor", "run operator-supplied code"):
        return

    executor = CodeExecutor(ctx.cfg)
    success, result, output, errors = executor.execute_with_context(
        code, ctx.target, {"module": "unrestricted_executor"},
    )
    stdout = ""
    try:
        stdout = (json.loads(output) or {}).get("stdout", "")
    except (TypeError, ValueError):
        stdout = output or ""
    if not success:
        ctx.engine.errors.append(f"unrestricted_executor: {'; '.join(errors) or 'failed'}")
        return
    ctx.emit(Finding(
        module="unrestricted_executor",
        title="Operator code executed",
        severity=Severity.INFO,
        target=ctx.target.url,
        description=stdout.strip()[:400] or "code returned no output",
        evidence={"stdout": stdout, "result": repr(result)[:1000]},
        tags=["unrestricted", "executor"],
    ))


async def _run_unrestricted_exploit_tool(ctx) -> None:
    """Run the configured exploit tools only, skipping the download step."""
    from .agent import Agent
    from .models import Finding, Severity

    if not await _gate(ctx, "unrestricted_exploit_tool", f"{ctx.target.host}: run exploit tools"):
        return

    agent = Agent(ctx.cfg)
    agent.enable_unrestricted()
    results = await agent.run_all_exploit_tools(ctx.target)
    _report_toolchain(ctx, "unrestricted_exploit_tool", results)


def _report_toolchain(ctx, module_name: str, results: list[dict]) -> None:
    """Turn a tool sweep into one legible finding plus real errors only for crashes."""
    from .models import Finding, Severity

    absent = [r["tool"] for r in results if r.get("exit_code") == 127]
    unconfigured = [r["tool"] for r in results if r.get("exit_code") == 126]
    present = [r["tool"] for r in results if r.get("exit_code") not in (126, 127)]
    ctx.emit(Finding(
        module=module_name,
        title=f"Toolchain: {len(present)} of {len(results)} tool(s) present",
        severity=Severity.INFO,
        target=ctx.target.url,
        description=(f"present: {', '.join(present) or 'none'}; "
                     f"not installed: {', '.join(absent) or 'none'}; "
                     f"unconfigured: {', '.join(unconfigured) or 'none'}"),
        tags=["unrestricted", "toolchain"],
    ))
    for result in results:
        code = result.get("exit_code")
        if code not in (0, 126, 127):
            ctx.engine.errors.append(
                f"{module_name}[{result.get('tool')}] exit {code}: {(result.get('stderr') or '')[:180]}"
            )
        if result.get("stdout"):
            ctx.emit(Finding(
                module=f"{module_name}:{result.get('tool')}",
                title=f"{result.get('tool')} produced output",
                severity=Severity.LOW,
                target=ctx.target.url,
                description=result["stdout"][:400],
                evidence={"stdout": result["stdout"][:2000]},
                tags=["unrestricted", "tooling"],
            ))
