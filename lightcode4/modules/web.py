"""Web application security testing (XSS, SQLi, path traversal, header checks)."""
from __future__ import annotations

import asyncio
import re
from dataclasses import dataclass
from urllib.parse import urljoin, urlparse, parse_qs

from ..models import Evidence, Finding, Severity
from ..registry import module


@dataclass(slots=True)
class Param:
    name: str
    value: str
    kind: str  # "query" | "form" | "json"
    url: str
    method: str = "GET"
    data: dict | None = None


async def harvest_params(ctx) -> list[Param]:
    """Discover parameters by probing common names and parsing forms."""
    params: list[Param] = []
    base = ctx.target.url
    # Query params from wordlist
    wordlist = ctx.cfg.wordlist("params.txt") or ["q", "search", "id", "page", "file", "path", "redirect", "next", "url", "callback"]
    canary = "lc4_param_probe_9182"
    for p in wordlist[:20]:
        sep = "&" if "?" in base else "?"
        url = f"{base}{sep}{p}={canary}"
        resp = await ctx.net.get(url)
        if resp.ok and canary in resp.text:
            params.append(Param(name=p, value=canary, kind="query", url=url, method="GET"))
    # Parse forms from HTML
    resp = await ctx.net.get(base)
    if not resp.ok:
        return params
    # Very simple form parsing
    for form_match in re.finditer(r'<form[^>]*action=["\']?([^"\'>\s]*)["\']?[^>]*method=["\']?([^"\'>\s]*)["\']?[^>]*>(.*?)</form>', resp.text, re.I | re.S):
        action, method, body = form_match.groups()
        action = action or base
        method = (method or "GET").upper()
        if not action.startswith("http"):
            action = urljoin(base, action)
        for inp in re.finditer(r'<(?:input|textarea|select)[^>]*name=["\']([^"\']+)["\'][^>]*>', body, re.I):
            name = inp.group(1)
            params.append(Param(name=name, value="test", kind="form", url=action, method=method))
    return params


@module("dir_enum", "web", "Directory and file enumeration using wordlists", targets="url")
async def dir_enum(ctx) -> None:
    paths = ctx.cfg.wordlist("dirs.txt") or ["admin", "api", "backup", "config", "login", "test"]
    base_url = ctx.target.url.rstrip("/")

    found = []
    for path in paths[:30]:
        target_url = f"{base_url}/{path.lstrip('/')}"
        resp = await ctx.net.get(target_url)
        if resp.ok and resp.status < 400:
            found.append({"path": path, "status": resp.status, "length": len(resp.text)})

    if found:
        ctx.emit(Finding(
            module="dir_enum",
            title=f"Discovered {len(found)} accessible paths",
            severity=Severity.INFO,
            target=ctx.target.url,
            description="Enumerated accessible directories and endpoints.",
            evidence=Evidence(extra={"paths": found}),
            tags=["web", "enumeration"],
        ))


@module("param_reflection", "web", "Parameter discovery and reflection analysis", targets="url")
async def param_reflection(ctx) -> None:
    params = ctx.cfg.wordlist("params.txt") or ["q", "search", "id", "page", "file", "path", "redirect"]
    base_url = ctx.target.url
    canary = "lightcode4_canary_reflection_8923"

    reflected = []
    for param in params[:15]:
        sep = "&" if "?" in base_url else "?"
        url = f"{base_url}{sep}{param}={canary}"
        resp = await ctx.net.get(url)
        if resp.ok and canary in resp.text:
            reflected.append(param)

    if reflected:
        ctx.emit(Finding(
            module="param_reflection",
            title=f"Reflected input parameters: {', '.join(reflected)}",
            severity=Severity.LOW,
            target=ctx.target.url,
            cwe="CWE-79",
            description="Parameters reflect input back into responses without sanitization.",
            remediation="Apply context-aware HTML entity encoding to user input before rendering.",
            evidence=Evidence(extra={"reflected_params": reflected}),
            tags=["xss", "reflection"],
        ))