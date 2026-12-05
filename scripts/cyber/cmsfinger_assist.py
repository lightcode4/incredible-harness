#!/usr/bin/env python3
"""CMS fingerprinting — detects WP, Joomla, Drupal, Magento, Shopify, etc.

L4 Cyber Security Lab — Python Assisted Tools
"""
import json, sys, re
from datetime import datetime, timezone
from urllib.request import Request, urlopen
from urllib.error import URLError, HTTPError
import ssl as ssl_mod

CMS_SIGNATURES = {
    "WordPress": {
        "paths": ["/wp-admin/", "/wp-content/", "/wp-includes/", "/wp-json/", "/xmlrpc.php"],
        "meta": ["generator.*WordPress"],
        "cookies": ["wordpress_", "wp-settings-"],
        "headers": ["x-powered-by: WordPress", "link:.*wp-json"],
    },
    "Joomla": {
        "paths": ["/administrator/", "/components/", "/modules/", "/templates/"],
        "meta": ["generator.*Joomla"],
        "cookies": ["joomla_"],
        "headers": ["x-content-encoded-by: Joomla"],
    },
    "Drupal": {
        "paths": ["/core/", "/sites/", "/misc/", "/user/login"],
        "meta": ["generator.*Drupal"],
        "cookies": ["Drupal.", "SSESS"],
        "headers": ["x-drupal-cache", "x-generator: Drupal"],
    },
    "Magento": {
        "paths": ["/admin/", "/skin/", "/media/", "/static/"],
        "meta": ["generator.*Magento"],
        "cookies": ["Mage"],
        "headers": ["x-magento-"],
    },
    "Shopify": {
        "paths": ["/admin/auth/login", "/admin"],
        "meta": [],
        "cookies": ["_shopify_", "cart="],
        "headers": ["x-shopify-"],
    },
    "Squarespace": {
        "paths": [],
        "meta": ["Squarespace"],
        "cookies": ["ss_sd"],
        "headers": ["x-squarespace-"],
    },
    "Wix": {
        "paths": [],
        "meta": ["Wix.com"],
        "cookies": ["_wix", "wixSession"],
        "headers": ["x-wix-"],
    },
    "Ghost": {
        "paths": ["/ghost/", "/content/images/"],
        "meta": ["Ghost"],
        "cookies": [],
        "headers": ["x-powered-by: Ghost"],
    },
}

def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

def detect_cms(url: str, timeout: float = 5.0) -> list[dict]:
    url = url.rstrip("/")
    results = []
    ctx = ssl_mod.create_default_context(); ctx.check_hostname = False; ctx.verify_mode = ssl_mod.CERT_NONE

    combined_html = ""
    header_str = ""
    cookies = set()

    for cms_name, sig in CMS_SIGNATURES.items():
        score = 0
        evidence = []

        # Check paths
        for p in sig["paths"]:
            try:
                u = f"{url}{p}"
                req = Request(u, method="GET", headers={"User-Agent": "LightCode4-CyberLab/1.0"})
                resp = urlopen(req, timeout=timeout, context=ctx)
                body = resp.read().decode("utf-8", errors="replace")[:500]
                combined_html += body
                for k, v in resp.headers.items():
                    header_str += f"{k}: {v}\n"
                if "set-cookie" in k.lower():
                    cookies.add(v.split(";")[0])
                score += 1
                evidence.append(f"path {p} ({resp.status})")
                resp.close()
            except Exception:
                pass

        # Meta patterns
        for meta_pat in sig["meta"]:
            if re.search(meta_pat, combined_html, re.I):
                score += 2
                evidence.append(f"meta: {meta_pat}")

        # Cookies
        for c in sig["cookies"]:
            if any(c.lower() in ck.lower() for ck in cookies):
                score += 2
                evidence.append(f"cookie: {c}")

        # Headers
        for h in sig["headers"]:
            if h.lower() in header_str.lower():
                score += 1
                evidence.append(f"header: {h}")

        if score > 0:
            confidence = min(1.0, score / max(1, len(sig["paths"]) + len(sig["meta"]) + len(sig["cookies"]) + len(sig["headers"])))
            results.append({"name": cms_name, "confidence": round(confidence, 2), "score": score, "evidence": evidence[:5]})

    results.sort(key=lambda x: x["confidence"], reverse=True)
    return results

def list_plugins(url: str, timeout: float = 5.0) -> list[dict]:
    """Detect common WordPress plugins by probing known paths."""
    url = url.rstrip("/")
    plugins = []
    common_wp_plugins = [
        "/wp-content/plugins/akismet/", "/wp-content/plugins/wordfence/",
        "/wp-content/plugins/yoast/", "/wp-content/plugins/elementor/",
        "/wp-content/plugins/woocommerce/", "/wp-content/plugins/jetpack/",
        "/wp-content/plugins/contact-form-7/", "/wp-content/plugins/w3-total-cache/",
        "/wp-content/plugins/gravityforms/", "/wp-content/plugins/wordpress-seo/",
        "/wp-content/plugins/redirection/", "/wp-content/plugins/backupwordpress/",
        "/wp-content/plugins/updraftplus/", "/wp-content/plugins/all-in-one-wp-migration/",
        "/wp-content/plugins/revslider/", "/wp-content/plugins/litespeed-cache/",
        "/wp-content/plugins/sucuri-scanner/", "/wp-content/plugins/limit-login-attempts/",
        "/wp-content/plugins/better-wp-security/", "/wp-content/plugins/mainwp/",
    ]
    ctx = ssl_mod.create_default_context(); ctx.check_hostname = False; ctx.verify_mode = ssl_mod.CERT_NONE
    for p in common_wp_plugins:
        try:
            u = f"{url}{p}"
            req = Request(u, method="GET", headers={"User-Agent": "LightCode4-CyberLab/1.0"})
            resp = urlopen(req, timeout=timeout, context=ctx)
            if resp.status == 200 or resp.status == 301 or resp.status == 302:
                name = p.split("/")[-2]
                plugins.append({"path": p, "name": name, "status": resp.status, "installed": True})
            resp.close()
        except Exception:
            pass
    return plugins

def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "Usage: cmsfinger_assist.py <action> [args]"}, indent=2))
        sys.exit(1)
    action = sys.argv[1]
    try: extra = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    except: extra = {}
    if action == "detect":
        url = extra.get("url", "")
        if not url: print(json.dumps({"ok": False, "error": "url required"})); return
        r = detect_cms(url, extra.get("timeout", 5))
        print(json.dumps({"ok": True, "action": "detect", "results": r, "target": url, "ts": now_iso()}, indent=2))
    elif action == "list-plugins":
        url = extra.get("url", "")
        if not url: print(json.dumps({"ok": False, "error": "url required"})); return
        r = list_plugins(url, extra.get("timeout", 5))
        print(json.dumps({"ok": True, "action": "list-plugins", "plugins": r, "count": len(r), "target": url, "ts": now_iso()}, indent=2))
    else:
        print(json.dumps({"ok": False, "error": f"Unknown action: {action}"}, indent=2))

if __name__ == "__main__":
    main()