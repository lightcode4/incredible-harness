"""Active network and transport-layer checks."""
from __future__ import annotations

import asyncio
import ssl

from ..models import Evidence, Finding, Severity
from ..netutil import tcp_probe, tls_meta
from ..registry import module

DANGEROUS_PORTS = {
    21: ("FTP", Severity.LOW, "Plaintext file transfer; prefer SFTP/FTPS."),
    23: ("Telnet", Severity.LOW, "Plaintext remote shell; disable or tunnel."),
    135: ("MSRPC", Severity.INFO, "Restrict RPC to management networks."),
    139: ("NetBIOS", Severity.LOW, "Legacy SMB over NetBIOS; restrict exposure."),
    445: ("SMB", Severity.MEDIUM, "SMB exposed to internet is a common ransomware path."),
    1433: ("MSSQL", Severity.MEDIUM, "Database directly reachable; restrict by allowlist."),
    3306: ("MySQL", Severity.MEDIUM, "Database directly reachable; bind to private interface."),
    5432: ("Postgres", Severity.MEDIUM, "Database directly reachable; restrict by allowlist."),
    6379: ("Redis", Severity.HIGH, "Redis often unauthenticated and internet-exposed."),
    9200: ("Elasticsearch", Severity.HIGH, "Elasticsearch frequently lacks auth."),
    11211: ("Memcached", Severity.HIGH, "Memcached amplifies and lacks auth."),
    27017: ("MongoDB", Severity.HIGH, "MongoDB default install has no auth."),
    2375: ("Docker API", Severity.CRITICAL, "Unauthenticated Docker API means host takeover."),
    5601: ("Kibana", Severity.MEDIUM, "Kibana exposure leaks indexed data."),
    15672: ("RabbitMQ mgmt", Severity.MEDIUM, "Management UI exposed."),
}


@module("portscan", "scan", "TCP connect scan of common ports with banner grab", targets="host")
async def portscan(ctx) -> None:
    ports = [int(p) for p in ctx.cfg.wordlist("ports.txt") if p.isdigit()]
    if ctx.cfg.intensity == "passive":
        ports = ports[:25]

    async def probe(port: int):
        return await tcp_probe(ctx.target.host, port, timeout=min(ctx.cfg.timeout, 4.0))

    results = await asyncio.gather(*(probe(p) for p in ports))
    open_ports = [r for r in results if r]

    if open_ports:
        ctx.emit(Finding(
            module="portscan", title=f"{len(open_ports)} open TCP ports",
            severity=Severity.INFO, target=ctx.target.host, confidence="certain",
            description="Reachable services were identified on the target host.",
            evidence=Evidence(extra={"open": open_ports}), tags=["network"],
        ))

    for entry in open_ports:
        meta = DANGEROUS_PORTS.get(entry["port"])
        if not meta:
            continue
        name, severity, fix = meta
        ctx.emit(Finding(
            module="portscan", title=f"Exposed service: {name} (tcp/{entry['port']})",
            severity=severity, target=f"{ctx.target.host}:{entry['port']}", confidence="firm",
            description=f"tcp/{entry['port']} ({name}) answered from the public internet.",
            remediation=fix,
            evidence=Evidence(extra={"banner": entry["banner"][:200]}), tags=["network", "exposure"],
        ))


