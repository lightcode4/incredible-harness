#!/usr/bin/env python3
"""Log parser — analyze Apache/Nginx/Syslog/auth logs for attacks, anomalies.

L4 Cyber Security Lab — Python Assisted Tools
"""

import json, sys, os, re
from datetime import datetime, timezone
from collections import Counter

APACHE_PATTERN = re.compile(r'^(\S+) \S+ \S+ \[([^\]]+)\] "(\S+) (\S+) [^"]*" (\d+) (\d+|-)')
SYSLOG_PATTERN = re.compile(r'^(\w{3}\s+\d+ \d+:\d+:\d+) (\S+) (\S+):\s+(.*)')
AUTH_PATTERN = re.compile(r'(\w{3}\s+\d+ \d+:\d+:\d+) (\S+) (sudo|sshd|login|su|pam_unix)\S*:\s+(.*)')

def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

def parse_apache(path: str, limit: int = 10000) -> dict:
    """Parse Apache/Nginx access log and extract stats."""
    if not os.path.exists(path):
        return {"error": f"File not found: {path}"}
    result = {"type": "apache", "total_lines": 0, "parsed": 0, "ips": Counter(), "methods": Counter(), "paths": Counter(), "statuses": Counter(), "suspicious": [], "file": path}
    with open(path, errors="replace") as f:
        for i, line in enumerate(f):
            if limit and i >= limit:
                break
            m = APACHE_PATTERN.match(line)
            if m:
                result["parsed"] += 1
                ip, ts, method, path_str, status, size = m.groups()
                result["ips"][ip] += 1
                result["methods"][method] += 1
                result["paths"][path_str] += 1
                result["statuses"][status] += 1
                # Check for suspicious patterns
                if any(x in path_str.lower() for x in ["admin", "wp-admin", ".env", "config.php", "sql", "union select", "../../"]):
                    result["suspicious"].append({"line": i + 1, "ip": ip, "path": path_str, "reason": "probe/sqli/lfi"})
                elif status in ("403", "401"):
                    result["suspicious"].append({"line": i + 1, "ip": ip, "path": path_str, "reason": f"HTTP {status}"})
            result["total_lines"] = i + 1
    # Summarize
    result["top_ips"] = result["ips"].most_common(10)
    result["top_paths"] = result["paths"].most_common(10)
    result["top_statuses"] = dict(result["statuses"].most_common())
    return result

def parse_auth_log(path: str, limit: int = 5000) -> dict:
    """Parse auth logs for failed logins, sudo, sshd events."""
    if not os.path.exists(path):
        return {"error": f"File not found: {path}"}
    result = {"type": "auth", "total_lines": 0, "failed_logins": 0, "successful_logins": 0, "sudo_events": [], "failed_ips": Counter(), "failed_users": Counter(), "events": [], "file": path}
    with open(path, errors="replace") as f:
        for i, line in enumerate(f):
            if limit and i >= limit:
                break
            m = AUTH_PATTERN.search(line)
            if m:
                ts, host, service, msg = m.groups()
                result["total_lines"] = i + 1
                if "Failed password" in msg:
                    result["failed_logins"] += 1
                    ip_m = re.search(r'from (\S+)', msg)
                    user_m = re.search(r'invalid user (\S+)', msg) or re.search(r'for (\S+) from', msg)
                    if ip_m:
                        result["failed_ips"][ip_m.group(1)] += 1
                    if user_m:
                        result["failed_users"][user_m.group(1)] += 1
                elif "Accepted password" in msg or "Accepted publickey" in msg:
                    result["successful_logins"] += 1
                elif "sudo" in service and "COMMAND" in msg:
                    result["sudo_events"].append({"line": i + 1, "command": msg})
                elif "FAILED LOGIN" in msg or "authentication failure" in msg:
                    result["failed_logins"] += 1
    result["top_failed_ips"] = result["failed_ips"].most_common(10)
    result["top_failed_users"] = result["failed_users"].most_common(10)
    return result

def analyze_custom(path: str, patterns: list[str], limit: int = 5000) -> dict:
    """Analyze a custom log file for given patterns."""
    if not os.path.exists(path):
        return {"error": f"File not found: {path}"}
    compiled = [re.compile(p, re.I) for p in patterns]
    result = {"type": "custom", "file": path, "total_lines": 0, "matched_lines": 0, "matches": [], "pattern_counts": Counter()}
    with open(path, errors="replace") as f:
        for i, line in enumerate(f):
            if limit and i >= limit:
                break
            result["total_lines"] = i + 1
            for pi, pattern in enumerate(compiled):
                if pattern.search(line):
                    result["matched_lines"] += 1
                    result["pattern_counts"][patterns[pi]] += 1
                    result["matches"].append({"line": i + 1, "pattern": patterns[pi], "content": line[:200].strip()})
                    break
    return result

def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "Usage: logparser_assist.py <action> [args]"}, indent=2))
        sys.exit(1)
    action = sys.argv[1]
    try:
        extra = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    except (json.JSONDecodeError, IndexError):
        extra = {}

    if action == "parse-apache":
        path = extra.get("path", "")
        limit = extra.get("limit", 10000)
        if not path:
            print(json.dumps({"ok": False, "error": "path required"}, indent=2))
            return
        r = parse_apache(path, limit)
        print(json.dumps({"ok": True, "action": "parse-apache", "result": r, "ts": now_iso()}, indent=2))

    elif action == "parse-auth":
        path = extra.get("path", "")
        limit = extra.get("limit", 5000)
        if not path:
            print(json.dumps({"ok": False, "error": "path required"}, indent=2))
            return
        r = parse_auth_log(path, limit)
        print(json.dumps({"ok": True, "action": "parse-auth", "result": r, "ts": now_iso()}, indent=2))

    elif action == "analyze-custom":
        path = extra.get("path", "")
        patterns = extra.get("patterns", ["error", "fail", "warn", "exception", "timeout", "denied"])
        limit = extra.get("limit", 5000)
        if not path:
            print(json.dumps({"ok": False, "error": "path required"}, indent=2))
            return
        r = analyze_custom(path, patterns, limit)
        print(json.dumps({"ok": True, "action": "analyze-custom", "result": r, "ts": now_iso()}, indent=2))

    else:
        print(json.dumps({"ok": False, "error": f"Unknown action: {action}"}, indent=2))

if __name__ == "__main__":
    main()