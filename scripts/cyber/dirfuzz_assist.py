#!/usr/bin/env python3
"""Directory & file fuzzer — gobuster/dirbuster-style.

L4 Cyber Security Lab — Python Assisted Tools
"""

import json
import sys
import socket
import ssl as ssl_mod
import concurrent.futures
import random
from urllib.request import Request, urlopen
from urllib.error import URLError, HTTPError

COMMON_EXTENSIONS = ["", ".php", ".asp", ".aspx", ".jsp", ".do", ".action", ".html", ".htm", ".txt", ".bak", ".old", ".zip", ".tar.gz", ".json", ".xml", ".config"]

COMMON_WORDLIST = [
    "admin", "login", "wp-admin", "administrator", "backup", "backups", "config", "configuration",
    "db", "database", "dev", "development", "env", ".env", "git", ".git", "gitconfig", ".gitconfig",
    "htaccess", ".htaccess", "htpasswd", ".htpasswd", "index", "info", "phpinfo", "install", "logs",
    "panel", "phpmyadmin", "pma", "robots.txt", "server-status", "shell", "sql", "sitemap.xml",
    "test", "tmp", "upload", "uploads", "vendor", "web.config", "wp-content", "wp-includes",
    "api", "v1", "v2", "graphql", "swagger", "docs", "health", "status", "metrics", "prometheus",
    ".well-known", "crossdomain.xml", "clientaccesspolicy.xml", "saml", "sso", "oauth",
    "assets", "static", "public", "dist", "build", "src", "node_modules", "package.json",
    ".npmrc", ".yarnrc", "composer.json", "composer.lock", "Gemfile", "Gemfile.lock",
    "Dockerfile", "docker-compose.yml", "kubernetes", "k8s", "helm", "values.yaml",
    ".kube", "credentials", "secrets", "tokens", ".aws", "aws-config",
]

COMMON_STATUS_CODES = {200: "Found", 201: "Created", 204: "No Content",
                       301: "Moved", 302: "Found (Redirect)", 307: "Temporary Redirect",
                       401: "Unauthorized", 403: "Forbidden", 500: "Error", 503: "Unavailable"}

def now_iso():
    from datetime import datetime, timezone
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

def build_wordlist(custom_words: list[str] | None = None, extensions: list[str] | None = None) -> list[str]:
    base = custom_words or COMMON_WORDLIST
    exts = extensions or COMMON_EXTENSIONS
    out = set()
    for word in base:
        for ext in exts:
            if ext:
                out.add(word + ext)
            else:
                out.add(word)
    return sorted(out)

def fuzz_directory(base_url: str, wordlist: list[str] | None = None, extensions: list[str] | None = None,
                   max_threads: int = 10, timeout: float = 5.0, status_filter: list[int] | None = None,
                   follow_redirects: bool = False) -> list[dict]:
    """Fuzz directories/files on a base URL."""
    base_url = base_url.rstrip("/")
    words = build_wordlist(wordlist, extensions)
    results = []
    lock = __import__("threading").Lock()

    def try_word(word: str) -> dict | None:
        url = f"{base_url}/{word}"
        try:
            req = Request(url, method="GET")
            if not follow_redirects:
                req.add_header("User-Agent", "LightCode4-CyberLab/1.0")
                # Python's urllib follows redirects by default, so we cap it
            ctx = ssl_mod.create_default_context()
            ctx.check_hostname = False
            ctx.verify_mode = ssl_mod.CERT_NONE
            resp = urlopen(req, timeout=timeout, context=ctx)
            status = resp.status
            length = len(resp.read())
            resp.close()
            if status_filter and status not in status_filter:
                return None
            return {
                "url": url,
                "status": status,
                "length": length,
                "status_text": COMMON_STATUS_CODES.get(status, ""),
            }
        except HTTPError as e:
            status = e.code
            if status_filter and status not in status_filter:
                return None
            try:
                length = len(e.read())
            except Exception:
                length = 0
            return {
                "url": url,
                "status": status,
                "length": length,
                "status_text": COMMON_STATUS_CODES.get(status, ""),
            }
        except (URLError, socket.timeout, Exception):
            return None

    with concurrent.futures.ThreadPoolExecutor(max_workers=max_threads) as pool:
        futures = {pool.submit(try_word, w): w for w in words}
        for fut in concurrent.futures.as_completed(futures):
            try:
                r = fut.result()
                if r:
                    with lock:
                        results.append(r)
            except Exception:
                pass

    results.sort(key=lambda x: x["url"])
    return results

