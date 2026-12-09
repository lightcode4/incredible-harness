"""Differential injection testing. Every test is gated behind a stable double baseline."""
from __future__ import annotations

import asyncio
import json
import os
import re
from urllib.parse import urlencode, urlsplit, urlunsplit

from ..models import Evidence, Finding, Severity
from ..registry import module
from .web import Param, harvest_params

MARK = "LC4MARK"


def payloads(cfg, key: str):
    with open(os.path.join(cfg.data_dir, "payloads.json"), encoding="utf-8") as fh:
        return json.load(fh)[key]


def _norm(text: str) -> str:
    return re.sub(r"\s+", " ", text)


async def send(ctx, param: Param, value: str):
    if param.kind == "query":
        parts = urlsplit(param.url)
        pairs = []
        for chunk in parts.query.split("&") if parts.query else []:
            k, _, v = chunk.partition("=")
            pairs.append((k, value if k == param.name else v))
        if not any(k == param.name for k, _ in pairs):
            pairs.append((param.name, value))
        url = urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(pairs), parts.fragment))
        return await ctx.net.get(url)
    data = dict(param.data or {})
    data[param.name] = value
    return await ctx.net.request(param.method, param.url, data=data)


async def baseline(ctx, param: Param):
    first = await send(ctx, param, param.value)
    await asyncio.sleep(0.15)
    second = await send(ctx, param, param.value)
    return first, second


def stable(a, b) -> bool:
    if not a.ok or not b.ok:
        return False
    return a.status == b.status and abs(len(a.text) - len(b.text)) < max(12, len(a.text) * 0.02)


def finding(ctx, param: Param, resp, title, severity, cwe, description, remediation, confidence="firm", extra=None):
    return Finding(
        module="inject", title=title, severity=severity, target=param.url,
        cwe=cwe, confidence=confidence, description=description, remediation=remediation,
        evidence=Evidence(request=resp.request_dump, response=resp.dump(1500), extra=extra or {}),
        tags=["injection", param.name],
    )


async def test_sqli(ctx, param, base) -> list[Finding]:
    out = []
    data = payloads(ctx.cfg, "sqli")

    for payload in data["error"]:
        resp = await send(ctx, param, payload)
        if not resp.ok:
            continue
        if any(sig.lower() in resp.text.lower() for sig in data["signatures"]):
            out.append(finding(
                ctx, param, resp, f"SQL injection (error-based) in '{param.name}'",
                Severity.HIGH, "CWE-89",
                f"Injecting {payload!r} produced a database error signature, so input reaches the SQL parser unescaped.",
                "Use parameterized queries; never concatenate input into SQL.",
                extra={"payload": payload, "param": param.name},
            ))
            return out

    for true_payload, false_payload in data["boolean"]:
        true_resp = await send(ctx, param, true_payload)
        false_resp = await send(ctx, param, false_payload)
        if not true_resp.ok or not false_resp.ok:
            continue
        if true_resp.status != false_resp.status:
            continue
        delta = abs(len(true_resp.text) - len(false_resp.text))
        if delta > max(25, len(base.text) * 0.06) and abs(len(true_resp.text) - len(base.text)) < delta:
            out.append(finding(
                ctx, param, true_resp, f"SQL injection (boolean-based) in '{param.name}'",
                Severity.HIGH, "CWE-89",
                "A true/false predicate pair produced materially different response sizes, indicating the condition is evaluated by the database.",
                "Use parameterized queries.",
                extra={"true": true_payload, "false": false_payload, "delta": delta, "param": param.name},
            ))
            return out

    if ctx.cfg.intensity_level >= 1:
        for pair in data["time"]:
            payload, flavour = pair
            resp = await send(ctx, param, payload)
            if not resp.ok:
                continue
            if resp.elapsed > base.elapsed + 3.2:
                out.append(finding(
                    ctx, param, resp, f"SQL injection (time-based, {flavour}) in '{param.name}'",
                    Severity.HIGH, "CWE-89",
                    f"Payload {payload!r} added roughly {resp.elapsed - base.elapsed:.1f}s of latency versus baseline.",
                    "Use parameterized queries.",
                    confidence="firm", extra={"payload": payload, "param": param.name},
                ))
                return out
    return out


async def test_xss(ctx, param, base) -> list[Finding]:
    data = payloads(ctx.cfg, "xss")
    canary = data["canary"]
    probe = await send(ctx, param, canary)
    if not probe.ok or canary not in probe.text:
        return []
    for payload in data["payloads"]:
        resp = await send(ctx, param, payload)
        if not resp.ok:
            continue
        needle = payload.split(canary, 1)[1]
        if needle and needle in resp.text:
            return [finding(
                ctx, param, resp, f"Reflected XSS in '{param.name}'",
                Severity.MEDIUM, "CWE-79",
                f"The payload {payload!r} was reflected without HTML encoding, so the browser will parse it as markup.",
                "Context-aware output encoding plus a strict CSP.",
                extra={"payload": payload, "param": param.name},
            )]
    return []


