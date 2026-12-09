"""Execute imported Nuclei templates through the framework transport."""
from __future__ import annotations

from ..models import Evidence, Finding, Severity
from ..nuclei import NucleiLibrary
from ..registry import module


@module("nuclei_runner", "vuln", "Run loaded Nuclei YAML templates against web targets", targets="url")
async def run_nuclei_templates(ctx) -> None:
    lib = ctx.engine.nuclei_lib if hasattr(ctx.engine, "nuclei_lib") else None
    if not lib or not lib.templates:
        return

    base_url = ctx.target.url.rstrip("/")

    for tmpl_id, tmpl in lib.templates.items():
        matched_any = False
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
                    matched_any = True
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

            if matched_any and tmpl.stop_at_first_match:
                break
