#!/usr/bin/env python3
"""Subdomain takeover checker — detects dangling DNS + cloud takeover.

L4 Cyber Security Lab — Python Assisted Tools
"""

import json, sys, socket, dns.resolver
from datetime import datetime, timezone
from urllib.request import Request, urlopen
from urllib.error import URLError, HTTPError

TAKEOVER_SIGNATURES = [
    {"service": "AWS S3",           "fingerprints": ["NoSuchBucket", "The specified bucket does not exist", "Code: NoSuchBucket"]},
    {"service": "AWS CloudFront",   "fingerprints": ["ERROR: The request could not be satisfied", "cloudfront.net", "X-Cache: Error from cloudfront"]},
    {"service": "Azure",            "fingerprints": ["404 Not Found", "The resource you are looking for has been removed", "Sorry, we can't find"]},
    {"service": "GitHub Pages",     "fingerprints": ["There isn't a GitHub Pages site here", "404: Not Found"]},
    {"service": "Heroku",           "fingerprints": ["No such app", "Heroku | No such app"]},
    {"service": "Shopify",          "fingerprints": ["Sorry, this shop is currently unavailable", "shopify.com/"]},
    {"service": "Tumblr",           "fingerprints": ["There's nothing here", "Whatever you were looking for doesn't currently exist"]},
    {"service": "WordPress",        "fingerprints": ["Domain mapping upgrade", "WordPress.com", "wpcom"]},
    {"service": "Fastly",           "fingerprints": ["Fastly error: unknown domain", "The request could not be satisfied"]},
    {"service": "Pantheon",         "fingerprints": ["The gods are angry", "pantheonsite.io"]},
    {"service": "Bitbucket",        "fingerprints": ["The repository has been disabled", "This repository is no longer available"]},
    {"service": "Campaign Monitor", "fingerprints": ["The resource you requested could not be found"]},
    {"service": "Cargo Collective", "fingerprints": ["404 Not Found"]},
    {"service": "Fly.io",           "fingerprints": ["404 Not Found", "page not found"]},
    {"service": "Help Juice",       "fingerprints": ["We could not find what you're looking for"]},
    {"service": "Help Scout",       "fingerprints": ["No settings found"]},
    {"service": "Intercom",         "fingerprints": ["This page doesn't exist", "Intercom"]},
    {"service": "Netlify",          "fingerprints": ["Not found - Netlify", "Page Not Found"]},
    {"service": "Readme.io",        "fingerprints": ["Project doesnt exist... yet", "Readme"]},
    {"service": "Surge.sh",         "fingerprints": ["project not found"]},
    {"service": "Unbounce",         "fingerprints": ["The page you were looking for doesn't exist"]},
    {"service": "UserVoice",        "fingerprints": ["This UserVoice subdomain is currently available"]},
    {"service": "Vercel",           "fingerprints": ["The page could not be found", "404: Not Found"]},
    {"service": "Zendesk",          "fingerprints": ["Help Center Closed", "This help center has been closed"]},
    {"service": "Strikingly",       "fingerprints": ["PAGE NOT FOUND"]},
    {"service": "Tilda",            "fingerprints": ["Domain has been assigned"]},
    {"service": "SmartJobBoard",    "fingerprints": ["This job board website is either expired"]},
    {"service": "Ghost",            "fingerprints": ["The thing you were looking for is no longer here"]},
    {"service": "Freshdesk",        "fingerprints": ["Freshdesk"]},
    {"service": "Instapage",        "fingerprints": ["The page you were looking for doesn't exist"]},
    {"service": "Kinsta",           "fingerprints": ["No such page"]},
    {"service": "LaunchRock",       "fingerprints": ["LaunchRock"]},
    {"service": "Mashery",          "fingerprints": ["Unrecognized domain"]},
    {"service": "Pingdom",          "fingerprints": ["Pingdom"]},
    {"service": "Simplebooklet",    "fingerprints": ["We can't find this page"]},
    {"service": "Statuspage",       "fingerprints": ["Statuspage"]},
    {"service": "Teamwork",         "fingerprints": ["Teamwork"]},
    {"service": "Tictail",          "fingerprints": ["Tictail"]},
    {"service": "UptimeRobot",      "fingerprints": ["UptimeRobot"]},
    {"service": "Webflow",          "fingerprints": ["Webflow"]},
    {"service": "Wishpond",         "fingerprints": ["Wishpond"]},
]

def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

def resolve_cname(hostname: str, timeout: float = 3.0) -> list[str]:
    """Resolve CNAME records for a hostname."""
    try:
        answers = dns.resolver.resolve(hostname, "CNAME", lifetime=timeout)
        return [str(a.target).rstrip(".") for a in answers]
    except (dns.resolver.NoAnswer, dns.resolver.NXDOMAIN, dns.resolver.Timeout, Exception):
        return []

def resolve_a(hostname: str, timeout: float = 3.0) -> list[str]:
    """Resolve A/AAAA records."""
    try:
        ips = []
        for rt in ["A", "AAAA"]:
            try:
                answers = dns.resolver.resolve(hostname, rt, lifetime=timeout)
                ips.extend(str(a) for a in answers)
            except Exception:
                pass
        return ips
    except Exception:
        return []

