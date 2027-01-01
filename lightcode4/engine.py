"""Scheduler. Owns scope, limiting, dedup, and the evidence store."""
from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass, field
from typing import Awaitable, Callable

from .config import Config, DEFAULT_CONFIG, INTENSITY
from .models import Evidence, Finding, Severity, Target
from .netutil import Net, AsyncRateLimiter
from .nuclei import NucleiLibrary
from .ratelimit import RateLimiter as SyncRateLimiter
from .registry import CATEGORIES, ModuleMeta, MODULES, SkipModule, select, register_unrestricted_modules
from .scope import ScopeManager
from .session import SessionManager, SessionConfig
from .exploit_tooling import ExploitToolingManager


@dataclass
class ScanContext:
    target: Target
    cfg: Config
    net: Net
    scope: ScopeManager
    session: SessionManager | None
    engine: "ScanEngine"
    emit: Callable[[Finding], None]
    authorization: object | None = None


class ScanEngine:
    """Async scanning engine coordinating modules and utilities."""

    def __init__(self, cfg: Config | None = None) -> None:
        self.cfg = cfg or DEFAULT_CONFIG
        self.nuclei_lib = NucleiLibrary(self.cfg.nuclei_templates) if self.cfg.nuclei_templates else None
        self.scope = ScopeManager()
        for pattern in self.cfg.scope_allow:
            self.scope.add_rule(pattern, include=True)
        for pattern in self.cfg.scope_deny:
            self.scope.add_rule(pattern, include=False)
        self._hooks: dict[str, list[Callable]] = {}
        self.findings: list[Finding] = []
        self.errors: list[str] = []

        # Sync limiter for legacy compatibility
        self.rate_limiter = SyncRateLimiter()
        
        # Unrestricted mode state
        self._unrestricted_mode: bool = False
        self._unrestricted_scope_bypass: bool = False
        self._unrestricted_authorization_bypass: bool = False
        self._unrestricted_execution_time: float = 3600.0
        self._start_time: float | None = None
        self.authorization: object | None = None
        self._active_modules: set[str] = set()
        # Actions the operator has granted for this run (--approve).
        self.approved_actions: set[str] = set()
        # Per-target wall clock, keyed by "host:port", so reports can show real durations.
        self.durations: dict[str, float] = {}

    def approve_actions(self, names) -> None:
        """Grant a standing approval for named unrestricted actions in this process."""
        self.approved_actions.update(names)

    def enable_unrestricted_mode(
        self,
        scope_bypass: bool = True,
        authorization_bypass: bool = True,
        execution_time: float | None = None,
    ) -> None:
        """Enable unrestricted mode for arbitrary code execution."""
        from .agent.authorization import AuthorizationManager

        self._unrestricted_mode = True
        self._unrestricted_scope_bypass = scope_bypass
        self._unrestricted_authorization_bypass = authorization_bypass
        if execution_time is not None:
            self._unrestricted_execution_time = execution_time
        self._start_time = time.perf_counter()
        register_unrestricted_modules()
        self.authorization = AuthorizationManager(
            approval_required=self.cfg.unrestricted_approval_required,
            approval_timeout=self.cfg.unrestricted_approval_timeout,
            cfg=self.cfg,
        )
        if authorization_bypass:
            self.authorization.enable_unrestricted_mode()
        # Approval and authorization bypass are separate switches: enabling the bypass
        # must not also silently drop the approval gate when config asks for it.
        self.authorization.set_approval_required(self.cfg.unrestricted_approval_required)

    def disable_unrestricted_mode(self) -> None:
        """Disable unrestricted mode."""
        self._unrestricted_mode = False
        self._unrestricted_scope_bypass = False
        self._unrestricted_authorization_bypass = False
        self._start_time = None
        self.authorization = None

    def is_unrestricted_mode(self) -> bool:
        """Check if unrestricted mode is enabled."""
        return self._unrestricted_mode

    def is_scope_bypassed(self) -> bool:
        """Check if scope checks are bypassed."""
        return self._unrestricted_scope_bypass

    def is_authorization_bypassed(self) -> bool:
        """Check if authorization checks are bypassed."""
        return self._unrestricted_authorization_bypass

    def get_remaining_execution_time(self) -> float:
        """Get remaining execution time in unrestricted mode."""
        if not self._start_time:
            return float('inf')
        elapsed = time.perf_counter() - self._start_time
        return max(0, self._unrestricted_execution_time - elapsed)

    def add_hook(self, event: str, callback: Callable) -> None:
        self._hooks.setdefault(event, []).append(callback)

    def _trigger(self, event: str, *args, **kwargs) -> None:
        for cb in self._hooks.get(event, []):
            try:
                cb(*args, **kwargs)
            except Exception as e:
                self.errors.append(f"Hook {event} failed: {e}")

    async def scan_target(self, target: Target) -> list[Finding]:
        """Scan a single target asynchronously."""
        # In unrestricted mode, bypass scope checks
        if self._unrestricted_mode and self._unrestricted_scope_bypass:
            pass  # Allow all targets
        elif not self.scope.is_in_scope(target):
            self.errors.append(f"Target {target.host} not in scope")
            return []

        self._trigger("scan_start", target)
        start = time.perf_counter()

        # Session manager
        session = None
        if self.cfg.auth:
            session = SessionManager(self.cfg.auth)

        # Net client
        async_limiter = AsyncRateLimiter()
        async with Net(self.cfg, async_limiter, session) as net:
            ctx = ScanContext(
                target=target,
                cfg=self.cfg,
                net=net,
                scope=self.scope,
                session=session,
                engine=self,
                emit=self._make_emitter(target),
                authorization=self.authorization,
            )

            await self._run_modules(ctx)

            # Run Nuclei templates if loaded
            if self.nuclei_lib and self.nuclei_lib.templates:
                await self._run_nuclei(ctx)

        duration = time.perf_counter() - start
        self.durations[f"{target.host}:{target.port}"] = duration
        self._trigger("scan_complete", target, duration)
        return [f for f in self.findings if f.target.host == target.host]

    def _module_plan(self, target: Target) -> list[ModuleMeta]:
        """Pick what to run. Unrestricted raises the intensity ceiling instead of dropping filters."""
        categories = list(CATEGORIES)
        kinds = (target.kind, "url") if self._unrestricted_mode else (target.kind,)
        max_intensity = max(INTENSITY.values()) if self._unrestricted_mode else self.cfg.intensity_level
        plan = select(
            categories=categories,
            kinds=kinds,
            max_intensity=max_intensity,
            only=self.cfg.only or None,
        )
        # unrestricted_agent already fetches and runs the whole toolchain; running the
        # single-tool module beside it would sweep the same tools twice.
        names = {m.name for m in plan}
        if "unrestricted_agent" in names:
            plan = [m for m in plan if m.name != "unrestricted_exploit_tool"]
        return plan

    async def _run_modules(self, ctx: ScanContext) -> None:
        """Run the resolved modules once each, skips and failures recorded separately."""
        for meta in self._module_plan(ctx.target):
            if meta.name in self._active_modules:
                self.errors.append(f"Module {meta.name} skipped: already running (recursion guard)")
                continue
            if self._start_time is not None and self.get_remaining_execution_time() <= 0:
                self.errors.append("Execution time budget exhausted; remaining modules skipped")
                break
            self._active_modules.add(meta.name)
            try:
                await meta.run(ctx)
            except SkipModule as skip:
                self._trigger("module_skip", meta.name, str(skip))
            except Exception as e:
                self.errors.append(f"Module {meta.name} failed: {e}")
            finally:
                self._active_modules.discard(meta.name)

    def _make_emitter(self, target: Target) -> Callable[[Finding], None]:
        def emit(finding: Finding) -> None:
            finding.target = target
            self.findings.append(finding)
        return emit

    async def _run_nuclei(self, ctx: ScanContext) -> None:
        base_url = ctx.target.url.rstrip("/")
        for tmpl_id, tmpl in self.nuclei_lib.templates.items():
            for req in tmpl.requests:
                for rel_path in req.paths:
                    target_url = rel_path.replace("{{BaseURL}}", base_url)
                    if not target_url.startswith("http"):
                        target_url = f"{base_url}/{target_url.lstrip('/')}"

                    resp = await ctx.net.request(
                        req.method,
                        target_url,
                        headers=req.headers,
                        data=req.body if req.body else None,
                    )

                    if resp.ok and req.evaluate_response(resp):
                        ctx.emit(Finding(
                            module=f"nuclei:{tmpl.id}",
                            title=tmpl.name,
                            severity=tmpl.severity,
                            target=target_url,
                            description=tmpl.description or f"Matched Nuclei template {tmpl.id}",
                            evidence=Evidence(request=resp.request_dump, response=resp.dump(800)),
                            tags=["nuclei"] + tmpl.tags,
                        ))
                        if req.stop_at_first_match:
                            break
                if tmpl.stop_at_first_match:
                    break

    async def scan_targets(self, targets: list[Target], max_concurrent: int = 8) -> list[tuple[Target, list[Finding]]]:
        """Scan multiple targets concurrently."""
        sem = asyncio.Semaphore(max_concurrent)

        async def run_one(t: Target) -> tuple[Target, list[Finding]]:
            async with sem:
                return t, await self.scan_target(t)

        return await asyncio.gather(*(run_one(t) for t in targets))

    async def scan_from_strings(self, target_strings: list[str]) -> list[tuple[Target, list[Finding]]]:
        """Scan targets from string list; a bare host expands over cfg.default_ports when set."""
        targets = []
        for ts in target_strings:
            if '://' in ts:
                from urllib.parse import urlparse
                p = urlparse(ts)
                targets.append(Target(url=ts, host=p.hostname or "", port=p.port or (443 if p.scheme == "https" else 80)))
            elif ':' in ts and not ts.startswith('['):
                host, port = ts.rsplit(':', 1)
                try:
                    targets.append(Target(host=host, port=int(port)))
                except ValueError:
                    targets.append(Target(host=ts))
            else:
                for port in (self.cfg.default_ports or [80]):
                    targets.append(Target(host=ts, port=port))
        return await self.scan_targets(targets)

    def get_all_findings(self) -> list[Finding]:
        return self.findings

    def get_findings_by_severity(self, severity: Severity) -> list[Finding]:
        return [f for f in self.findings if f.severity == severity]

    def clear_results(self) -> None:
        self.findings.clear()
        self.errors.clear()