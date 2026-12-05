#!/usr/bin/env python3
"""SAST secret scanner — regex-based detection of leaked credentials in source.

L4 Cyber Security Lab — Python Assisted Tools
"""
import json, sys, re, os
from datetime import datetime, timezone

SECRET_RULES = [
    {"id": "aws-access-key", "pattern": r"AKIA[0-9A-Z]{16}", "severity": "critical", "description": "AWS Access Key ID"},
    {"id": "aws-secret-key", "pattern": r"(?i)aws[_-]?secret[_-]?access[_-]?key['\"]?\s*[:=]\s*['\"][A-Za-z0-9/+=]{40}['\"]", "severity": "critical", "description": "AWS Secret Access Key"},
    {"id": "gcp-service-account", "pattern": r'"[^"]*":[^"]*"type":\s*"service_account"', "severity": "critical", "description": "GCP Service Account Key"},
    {"id": "azure-connection-string", "pattern": r"(?i)DefaultEndpointsProtocol=https;AccountName=[^;]+;AccountKey=[^;]+", "severity": "critical", "description": "Azure Connection String"},
    {"id": "github-token", "pattern": r"(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{36,}", "severity": "critical", "description": "GitHub Personal Access Token"},
    {"id": "gitlab-token", "pattern": r"glpat-[A-Za-z0-9\-_]{20,}", "severity": "critical", "description": "GitLab Personal Access Token"},
    {"id": "slack-token", "pattern": r"xox[baprs]-[0-9A-Za-z-]{10,}", "severity": "high", "description": "Slack Token"},
    {"id": "discord-token", "pattern": r"[MN][A-Za-z\d]{23}\.[A-Za-z\d]{6}\.[A-Za-z\d_\-]{27}", "severity": "high", "description": "Discord Bot Token"},
    {"id": "stripe-live", "pattern": r"sk_live_[0-9a-zA-Z]{24,}", "severity": "critical", "description": "Stripe Live Secret Key"},
    {"id": "stripe-test", "pattern": r"sk_test_[0-9a-zA-Z]{24,}", "severity": "medium", "description": "Stripe Test Secret Key"},
    {"id": "jwt-token", "pattern": r"eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}", "severity": "high", "description": "JWT Token"},
    {"id": "private-ssh-key", "pattern": r"-----BEGIN\s?(?:RSA|DSA|EC|OPENSSH|PGP)?\s?PRIVATE KEY-----", "severity": "critical", "description": "Private Key"},
    {"id": "npm-token", "pattern": r"npm_[A-Za-z0-9]{36}", "severity": "high", "description": "npm Token"},
    {"id": "password-in-code", "pattern": r"(?i)(?:password|passwd|pwd)\s*[:=]\s*['\"][^'\"]{6,}['\"]", "severity": "high", "description": "Password Hardcoded"},
    {"id": "api-key-generic", "pattern": r"(?i)(?:api[_-]?key|apikey|api[_-]?secret)\s*[:=]\s*['\"][A-Za-z0-9_\-]{16,}['\"]", "severity": "high", "description": "Generic API Key"},
    {"id": "pg-connection-string", "pattern": r"postgres(?:ql)?://[^:]+:[^@]+@", "severity": "high", "description": "PostgreSQL Connection String"},
    {"id": "mysql-connection-string", "pattern": r"mysql://[^:]+:[^@]+@", "severity": "high", "description": "MySQL Connection String"},
    {"id": "mongodb-connection-string", "pattern": r"mongodb(?:\+srv)?://[^:]+:[^@]+@", "severity": "high", "description": "MongoDB Connection String"},
    {"id": "redis-connection-string", "pattern": r"redis://[^:]+:[^@]+@", "severity": "medium", "description": "Redis Connection String"},
    {"id": "google-oauth-client", "pattern": r"(?i)client_secret['\"]?\s*[:=]\s*['\"][A-Za-z0-9_\-]{20,}['\"]", "severity": "high", "description": "Google OAuth Client Secret"},
    {"id": "facebook-secret", "pattern": r"(?i)facebook[_-]?(?:app|client)[_-]?secret", "severity": "high", "description": "Facebook App Secret"},
    {"id": "twilio-key", "pattern": r"SK[A-Za-z0-9]{32}", "severity": "high", "description": "Twilio API Key"},
    {"id": "heroku-api-key", "pattern": r"HEROKU_API_KEY['\"]?\s*[:=]\s*['\"][A-Za-z0-9\-]{20,}", "severity": "high", "description": "Heroku API Key"},
    {"id": "docker-hub-password", "pattern": r"(?i)docker[_-]?(?:hub|login)[_-]?password", "severity": "high", "description": "Docker Hub Password"},
    {"id": "generic-bearer-token", "pattern": r"(?i)bearer\s+[A-Za-z0-9_\-=]{20,}", "severity": "medium", "description": "Bearer Token"},
]

