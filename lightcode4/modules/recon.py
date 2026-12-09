"""Passive reconnaissance. No payloads, minimal footprint."""
from __future__ import annotations

import asyncio
import re

from ..models import Evidence, Finding, Severity
from ..netutil import resolve, tls_meta, zone_transfer
from ..registry import module

TECH_SIGNATURES = {
    "wordpress": ["wp-content", "wp-includes", "/wp-json/"],
    "drupal": ["sites/default/files", "Drupal.settings", "X-Generator: Drupal"],
    "joomla": ["/media/system/js/", "Joomla!"],
    "laravel": ["laravel_session", "XSRF-TOKEN"],
    "django": ["csrfmiddlewaretoken", "__admin__"],
    "rails": ["_rails_session", "X-Runtime"],
    "spring": ["X-Application-Context", "Whitelabel Error Page"],
    "express": ["X-Powered-By: Express"],
    "php": ["PHPSESSID", "X-Powered-By: PHP"],
    "nginx": ["Server: nginx"],
    "apache": ["Server: Apache"],
    "iis": ["Server: Microsoft-IIS"],
    "cloudflare": ["cf-ray", "Server: cloudflare"],
    "react": ["__NEXT_DATA__", "react-dom"],
    "angular": ["ng-version", "ng-app"],
}

GENERATOR_RE = re.compile(r'<meta[^>]+name=["\']generator["\'][^>]+content=["\']([^"\']+)', re.I)


@module("dns_enum", "recon", "Enumerate A/AAAA/MX/NS/TXT/CAA records", passive=True, targets="host")
async def dns_enum(ctx) -> None:
    records: dict[str, list[str]] = {}
    for rtype in ("A", "AAAA", "MX", "NS", "TXT", "CAA"):
        values = await resolve(ctx.target.host, rtype)
        if values:
            records[rtype] = values
    if not records:
        return

    flat = " ".join(v for vals in records.values() for v in vals)
    ctx.emit(Finding(
        module="dns_enum", title="DNS record inventory", severity=Severity.INFO,
        target=ctx.target.host, confidence="certain",
        description="Public DNS records were enumerated to establish the external footprint.",
        evidence=Evidence(extra=records), tags=["recon", "dns"],
    ))

    if re.search(r"v=spf1\s+\+?all\b", flat):
        ctx.emit(Finding(
            module="dns_enum", title="SPF policy allows all senders (+all)",
            severity=Severity.LOW, target=ctx.target.host, cwe="CWE-290",
            description="SPF terminates with +all, so any host may send mail as this domain.",
            remediation="Replace +all with -all or ~all after inventorying legitimate senders.",
            evidence=Evidence(extra={"TXT": records.get("TXT", [])}), tags=["email", "spoofing"],
        ))
    if "TXT" in records and not any("v=DMARC1" in v for v in records.get("TXT", [])):
        dmarc = await resolve(f"_dmarc.{ctx.target.host}", "TXT")
        if not any("v=DMARC1" in v for v in dmarc):
            ctx.emit(Finding(
                module="dns_enum", title="No DMARC policy published",
                severity=Severity.LOW, target=ctx.target.host, cwe="CWE-290",
                description="No DMARC record was found for the domain, so receiver handling of SPF/DKIM failures is undefined.",
                remediation="Publish a DMARC record starting at p=none, then move to quarantine/reject.",
                tags=["email", "spoofing"],
            ))
    if "CAA" not in records:
        ctx.emit(Finding(
            module="dns_enum", title="No CAA record", severity=Severity.INFO,
            target=ctx.target.host, cwe="CWE-295",
            description="Without CAA, any public CA may issue certificates for this domain.",
            remediation="Publish CAA records restricting issuance to your CA(s).",
            tags=["tls"],
        ))


@module("zone_transfer", "recon", "Attempt AXFR against authoritative nameservers", passive=True, targets="host", intensity="normal")
async def axfr(ctx) -> None:
    hits = await zone_transfer(ctx.target.host)
    if hits:
        ctx.emit(Finding(
            module="zone_transfer", title="DNS zone transfer permitted",
            severity=Severity.MEDIUM, target=ctx.target.host, cwe="CWE-538",
            description="An authoritative nameserver answered AXFR, exposing the full zone.",
            remediation="Restrict AXFR to secondary nameservers by IP (allow-transfer).",
            evidence=Evidence(extra={"servers": hits}), tags=["dns", "exposure"],
        ))


@module("ct_logs", "recon", "Subdomains via certificate transparency logs", passive=True, targets="host")
async def ct_logs(ctx) -> None:
    domain = ctx.target.host
    resp = await ctx.net.get(f"https://crt.sh/?q=%25.{domain}&output=json")
    if not resp.ok or resp.status != 200:
        return
    import json

    try:
        rows = json.loads(resp.text)
    except Exception:
        return
    names: set[str] = set()
    for row in rows[:800]:
        for name in str(row.get("name_value", "")).splitlines():
            name = name.strip().lower().lstrip("*.")
            if name.endswith(domain) and name != domain:
                names.add(name)
    if not names:
        return
    ctx.emit(Finding(
        module="ct_logs", title=f"{len(names)} subdomains disclosed in CT logs",
        severity=Severity.INFO, target=domain, cwe="CWE-200",
        description="Certificate transparency logs reveal subdomains that may not be linked publicly.",
        remediation="Inventory the hosts, retire stale ones, and monitor CT for unexpected issuance.",
        evidence=Evidence(extra={"subdomains": sorted(names)[:120]}), tags=["recon", "subdomains"],
    ))


@module("fingerprint", "recon", "Identify server, framework, and generator metadata", passive=True, targets="url")
async def fingerprint(ctx) -> None:
    resp = await ctx.net.get(ctx.target.url)
    if not resp.ok:
        return
    haystack = (resp.text[:60000] + "\n" + "\n".join(f"{k}: {v}" for k, v in resp.headers.items())).lower()
    hits = [name for name, sigs in TECH_SIGNATURES.items() if any(s.lower() in haystack for s in sigs)]
    generator = GENERATOR_RE.search(resp.text)
    if generator:
        hits.append(f"generator:{generator.group(1)[:60]}")
    if not hits:
        return
    ctx.emit(Finding(
        module="fingerprint", title="Technology fingerprint", severity=Severity.INFO,
        target=ctx.target.url, confidence="firm",
        description="Observed stack indicators. Used to scope CVE lookups.",
        evidence=Evidence(request=resp.request_dump, response=resp.dump(1200), extra={"indicators": hits}),
        tags=["recon", "fingerprint"],
    ))


@module("robots_sitemap", "recon", "Parse robots.txt and sitemap.xml for hidden paths", passive=True, targets="url")
async def robots(ctx) -> None:
    found: dict[str, list[str]] = {}
    for path in ("/robots.txt", "/sitemap.xml"):
        resp = await ctx.net.get(ctx.target.url.split("/robots.txt")[0].rstrip("/") + path)
        if resp.ok and resp.status == 200 and len(resp.text) > 10:
            entries = [ln.strip() for ln in resp.text.splitlines() if ln.strip()][:60]
            found[path] = entries
    if not found:
        return
    ctx.emit(Finding(
        module="robots_sitemap", title="Disclosure files expose path inventory",
        severity=Severity.INFO, target=ctx.target.url,
        description="robots.txt/sitemap.xml enumerate paths that are often unlinked but reachable.",
        evidence=Evidence(extra=found), tags=["recon", "exposure"],
    ))