@module("tls_audit", "scan", "TLS version, cipher, and certificate audit", targets="host")
async def tls_audit(ctx) -> None:
    port = ctx.target.port if ctx.target.port in (443, 8443) else 443
    meta = await tls_meta(ctx.target.host, port)
    if meta.get("error"):
        if ctx.target.protocol == "https":
            ctx.emit(Finding(
                module="tls_audit", title="TLS handshake failed", severity=Severity.MEDIUM,
                target=f"{ctx.target.host}:{port}", cwe="CWE-295",
                description=f"Could not complete a TLS handshake: {meta['error']}",
                remediation="Verify the certificate chain and supported protocol versions.",
                evidence=Evidence(extra=meta), tags=["tls"],
            ))
        return

    version = meta.get("version") or ""
    if version in ("TLSv1", "TLSv1.1", "SSLv3", "SSLv2"):
        ctx.emit(Finding(
            module="tls_audit", title=f"Legacy TLS negotiated ({version})",
            severity=Severity.MEDIUM, target=f"{ctx.target.host}:{port}", cwe="CWE-326",
            description="The handshake settled on a deprecated protocol version.",
            remediation="Disable TLS 1.0/1.1 and require TLS 1.2+ (prefer 1.3).",
            evidence=Evidence(extra=meta), tags=["tls", "crypto"],
        ))

    bits = meta.get("cipher_bits") or 0
    if isinstance(bits, int) and 0 < bits < 128:
        ctx.emit(Finding(
            module="tls_audit", title=f"Weak cipher strength ({bits} bit)",
            severity=Severity.MEDIUM, target=f"{ctx.target.host}:{port}", cwe="CWE-326",
            description="The negotiated cipher offers less than 128-bit strength.",
            remediation="Restrict cipher suites to AEAD 128-bit or better.",
            evidence=Evidence(extra=meta), tags=["tls", "crypto"],
        ))

    issuer = meta.get("issuer", {}) or {}
    org = (issuer.get("organizationName") or "").lower()
    cn = (issuer.get("commonName") or "").lower()
    if any(k in (org + cn) for k in ("let's encrypt", "zerossl", "buypass")):
        pass
    elif org or cn:
        ctx.emit(Finding(
            module="tls_audit", title="Certificate issued by a non-public CA",
            severity=Severity.LOW, target=f"{ctx.target.host}:{port}", cwe="CWE-295",
            description=f"Issuer appears to be {org or cn}, likely an internal CA. Clients without the root will fail.",
            remediation="Use a publicly trusted CA for internet-facing endpoints.",
            evidence=Evidence(extra=meta), tags=["tls"],
        ))

    san = meta.get("san", [])
    if san and ctx.target.host not in san and not any(s.startswith("*.") and ctx.target.host.endswith(s[1:]) for s in san):
        ctx.emit(Finding(
            module="tls_audit", title="Certificate name mismatch", severity=Severity.HIGH,
            target=f"{ctx.target.host}:{port}", cwe="CWE-295",
            description="The certificate SAN list does not cover the requested hostname.",
            remediation="Reissue the certificate with the correct SAN entries.",
            evidence=Evidence(extra={"san": san}), tags=["tls"],
        ))

    if meta.get("subject") or meta.get("san"):
        ctx.emit(Finding(
            module="tls_audit", title="Certificate metadata", severity=Severity.INFO,
            target=f"{ctx.target.host}:{port}", confidence="certain",
            description=f"Protocol {version}, cipher {meta.get('cipher')}, expires {meta.get('not_after')}.",
            evidence=Evidence(extra={k: meta[k] for k in ("subject", "issuer", "not_after") if k in meta}),
            tags=["tls"],
        ))


SECURITY_HEADERS = {
    "content-security-policy": (Severity.HIGH, "CSP", "Define a CSP that blocks inline script and external origins."),
    "strict-transport-security": (Severity.MEDIUM, "HSTS", "Send HSTS with a long max-age and includeSubDomains."),
    "x-content-type-options": (Severity.LOW, "nosniff", "Send X-Content-Type-Options: nosniff."),
    "x-frame-options": (Severity.MEDIUM, "framing", "Send X-Frame-Options: DENY or a frame-ancestors CSP."),
    "referrer-policy": (Severity.LOW, "referrer leakage", "Send Referrer-Policy: strict-origin-when-cross-origin."),
    "permissions-policy": (Severity.LOW, "feature exposure", "Restrict unused browser features via Permissions-Policy."),
    "cross-origin-opener-policy": (Severity.LOW, "cross-origin isolation", "Send COOP: same-origin."),
}


