"""Defensive hardening checks (WAF, CSP, HSTS, cookies, etc.)."""
from __future__ import annotations

from ..models import Evidence, Finding, Severity
from ..registry import module


@module("waf", "defense", "Detect WAF/CDN presence and bypass resilience", targets="url", passive=True)
async def waf(ctx) -> None:
    resp = await ctx.net.get(ctx.target.url)
    if not resp.ok:
        return
    headers = {k.lower(): v for k, v in resp.headers.items()}
    server = headers.get("server", "")
    cdn_hits = [h for h in ("cf-ray", "x-sucuri-id", "x-sucuri-cache", "x-waf-status",
                              "x-waf-event", "server-timing", "x-cdn", "x-azure-ref", "x-fw-resp-code") if h in headers]
    if cdn_hits:
        ctx.emit(Finding(
            module="waf", title=f"WAF/CDN detected: {', '.join(cdn_hits)}",
            severity=Severity.INFO, target=ctx.target.url, confidence="firm",
            description=f"Headers indicate a protective layer: {server or 'unknown'}.",
            remediation="Verify WAF rules are active and tuned; test bypass resilience.",
            evidence=Evidence(request=resp.request_dump, response=resp.dump(800),
                              extra={"headers": cdn_hits, "server": server}),
            tags=["waf", "cdn"],
        ))


@module("hsts", "defense", "Check HSTS header and preload eligibility", targets="url", passive=True)
async def hsts(ctx) -> None:
    resp = await ctx.net.get(ctx.target.url)
    if not resp.ok:
        return
    hsts = resp.header("strict-transport-security")
    if not hsts:
        ctx.emit(Finding(
            module="hsts", title="Missing HSTS header",
            severity=Severity.MEDIUM, target=ctx.target.url, cwe="CWE-523", confidence="firm",
            description="No Strict-Transport-Security header; HTTPS downgrade possible.",
            remediation="Add HSTS with max-age >= 31536000, includeSubDomains, and consider preload.",
            evidence=Evidence(request=resp.request_dump, response=resp.dump(400)),
            tags=["hsts", "tls"],
        ))
        return
    max_age = 0
    for part in hsts.split(";"):
        if "max-age" in part:
            try:
                max_age = int(part.split("=")[1].strip())
            except Exception:
                pass
    if max_age < 31536000:
        ctx.emit(Finding(
            module="hsts", title=f"HSTS max-age too low ({max_age}s)",
            severity=Severity.LOW, target=ctx.target.url, cwe="CWE-523", confidence="firm",
            description="HSTS max-age is below 1 year; consider increasing.",
            remediation="Set max-age >= 31536000 and includeSubDomains.",
            evidence=Evidence(extra={"max_age": max_age}),
            tags=["hsts"],
        ))


@module("csp", "defense", "Evaluate Content-Security-Policy", targets="url", passive=True)
async def csp(ctx) -> None:
    resp = await ctx.net.get(ctx.target.url)
    if not resp.ok:
        return
    csp = resp.header("content-security-policy") or resp.header("content-security-policy-report-only")
    if not csp:
        ctx.emit(Finding(
            module="csp", title="Missing Content-Security-Policy",
            severity=Severity.MEDIUM, target=ctx.target.url, cwe="CWE-693", confidence="firm",
            description="No CSP header; XSS mitigation relies solely on output encoding.",
            remediation="Deploy a strict CSP with nonce/hash-based script allowlist; start with report-only.",
            evidence=Evidence(request=resp.request_dump, response=resp.dump(400)),
            tags=["csp", "xss"],
        ))
        return
    issues = []
    if "'unsafe-inline'" in csp:
        issues.append("unsafe-inline")
    if "'unsafe-eval'" in csp:
        issues.append("unsafe-eval")
    if "*" in csp and "default-src" not in csp and "script-src" not in csp:
        issues.append("wildcard without directive")
    if issues:
        ctx.emit(Finding(
            module="csp", title=f"CSP has relaxations: {', '.join(issues)}",
            severity=Severity.LOW, target=ctx.target.url, cwe="CWE-693", confidence="firm",
            description=f"Policy includes: {', '.join(issues)}.",
            remediation="Tighten CSP; prefer nonces/hashes over 'unsafe-*' directives.",
            evidence=Evidence(extra={"policy": csp, "issues": issues}),
            tags=["csp"],
        ))


@module("cookies", "defense", "Cookie security flags audit", targets="url", passive=True)
async def cookies(ctx) -> None:
    resp = await ctx.net.get(ctx.target.url)
    if not resp.ok:
        return
    set_cookie = resp.header("set-cookie")
    if not set_cookie:
        return
    for raw in set_cookie.split(","):
        raw = raw.strip()
        name = raw.split("=")[0] if "=" in raw else raw
        flags = {
            "secure": "secure" in raw.lower(),
            "httponly": "httponly" in raw.lower(),
            "samesite": "samesite" in raw.lower(),
        }
        missing = [k for k, v in flags.items() if not v]
        if missing:
            sev = Severity.MEDIUM if "secure" in missing else Severity.LOW
            ctx.emit(Finding(
                module="cookies", title=f"Cookie '{name}' missing flags: {', '.join(missing)}",
                severity=sev, target=ctx.target.url, cwe="CWE-614", confidence="firm",
                description=f"Cookie lacks {', '.join(missing)} attribute(s).",
                remediation="Set Secure, HttpOnly, and SameSite=Strict/Lax on all session cookies.",
                evidence=Evidence(extra={"cookie": name, "missing": missing, "raw": raw[:200]}),
                tags=["cookies", "session"],
            ))


@module("cors", "defense", "CORS misconfiguration check", targets="url", passive=True)
async def cors(ctx) -> None:
    resp = await ctx.net.get(ctx.target.url, headers={"Origin": "https://evil.example"})
    if not resp.ok:
        return
    acao = resp.header("access-control-allow-origin")
    if not acao:
        return
    if acao == "*":
        creds = resp.header("access-control-allow-credentials")
        sev = Severity.HIGH if creds == "true" else Severity.MEDIUM
        ctx.emit(Finding(
            module="cors", title="Wildcard CORS with credentials" if creds == "true" else "Wildcard CORS",
            severity=sev, target=ctx.target.url, cwe="CWE-942", confidence="firm",
            description=f"ACAO: {acao}, credentials: {creds or 'unset'}",
            remediation="Reflect specific trusted origins; never use * with credentials.",
            evidence=Evidence(request=resp.request_dump, response=resp.dump(400),
                              extra={"acao": acao, "credentials": creds}),
            tags=["cors"],
        ))
    elif acao == "https://evil.example":
        ctx.emit(Finding(
            module="cors", title="CORS reflects arbitrary origin",
            severity=Severity.HIGH, target=ctx.target.url, cwe="CWE-942", confidence="firm",
            description="Server echoes the request Origin verbatim.",
            remediation="Validate Origin against an explicit allowlist.",
            evidence=Evidence(request=resp.request_dump, response=resp.dump(400),
                              extra={"acao": acao}),
            tags=["cors"],
        ))