def check_takeover(hostname: str, timeout: float = 5.0) -> dict:
    """Check a single subdomain for takeover vulnerability."""
    result = {
        "hostname": hostname,
        "cname": [],
        "ips": [],
        "vulnerable": False,
        "service": None,
        "confidence": "low",
        "evidence": [],
    }

    # Step 1: Resolve CNAME
    cnames = resolve_cname(hostname)
    result["cname"] = cnames

    if not cnames:
        # If domain has no CNAME, resolve A record. If no A record either, NXDOMAIN = available
        ips = resolve_a(hostname)
        result["ips"] = ips
        if not ips:
            result["vulnerable"] = True
            result["service"] = "Unregistered Domain (NXDOMAIN)"
            result["confidence"] = "medium"
            result["evidence"].append("DNS resolution returns NXDOMAIN — subdomain is available")
        return result

    # Step 2: For each CNAME target, try to fetch the page
    for cname in cnames:
        result["evidence"].append(f"CNAME: {cname}")

        # Check known takeover patterns by CNAME content
        for sig in TAKEOVER_SIGNATURES:
            svc = sig["service"]
            for fp in sig["fingerprints"]:
                if fp.lower() in cname.lower():
                    result["vulnerable"] = True
                    result["service"] = svc
                    result["confidence"] = "high"
                    result["evidence"].append(f"CNAME contains '{fp}' — takeover signature for {svc}")
                    return result

        # Step 3: HTTP probe for takeover page content
        for proto in ["https", "http"]:
            url = f"{proto}://{hostname}/"
            try:
                req = Request(url, method="GET", headers={"User-Agent": "LightCode4-CyberLab/1.0"})
                resp = urlopen(req, timeout=timeout)
                body = resp.read().decode("utf-8", errors="replace")[:2000]
                resp.close()

                # Check body against all fingerprints
                for sig in TAKEOVER_SIGNATURES:
                    svc = sig["service"]
                    for fp in sig["fingerprints"]:
                        if fp.lower() in body.lower():
                            result["vulnerable"] = True
                            result["service"] = svc
                            result["confidence"] = "high"
                            result["evidence"].append(f"HTTP response body contains '{fp}' — {svc}")
                            return result

                result["evidence"].append(f"HTTP {resp.status} — no takeover signature found")
            except HTTPError as e:
                body = ""
                try:
                    body = e.read().decode("utf-8", errors="replace")[:2000]
                except Exception:
                    pass
                # Check error body for fingerprints
                for sig in TAKEOVER_SIGNATURES:
                    svc = sig["service"]
                    for fp in sig["fingerprints"]:
                        if fp.lower() in body.lower():
                            result["vulnerable"] = True
                            result["service"] = svc
                            result["confidence"] = "high"
                            result["evidence"].append(f"HTTP {e.code} body contains '{fp}' — {svc}")
                            return result
                result["evidence"].append(f"HTTP {e.code} — no takeover signature found")
            except Exception as e:
                result["evidence"].append(f"HTTP probe error: {e}")

    return result

def scan_domains(domains: list[str], timeout: float = 5.0) -> list[dict]:
    """Scan multiple subdomains for takeover vulnerabilities."""
    results = []
    for domain in domains:
        r = check_takeover(domain.strip(), timeout)
        results.append(r)
    return results

def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "Usage: subtake_assist.py <action> [args]"}, indent=2))
        sys.exit(1)
    action = sys.argv[1]
    try:
        extra = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    except (json.JSONDecodeError, IndexError):
        extra = {}

    if action == "check":
        host = extra.get("host", "")
        if not host:
            print(json.dumps({"ok": False, "error": "host required"}, indent=2))
            return
        r = check_takeover(host, extra.get("timeout", 5))
        print(json.dumps({"ok": True, "action": "check", "result": r, "ts": now_iso()}, indent=2))

    elif action == "scan":
        domains = extra.get("domains", [])
        if not domains:
            print(json.dumps({"ok": False, "error": "domains list required"}, indent=2))
            return
        results = scan_domains(domains, extra.get("timeout", 5))
        vulnerable = [r for r in results if r.get("vulnerable")]
        print(json.dumps({
            "ok": True, "action": "scan", "results": results,
            "total": len(results), "vulnerable": len(vulnerable),
            "ts": now_iso(),
        }, indent=2))

    elif action == "resolve":
        host = extra.get("host", "")
        if not host:
            print(json.dumps({"ok": False, "error": "host required"}, indent=2))
            return
        cnames = resolve_cname(host)
        ips = resolve_a(host)
        print(json.dumps({"ok": True, "action": "resolve", "hostname": host, "cname": cnames, "ips": ips, "ts": now_iso()}, indent=2))

    else:
        print(json.dumps({"ok": False, "error": f"Unknown action: {action}"}, indent=2))

if __name__ == "__main__":
    main()