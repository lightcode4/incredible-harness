#!/usr/bin/env python3
"""Cloud storage finder — discover exposed S3, Azure Blob, and GCP buckets from URLs.

L4 Cyber Security Lab — Python Assisted Tools
"""
import json, sys, re
from datetime import datetime, timezone
from urllib.request import Request, urlopen
from urllib.error import URLError, HTTPError

CLOUD_STORAGE_PATTERNS = {
    "aws": [
        r'(?:https?://)?([a-zA-Z0-9.-]+)\.s3\.amazonaws\.com',
        r'(?:https?://)?s3\.amazonaws\.com/([a-zA-Z0-9.-]+)',
        r'(?:https?://)?([a-zA-Z0-9.-]+)\.s3\.([a-z0-9-]+)\.amazonaws\.com',
        r'(?:https?://)?s3-([a-z0-9-]+)\.amazonaws\.com/([a-zA-Z0-9.-]+)',
    ],
    "azure": [
        r'(?:https?://)?([a-zA-Z0-9.-]+)\.blob\.core\.windows\.net',
        r'(?:https?://)?([a-zA-Z0-9.-]+)\.blob\.core\.windows\.net/([a-zA-Z0-9.-]+)',
        r'(?:https?://)?([a-zA-Z0-9.-]+)\.table\.core\.windows\.net',
        r'(?:https?://)?([a-zA-Z0-9.-]+)\.queue\.core\.windows\.net',
    ],
    "gcp": [
        r'(?:https?://)?storage\.googleapis\.com/([a-zA-Z0-9._-]+)',
        r'(?:https?://)?([a-zA-Z0-9.-]+)\.storage\.googleapis\.com',
        r'(?:https?://)?([a-zA-Z0-9.-]+)\.appspot\.com',
    ],
    "digitalocean": [
        r'(?:https?://)?([a-zA-Z0-9.-]+)\.digitaloceanspaces\.com',
    ],
    "backblaze": [
        r'(?:https?://)?([a-zA-Z0-9.-]+)\.backblazeb2\.com',
    ],
    "wasabi": [
        r'(?:https?://)?([a-zA-Z0-9.-]+)\.s3\.wasabisys\.com',
    ],
    "cloudflare": [
        r'(?:https?://)?([a-zA-Z0-9.-]+)\.r2\.cloudflarestorage\.com',
    ],
}

def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

def extract_buckets(text: str) -> list[dict]:
    """Extract cloud storage references from text."""
    findings = []
    for provider, patterns in CLOUD_STORAGE_PATTERNS.items():
        for pattern in patterns:
            for m in re.finditer(pattern, text, re.IGNORECASE):
                bucket = m.group(1) if m.lastindex and m.lastindex >= 1 else m.group(0)
                url = m.group(0)
                if not url.startswith("http"):
                    url = f"https://{url}"
                findings.append({
                    "provider": provider,
                    "bucket": bucket,
                    "url": url,
                    "match": m.group(0),
                    "pattern": pattern,
                })
    return findings

def try_access(url: str) -> dict:
    """Try to access a cloud storage URL."""
    try:
        req = Request(url if url.startswith("http") else f"https://{url}",
                      headers={"User-Agent": "LightCode4-CyberLab/1.0"})
        resp = urlopen(req, timeout=5)
        body = resp.read().decode("utf-8", errors="replace")[:300]
        can_list = "<Contents>" in body or "<Key>" in body or "Blob" in body
        result = {
            "url": url,
            "reachable": True,
            "status": resp.status,
            "listable": can_list,
            "body_preview": body[:150],
        }
        resp.close()
        return result
    except HTTPError as e:
        return {"url": url, "reachable": e.code != 403 and e.code != 404, "status": e.code}
    except Exception as e:
        return {"url": url, "reachable": False, "error": str(e)}

def common_bucket_names(domain: str) -> list[str]:
    """Generate common bucket name permutations from a domain."""
    name = domain.split(".")[0]
    suffixes = ["", "-backup", "-data", "-assets", "-uploads", "-config", "-logs",
                "-static", "-media", "-files", "-storage", "-bucket", "-production",
                "-staging", "-dev", "-test", "-public", "-private", "-archive",
                "-images", "-docs", "-backups", "-export", "-import", "-temp"]
    return [f"{name}{s}" for s in suffixes]

def enumerate_buckets(domain: str) -> list[dict]:
    """Enumerate cloud storage buckets for a domain."""
    names = common_bucket_names(domain)
    providers = ["aws", "azure", "gcp"]
    results = []
    for name in names:
        for provider in providers:
            if provider == "aws":
                urls = [
                    f"https://{name}.s3.amazonaws.com/",
                    f"https://s3.amazonaws.com/{name}/",
                ]
            elif provider == "azure":
                urls = [f"https://{name}.blob.core.windows.net/"]
            elif provider == "gcp":
                urls = [f"https://storage.googleapis.com/{name}/", f"https://{name}.storage.googleapis.com/"]
            for url in urls:
                result = try_access(url)
                if result.get("reachable"):
                    results.append({"provider": provider, "name": name, "url": url, **result})
                    break
    return results

def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "Usage: cloud_storage_finder_assist.py <action> [args]"}, indent=2)); sys.exit(1)
    action = sys.argv[1]
    try: extra = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    except: extra = {}
    if action == "extract":
        text = extra.get("text", "")
        if not text: print(json.dumps({"ok": False, "error": "text required"})); return
        findings = extract_buckets(text)
        print(json.dumps({"ok": True, "action": "extract", "findings": findings, "count": len(findings), "ts": now_iso()}, indent=2))
    elif action == "check-url":
        url = extra.get("url", "")
        if not url: print(json.dumps({"ok": False, "error": "url required"})); return
        print(json.dumps({"ok": True, "action": "check-url", **try_access(url), "ts": now_iso()}, indent=2))
    elif action == "enumerate":
        domain = extra.get("domain", "")
        if not domain: print(json.dumps({"ok": False, "error": "domain required"})); return
        results = enumerate_buckets(domain)
        print(json.dumps({"ok": True, "action": "enumerate", "domain": domain, "results": results, "found": len(results), "ts": now_iso()}, indent=2))
    else:
        print(json.dumps({"ok": False, "error": f"Unknown action: {action}"}, indent=2))

if __name__ == "__main__":
    main()