async def test_lfi(ctx, param, base) -> list[Finding]:
    data = payloads(ctx.cfg, "lfi")
    for payload in data["payloads"]:
        resp = await send(ctx, param, payload)
        if not resp.ok:
            continue
        if any(sig in resp.text for sig in data["signatures"]):
            return [finding(
                ctx, param, resp, f"Path traversal / LFI in '{param.name}'",
                Severity.HIGH, "CWE-22",
                f"Payload {payload!r} returned local file content.",
                "Resolve against a canonical base path, reject '..', and use an allowlist of includable files.",
                extra={"payload": payload, "param": param.name},
            )]
    return []


async def test_ssti(ctx, param, base) -> list[Finding]:
    data = payloads(ctx.cfg, "ssti")
    for payload in data["payloads"]:
        resp = await send(ctx, param, payload)
        if not resp.ok:
            continue
        if payload in resp.text:
            continue
        for sig in data["signatures"]:
            if sig in resp.text:
                return [finding(
                    ctx, param, resp, f"Server-side template injection in '{param.name}'",
                    Severity.HIGH, "CWE-1336",
                    f"Template expression {payload!r} was evaluated server-side (result {sig!r} rendered).",
                    "Render user input as data, not as template source; sandbox the template engine.",
                    extra={"payload": payload, "param": param.name},
                )]
    return []


async def test_cmdi(ctx, param, base) -> list[Finding]:
    data = payloads(ctx.cfg, "cmdi")
    for payload in data["payloads"]:
        resp = await send(ctx, param, payload)
        if not resp.ok:
            continue
        if MARK in resp.text and MARK not in payload:
            return [finding(
                ctx, param, resp, f"OS command injection in '{param.name}'",
                Severity.HIGH, "CWE-78",
                f"Shell metacharacters in {payload!r} caused the marker {MARK} to be echoed by the shell.",
                "Quote arguments, avoid a shell, and validate against an allowlist.",
                extra={"payload": payload, "param": param.name},
            )]
    return []


async def test_redirect(ctx, param, base) -> list[Finding]:
    data = payloads(ctx.cfg, "redirect")
    if param.name.lower() not in {"redirect", "next", "url", "return", "returnurl", "dest", "destination",
                                  "continue", "target", "r", "to", "callback", "goto", "link"}:
        return []
    for payload in data["payloads"]:
        resp = await send(ctx, param, payload)
        if not resp.ok or resp.status not in (301, 302, 303, 307, 308):
            continue
        location = resp.header("location")
        if any(sig in location for sig in data["signatures"]):
            return [finding(
                ctx, param, resp, f"Open redirect in '{param.name}'",
                Severity.LOW, "CWE-601",
                f"The Location header follows the supplied host ({location}).",
                "Constrain redirect targets to an allowlist or relative paths only.",
                extra={"payload": payload, "location": location},
            )]
    return []


async def test_ssrf(ctx, param, base) -> list[Finding]:
    if not re.search(r"(url|uri|src|dest|target|host|path|link|image|img|feed|proxy|callback)", param.name, re.I):
        return []
    data = payloads(ctx.cfg, "ssrf")
    for payload in data["payloads"]:
        resp = await send(ctx, param, payload)
        if not resp.ok:
            continue
        if payload in resp.text:
            continue
        hits = sum(1 for sig in data["signatures"] if sig.lower() in resp.text.lower())
        delta = abs(len(resp.text) - len(base.text))
        if hits >= 1 and delta > 20:
            return [finding(
                ctx, param, resp, f"Possible SSRF in '{param.name}'",
                Severity.MEDIUM, "CWE-918",
                f"Server fetched {payload!r} and the response changed accordingly.",
                "Allowlist egress destinations and block link-local/metadata ranges.",
                confidence="tentative", extra={"payload": payload},
            )]
    return []


TESTS = (test_sqli, test_xss, test_lfi, test_ssti, test_cmdi, test_redirect, test_ssrf)


@module("inject", "inject", "Differential SQLi/XSS/LFI/SSTI/CMDi/SSRF/redirect testing", targets="url")
async def inject(ctx) -> None:
    params = getattr(ctx.target, "params", None) or await harvest_params(ctx)
    if not params:
        return
    for param in params:
        first, second = await baseline(ctx, param)
        if not stable(first, second):
            continue
        for test in TESTS:
            try:
                results = await test(ctx, param, first)
            except Exception:
                continue
            for result in results:
                ctx.emit(result)