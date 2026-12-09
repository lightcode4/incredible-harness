"""DOM XSS detection through real sink instrumentation in a headless browser."""
from __future__ import annotations

import asyncio
from urllib.parse import parse_qs, urlencode, urlparse, urlunparse

from ..models import Evidence, Finding, Severity
from ..registry import module

MARKER = "lightcode4_domxss_canary"
PAYLOAD = f"<img src=x onerror=window.__domxss_hit='{MARKER}'>"

HOOK_SCRIPT = """
(() => {
  window.__domxss_events = [];
  const record = (sink, detail) => {
    window.__domxss_events.push({ sink, detail: String(detail).slice(0, 300) });
  };
  const origEval = window.eval;
  window.eval = function(src) {
    if (String(src).includes('lightcode4_domxss')) record('eval', src);
    return origEval.apply(this, arguments);
  };
  const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
  if (desc && desc.set) {
    const origSet = desc.set;
    Object.defineProperty(Element.prototype, 'innerHTML', {
      set: function(val) {
        if (String(val).includes('lightcode4_domxss')) record('innerHTML', val);
        return origSet.call(this, val);
      }
    });
  }
  const origOpen = window.open;
  window.open = function(url) {
    if (String(url).includes('lightcode4_domxss')) record('window.open', url);
    return origOpen.apply(this, arguments);
  };
})();
"""


@module("domxss", "web", "DOM XSS detection using Playwright sink hooks", targets="url")
async def domxss_scan(ctx) -> None:
    try:
        from playwright.async_api import async_playwright
    except ImportError:
        return

    parsed = urlparse(ctx.target.url)
    qs = parse_qs(parsed.query)
    test_urls = []

    if qs:
        for k in qs:
            qs_copy = dict(qs)
            qs_copy[k] = [PAYLOAD]
            new_query = urlencode(qs_copy, doseq=True)
            test_urls.append(urlunparse(parsed._replace(query=new_query)))
    else:
        fragment_url = urlunparse(parsed._replace(fragment=f"param={PAYLOAD}"))
        test_urls.append(fragment_url)

    async with async_playwright() as p:
        browser = await p.chromium.launch(headless=True)
        context = await browser.new_context()

        if ctx.session and ctx.session.is_active:
            cookies = []
            for k, v in ctx.session.jar.items():
                cookies.append({
                    "name": k, "value": v,
                    "domain": parsed.hostname or "", "path": "/"
                })
            if cookies:
                await context.add_cookies(cookies)

        page = await context.new_page()

        for target_url in test_urls:
            try:
                await page.add_init_script(HOOK_SCRIPT)
                await page.goto(target_url, timeout=12000, wait_until="domcontentloaded")
                await page.wait_for_timeout(1000)

                events = await page.evaluate("window.__domxss_events || []")
                canary = await page.evaluate("window.__domxss_hit || null")

                if canary == MARKER or events:
                    sinks = [e["sink"] for e in events] if events else ["DOM execution"]
                    ctx.emit(Finding(
                        module="domxss",
                        title=f"DOM XSS in {ctx.target.url}",
                        severity=Severity.HIGH,
                        target=target_url,
                        cwe="CWE-79",
                        confidence="certain",
                        description=f"Unsanitized input reached sink(s): {', '.join(set(sinks))}",
                        remediation="Sanitize location sources before passing to innerHTML, eval, or navigation sinks.",
                        evidence=Evidence(extra={"events": events, "url": target_url}),
                        tags=["xss", "dom", "browser"],
                    ))
            except Exception:
                pass

        await browser.close()