IGNORE_PATTERNS = [
    r"node_modules/", r"__pycache__/", r"\.git/", r"vendor/", r"dist/", r"build/",
    r"\.next/", r"\.harness/", r"_to_delete/", r"\.eggs/", r"\.tox/",
    r"\.png$", r"\.jpg$", r"\.jpeg$", r"\.gif$", r"\.ico$", r"\.woff", r"\.ttf$",
    r"\.svg$", r"\.pyc$", r"\.class$", r"\.o$", r"\.so$", r"\.dylib$",
]

def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

def should_ignore(filepath: str) -> bool:
    for p in IGNORE_PATTERNS:
        if re.search(p, filepath):
            return True
    return False

def scan_file(filepath: str) -> list[dict]:
    """Scan a single file for secret patterns."""
    findings = []
    if should_ignore(filepath):
        return findings
    try:
        with open(filepath, "r", encoding="utf-8", errors="replace") as f:
            lines = f.readlines()
    except Exception:
        return findings

    for i, line in enumerate(lines, 1):
        for rule in SECRET_RULES:
            matches = re.findall(rule["pattern"], line)
            if matches:
                # Build context (surrounding text)
                stripped = line.rstrip()
                context = stripped[:200]
                findings.append({
                    "file": filepath,
                    "line": i,
                    "column": stripped.find(matches[0]) + 1 if matches else 0,
                    "rule": rule["id"],
                    "severity": rule["severity"],
                    "description": rule["description"],
                    "match_preview": (matches[0][:40] + "...") if len(str(matches[0])) > 40 else matches[0],
                    "context": context,
                })
    return findings

def scan_directory(path: str, recursive: bool = True) -> dict:
    """Recursively scan a directory for secrets."""
    all_findings = []
    scanned_files = 0
    if not os.path.isdir(path):
        return {"ok": False, "error": f"Not a directory: {path}"}
    for root, dirs, files in os.walk(path):
        if not recursive:
            dirs.clear()
        for fname in files:
            fpath = os.path.join(root, fname)
            if should_ignore(fpath):
                continue
            scanned_files += 1
            findings = scan_file(fpath)
            all_findings.extend(findings)
    by_severity = {"critical": 0, "high": 0, "medium": 0, "low": 0}
    for f in all_findings:
        sev = f["severity"]
        by_severity[sev] = by_severity.get(sev, 0) + 1
    return {
        "ok": True,
        "scanned_files": scanned_files,
        "total_findings": len(all_findings),
        "by_severity": by_severity,
        "findings": all_findings,
    }

def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "Usage: sast_scanner_assist.py <action> [args]"}, indent=2))
        sys.exit(1)
    action = sys.argv[1]
    try: extra = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    except: extra = {}
    if action == "scan-file":
        path = extra.get("path", "")
        if not path: print(json.dumps({"ok": False, "error": "path required"})); return
        findings = scan_file(path)
        print(json.dumps({"ok": True, "action": "scan-file", "path": path, "findings": findings, "count": len(findings), "ts": now_iso()}, indent=2))
    elif action == "scan-dir":
        path = extra.get("path", ".")
        recursive = extra.get("recursive", True)
        r = scan_directory(path, recursive)
        print(json.dumps({**r, "action": "scan-dir", "ts": now_iso()}, indent=2))
    elif action == "list-rules":
        rules = [{"id": r["id"], "severity": r["severity"], "description": r["description"]} for r in SECRET_RULES]
        print(json.dumps({"ok": True, "action": "list-rules", "rules": rules, "count": len(rules), "ts": now_iso()}, indent=2))
    else:
        print(json.dumps({"ok": False, "error": f"Unknown action: {action}"}, indent=2))

if __name__ == "__main__":
    main()