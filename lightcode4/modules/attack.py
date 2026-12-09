"""Active proof-of-concept helpers (opt-in, bounded)."""
from __future__ import annotations

import re

from ..models import Evidence, Finding, Severity
from ..registry import module


@module("auth_bypass", "attack", "Login/auth bypass proofs (opt-in)", targets="url", passive=False)
async def auth_bypass(ctx) -> None:
    if not ctx.cfg.allow_active:
        return
    resp = await ctx.net.get(ctx.target.url)
    if not resp.ok or "login" not in resp.text.lower():
        return
    for cookie in ("session=admin", "role=admin", "is_admin=true", "admin=1"):
        test = await ctx.net.get(ctx.target.url, headers={"Cookie": cookie})
        if test.ok and test.status == 200 and len(test.text) > len(resp.text) * 1.1:
            ctx.emit(Finding(
                module="auth_bypass", title="Possible auth bypass via cookie manipulation",
                severity=Severity.HIGH, target=ctx.target.url, cwe="CWE-287", confidence="firm",
                description=f"Cookie {cookie!r} granted elevated access.",
                remediation="Enforce server-side authorization checks; never trust client-supplied roles.",
                evidence=Evidence(request=test.request_dump, response=test.dump(1500),
                                  extra={"cookie": cookie}),
                tags=["auth", "bypass"],
            ))
            break


@module("idor", "attack", "IDOR probe on numeric IDs (opt-in)", targets="url", passive=False)
async def idor(ctx) -> None:
    if not ctx.cfg.allow_active:
        return
    from ..modules.inject import harvest_params
    params = await harvest_params(ctx)
    id_params = [p for p in params if re.search(r"(^|_)id$|^(user|account|order|invoice|record|doc)_[0-9]+$", p.name, re.I)]
    if not id_params:
        return
    base = await ctx.net.get(ctx.target.url)
    if not base.ok:
        return
    for param in id_params[:3]:
        for delta in (-1, 1):
            try:
                next_id = str(int(param.value) + delta)
            except Exception:
                continue
            test = await ctx.net.get(ctx.target.url.replace(param.value, next_id))
            if test.ok and test.status == 200 and abs(len(test.text) - len(base.text)) > 50:
                ctx.emit(Finding(
                    module="idor", title=f"Possible IDOR on parameter '{param.name}'",
                    severity=Severity.MEDIUM, target=ctx.target.url, cwe="CWE-639", confidence="tentative",
                    description=f"Changing {param.name} from {param.value} to {next_id} returned different data.",
                    remediation="Enforce object-level authorization; never expose direct object references.",
                    evidence=Evidence(request=test.request_dump, response=test.dump(1500),
                                      extra={"param": param.name, "original": param.value, "tested": next_id}),
                    tags=["idor", "authz"],
                ))
                break