"""CVE correlation and subdomain takeover detection."""
from __future__ import annotations

import asyncio
import json
import re

from ..models import Evidence, Finding, Severity
from ..netutil import resolve
from ..registry import module

TAKEOVER = {
    "s3.amazonaws.com": "NoSuchBucket",
    "github.io": "There isn't a GitHub Pages site here",
    "herokuapp.com": "No such app",
    "azurewebsites.net": "404 Web Site not found",
    "cloudfront.net": "Bad request",
    "fastly.net": "Fastly error: unknown domain",
    "pantheonsite.io": "The gods are wise",
    "readme.io": "Project doesnt exist",
    "surge.sh": "project not found",
    "bitbucket.io": "Repository not found",
    "netlify.app": "Not found - Request ID",
    "vercel.app": "The deployment could not be found",
}


@module("takeover", "vuln", "Check dangling DNS for takeover-prone providers", targets="host", intensity="normal")
async def takeover(ctx) -> None:
    host = ctx.target.host
    cnames = await resolve(host, "CNAME")
    if not cnames:
        return
    for cname in cnames:
        provider = next((p for p in TAKEOVER if cname.endswith(p)), None)
        if not provider:
            continue
        resp = await ctx.net.get(f"http://{host}/")
        body = resp.text[:4000] if resp.ok else ""
        signature = TAKEOVER[provider]
        if resp.status in (404, 403, 410) or signature.lower() in body.lower():
            ctx.emit(Finding(
                module="takeover", title=f"Possible subdomain takeover ({provider})",
                severity=Severity.HIGH, target=host, cwe="CWE-350", confidence="firm",
                description=f"{host} is a CNAME to {cname}, and the provider reports the backing resource is unclaimed.",
                remediation=f"Claim the resource at {provider} or remove the CNAME record.",
                evidence=Evidence(request=resp.request_dump, response=resp.dump(800),
                                   extra={"cname": cname, "signature": signature}),
                tags=["takeover", "dns"],
            ))
            return


def _version_tokens(text: str) -> list[str]:
    return re.findall(r"\b(\d+\.\d+(?:\.\d+)?)\b", text)


@module("cve_lookup", "vuln", "Correlate disclosed product versions with NVD CVEs", targets="url", intensity="normal")
async def cve_lookup(ctx) -> None:
    resp = await ctx.net.get(ctx.target.url)
    if not resp.ok:
        return
    server = resp.header("server")
    powered = resp.header("x-powered-by")
    candidates = " ".join(x for x in (server, powered) if x)
    if not candidates:
        return
    products = []
    for raw in (server, powered):
        if not raw:
            continue
        name = re.split(r"[/\s(]", raw, maxsplit=1)[0]
        for version in _version_tokens(raw)[:2]:
            products.append(f"{name} {version}")
    if not products:
        return

    headers = {}
    if ctx.cfg.nvd_api_key:
        headers["apiKey"] = ctx.cfg.nvd_api_key

    for product in products[:3]:
        url = "https://services.nvd.nist.gov/rest/json/cves/2.0"
        result = await ctx.net.get(url, params={"keywordSearch": product, "resultsPerPage": 5}, headers=headers)
        if not result.ok or result.status != 200:
            continue
        try:
            data = json.loads(result.text)
        except Exception:
            continue
        for vuln in data.get("vulnerabilities", [])[:5]:
            cve = vuln.get("cve", {})
            cve_id = cve.get("id")
            if not cve_id:
                continue
            metrics = cve.get("metrics", {})
            score = None
            for key in ("cvssMetricV31", "cvssMetricV30", "cvssMetricV2"):
                if metrics.get(key):
                    score = metrics[key][0].get("cvssData", {}).get("baseScore")
                    break
            if score is None or score < 7.0:
                continue
            description = next(
                (d["value"] for d in cve.get("descriptions", []) if d.get("lang") == "en"), ""
            )[:500]
            ctx.emit(Finding(
                module="cve_lookup", title=f"{cve_id} affects {product}",
                severity=Severity.HIGH if score >= 9 else Severity.MEDIUM,
                target=ctx.target.url, cvss=float(score), confidence="tentative",
                description=f"NVD match for the disclosed banner. Confirm the exact build before trusting this. {description}",
                remediation=f"Upgrade or patch {product}; verify against the vendor advisory for {cve_id}.",
                refs=[f"https://nvd.nist.gov/vuln/detail/{cve_id}"],
                evidence=Evidence(extra={"product": product, "score": score, "banner": candidates}),
                tags=["cve", "patching"],
            ))
        await asyncio.sleep(0.6)