def fuzz_recursive(base_url: str, max_depth: int = 2, wordlist: list[str] | None = None,
                   extensions: list[str] | None = None, max_threads: int = 5) -> list[dict]:
    """Recursive directory fuzzing up to max_depth levels."""
    base_url = base_url.rstrip("/")
    all_results = []
    scanned = set()

    def scan_level(url: str, depth: int):
        if depth > max_depth or url in scanned:
            return
        scanned.add(url)
        results = fuzz_directory(url, wordlist=wordlist, extensions=extensions,
                                  max_threads=max_threads, status_filter=[200, 201, 204, 301, 302, 307, 401, 403])
        for r in results:
            r["depth"] = depth
            all_results.append(r)
            # If it's a 301/302 redirect, follow it
            if r["status"] in (301, 302, 307):
                pass  # Could follow but we leave it for now
            # Recurse if it looks like a directory (301/302 or ends with /)
            if r["status"] in (301, 302, 307) or (r["status"] == 200 and r["url"].endswith("/")):
                scan_level(r["url"], depth + 1)

    scan_level(base_url, 1)
    all_results.sort(key=lambda x: (x["depth"], x["url"]))
    return all_results

def check_git_exposure(base_url: str) -> dict:
    """Check for exposed .git directory."""
    results = {}
    for path in [".git/HEAD", ".git/config", ".git/refs/heads/main", ".git/index"]:
        url = f"{base_url.rstrip('/')}/{path}"
        try:
            ctx = ssl_mod.create_default_context()
            ctx.check_hostname = False
            ctx.verify_mode = ssl_mod.CERT_NONE
            req = Request(url, method="GET")
            resp = urlopen(req, timeout=5, context=ctx)
            content = resp.read().decode("utf-8", errors="replace")[:200]
            results[path] = {
                "exposed": True,
                "status": resp.status,
                "preview": content.strip(),
            }
            resp.close()
        except HTTPError as e:
            results[path] = {"exposed": False, "status": e.code}
        except Exception as e:
            results[path] = {"exposed": False, "error": str(e)}
    return results

def check_env_exposure(base_url: str) -> dict:
    """Check for exposed .env file."""
    url = f"{base_url.rstrip('/')}/.env"
    try:
        ctx = ssl_mod.create_default_context()
        ctx.check_hostname = False
        ctx.verify_mode = ssl_mod.CERT_NONE
        req = Request(url, method="GET")
        resp = urlopen(req, timeout=5, context=ctx)
        content = resp.read().decode("utf-8", errors="replace")[:500]
        has_secrets = any(k in content.lower() for k in ["api_key", "apikey", "secret", "password", "token", "aws_", "AZURE_"])
        return {"exposed": resp.status == 200, "status": resp.status, "preview": content.strip(), "has_secrets": has_secrets}
    except HTTPError as e:
        return {"exposed": False, "status": e.code}
    except Exception as e:
        return {"exposed": False, "error": str(e)}

def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "Usage: dirfuzz_assist.py <action> [args...]"}, indent=2))
        sys.exit(1)
    action = sys.argv[1]
    try:
        extra = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    except (json.JSONDecodeError, IndexError):
        extra = {}

    if action == "fuzz":
        url = extra.get("url", "")
        if not url:
            print(json.dumps({"ok": False, "error": "url required"}, indent=2))
            return
        words = extra.get("wordlist")
        exts = extra.get("extensions")
        threads = extra.get("max_threads", 10)
        timeout = extra.get("timeout", 5)
        status = extra.get("status_filter")
        results = fuzz_directory(url, wordlist=words, extensions=exts,
                                 max_threads=threads, timeout=timeout, status_filter=status)
        print(json.dumps({"ok": True, "results": results, "count": len(results), "action": "fuzz", "target": url, "ts": now_iso()}, indent=2))

    elif action == "recursive":
        url = extra.get("url", "")
        if not url:
            print(json.dumps({"ok": False, "error": "url required"}, indent=2))
            return
        depth = extra.get("max_depth", 2)
        results = fuzz_recursive(url, max_depth=depth)
        print(json.dumps({"ok": True, "results": results, "count": len(results), "action": "recursive", "target": url, "ts": now_iso()}, indent=2))

    elif action == "git-exposure":
        url = extra.get("url", "")
        if not url:
            print(json.dumps({"ok": False, "error": "url required"}, indent=2))
            return
        results = check_git_exposure(url)
        exposed = any(v.get("exposed") for v in results.values())
        print(json.dumps({"ok": True, "git_exposed": exposed, "results": results, "target": url, "ts": now_iso()}, indent=2))

    elif action == "env-exposure":
        url = extra.get("url", "")
        if not url:
            print(json.dumps({"ok": False, "error": "url required"}, indent=2))
            return
        results = check_env_exposure(url)
        print(json.dumps({"ok": True, **results, "target": url, "ts": now_iso()}, indent=2))

    elif action == "wordlist":
        words = extra.get("words")
        exts = extra.get("extensions")
        wl = build_wordlist(words, exts)
        print(json.dumps({"ok": True, "wordlist": wl, "count": len(wl), "ts": now_iso()}, indent=2))

    else:
        print(json.dumps({"ok": False, "error": f"Unknown action: {action}"}, indent=2))

if __name__ == "__main__":
    main()