@module("header_audit", "scan", "Grade HTTP security headers", targets="url")
async def header_audit(ctx) -> None:
    resp = await ctx.net.get(ctx.target.url)
    if not resp.ok:
        return
    present = {k.lower(): v for k, v in resp.headers.items()}
    missing = {h: meta for h, meta in SECURITY_HEADERS.items() if h not in present}

    if missing:
        worst = max(meta[0].rank for meta in missing.values())
        severity = Severity.from_rank(worst) if worst else Severity.LOW
        ctx.emit(Finding(
            module="header_audit", title=f"{len(missing)} security headers missing",
            severity=severity, target=ctx.target.url, cwe="CWE-693", confidence="certain",
            description="Response omits headers that mitigate XSS, clickjacking, and transport downgrade.",
            remediation="; ".join(f"{meta[1]}: {meta[2]}" for meta in missing.values()),
            evidence=Evidence(request=resp.request_dump, response=resp.dump(900), extra={"missing": list(missing)}),
            tags=["headers", "hardening"],
        ))

    server = present.get("server", "")
    if server and any(ch.isdigit() for ch in server):
        ctx.emit(Finding(
            module="header_audit", title=f"Server version disclosed ({server})",
            severity=Severity.INFO, target=ctx.target.url, cwe="CWE-200",
            description="Version banners help attackers pick exploits.",
            remediation="Suppress or genericize the Server header (server_tokens off / ServerTokens Prod).",
            evidence=Evidence(response=resp.dump(500)), tags=["banner"],
        ))

    powered = present.get("x-powered-by", "")
    if powered:
        ctx.emit(Finding(
            module="header_audit", title=f"Framework version disclosed ({powered})",
            severity=Severity.INFO, target=ctx.target.url, cwe="CWE-200",
            description="X-Powered-By leaks the stack and often the version.",
            remediation="Disable X-Powered-By (expose_php Off / app.disable('x-powered-by')).",
            evidence=Evidence(response=resp.dump(500)), tags=["banner"],
        ))

    if ctx.target.protocol == "https" and "strict-transport-security" not in present:
        ctx.emit(Finding(
            module="header_audit", title="HSTS not enforced on HTTPS endpoint",
            severity=Severity.MEDIUM, target=ctx.target.url, cwe="CWE-319",
            description="Without HSTS the first request can be downgraded to plaintext.",
            remediation="Send Strict-Transport-Security: max-age=31536000; includeSubDomains; preload.",
            evidence=Evidence(response=resp.dump(600)), tags=["tls", "headers"],
        ))


@module("cookie_audit", "scan", "Check Set-Cookie flags", targets="url")
async def cookie_audit(ctx) -> None:
    resp = await ctx.net.get(ctx.target.url)
    if not resp.ok:
        return
    raw = resp.headers.get("set-cookie") or ""
    if not raw:
        return
    problems = []
    lowered = raw.lower()
    if "secure" not in lowered:
        problems.append(("missing Secure", Severity.MEDIUM))
    if "httponly" not in lowered:
        problems.append(("missing HttpOnly", Severity.MEDIUM))
    if "samesite" not in lowered:
        problems.append(("missing SameSite", Severity.LOW))
    if "samesite=none" in lowered and "secure" not in lowered:
        problems.append(("SameSite=None without Secure is dropped", Severity.MEDIUM))
    if not problems:
        return
    worst = max(p[1].rank for p in problems)
    ctx.emit(Finding(
        module="cookie_audit", title="Weak cookie attributes",
        severity=Severity.from_rank(worst), target=ctx.target.url, cwe="CWE-614", confidence="certain",
        description="Session cookies lack protections against theft and CSRF.",
        remediation="Set Secure, HttpOnly, and SameSite=Lax (or Strict) on all session cookies.",
        evidence=Evidence(response=resp.dump(700), extra={"issues": [p[0] for p in problems]}),
        tags=["cookies", "session"],
    ))