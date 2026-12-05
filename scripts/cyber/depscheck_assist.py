#!/usr/bin/env python3
"""Dependency vulnerability scanner — checks for known CVEs in deps.

L4 Cyber Security Lab — Python Assisted Tools
"""

import json, sys, os, re
from datetime import datetime, timezone

KNOWN_VULN_DB = {
    "npm": {
        "lodash": [{"cve": "CVE-2021-23337", "max_version": "4.17.20", "severity": "high", "desc": "Prototype pollution in lodash"}],
        "express": [{"cve": "CVE-2022-24999", "max_version": "4.17.2", "severity": "medium", "desc": "Open redirect in express"}],
        "minimist": [{"cve": "CVE-2021-44906", "max_version": "1.2.5", "severity": "high", "desc": "Prototype pollution in minimist"}],
        "node-fetch": [{"cve": "CVE-2022-0235", "max_version": "2.6.6", "severity": "medium", "desc": "URL regex DoS in node-fetch"}],
        "axios": [{"cve": "CVE-2023-45857", "max_version": "1.5.0", "severity": "high", "desc": "Server-side request forgery in axios"}],
        "next": [{"cve": "CVE-2023-46298", "max_version": "13.5.5", "severity": "high", "desc": "Open redirect in Next.js"}],
        "json5": [{"cve": "CVE-2022-46175", "max_version": "2.2.1", "severity": "high", "desc": "Prototype pollution in JSON5"}],
        "semver": [{"cve": "CVE-2022-25883", "max_version": "7.5.1", "severity": "medium", "desc": "ReDoS in semver"}],
        "tar": [{"cve": "CVE-2021-37713", "max_version": "6.1.2", "severity": "high", "desc": "Arbitrary file overwrite in tar"}],
        "underscore": [{"cve": "CVE-2021-23358", "max_version": "1.12.0", "severity": "high", "desc": "Prototype pollution in underscore"}],
        "jquery": [{"cve": "CVE-2020-11023", "max_version": "3.5.0", "severity": "medium", "desc": "XSS in jQuery"}],
        "moment": [{"cve": "CVE-2022-24785", "max_version": "2.29.3", "severity": "medium", "desc": "Prototype pollution in moment"}],
    },
    "pypi": {
        "django": [{"cve": "CVE-2023-31047", "max_version": "4.2.1", "severity": "high", "desc": "Potential bypass in Django"}],
        "flask": [{"cve": "CVE-2023-30861", "max_version": "2.3.2", "severity": "medium", "desc": "XSS in Flask"}],
        "requests": [{"cve": "CVE-2023-32681", "max_version": "2.31.0", "severity": "medium", "desc": "Proxy bypass in requests"}],
        "urllib3": [{"cve": "CVE-2023-43804", "max_version": "2.0.6", "severity": "medium", "desc": "Cookie domain confusion in urllib3"}],
        "cryptography": [{"cve": "CVE-2023-50782", "max_version": "41.0.3", "severity": "high", "desc": "SSH protocol weakness in cryptography"}],
        "numpy": [{"cve": "CVE-2021-34141", "max_version": "1.22.0", "severity": "medium", "desc": "Buffer overflow in numpy"}],
        "pillow": [{"cve": "CVE-2023-50447", "max_version": "10.1.0", "severity": "high", "desc": "Buffer overflow in Pillow"}],
        "jinja2": [{"cve": "CVE-2024-22195", "max_version": "3.1.3", "severity": "medium", "desc": "XSS in Jinja2"}],
        "paramiko": [{"cve": "CVE-2023-48795", "max_version": "3.3.0", "severity": "high", "desc": "Terrapin SSH prefix truncation"}],
        "boto3": [{"cve": "CVE-2023-35917", "max_version": "1.28.0", "severity": "medium", "desc": "AWS S3 encryption bypass"}],
    },
    "gem": {
        "rails": [{"cve": "CVE-2023-38039", "max_version": "7.0.7", "severity": "high", "desc": "SQL injection in Rails"}],
        "devise": [{"cve": "CVE-2023-34099", "max_version": "4.9.2", "severity": "high", "desc": "Brute-force protection bypass in Devise"}],
        "puma": [{"cve": "CVE-2023-40175", "max_version": "6.3.1", "severity": "high", "desc": "HTTP request smuggling in Puma"}],
        "nokogiri": [{"cve": "CVE-2023-51702", "max_version": "1.15.4", "severity": "high", "desc": "XXE in Nokogiri"}],
        "sidekiq": [{"cve": "CVE-2023-26136", "max_version": "7.1.4", "severity": "medium", "desc": "XSS in Sidekiq"}],
    },
}

def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

def compare_versions(ver_a: str, ver_b: str) -> int:
    """Compare two semver strings. Returns -1, 0, 1."""
    try:
        a = [int(x) for x in re.split(r"[.\-]", ver_a) if x.isdigit()]
        b = [int(x) for x in re.split(r"[.\-]", ver_b) if x.isdigit()]
        for i in range(min(len(a), len(b))):
            if a[i] < b[i]: return -1
            if a[i] > b[i]: return 1
        return -1 if len(a) < len(b) else 1 if len(a) > len(b) else 0
    except Exception:
        return 0

def check_npm(filepath: str) -> list[dict]:
    """Parse package.json or package-lock.json for vulnerable deps."""
    findings = []
    if not os.path.exists(filepath):
        return [{"error": f"File not found: {filepath}"}]
    with open(filepath) as f:
        content = f.read()
    try:
        data = json.loads(content)
    except json.JSONDecodeError:
        return [{"error": "Invalid JSON"}]

    # Check package-lock.json structure
    if "packages" in data:
        for pkg_path, info in data["packages"].items():
            if pkg_path == "": continue
            name = pkg_path.split("/")[-1]
            version = info.get("version", "")
            findings.extend(_check_pkg("npm", name, version))
    elif "dependencies" in data:
        # Check direct deps
        for name, info in data.get("dependencies", {}).items():
            version = info if isinstance(info, str) else info.get("version", "")
            findings.extend(_check_pkg("npm", name, version))
            if isinstance(info, dict):
                for sub_name, sub_ver in info.get("dependencies", {}).items():
                    sub_version = sub_ver if isinstance(sub_ver, str) else sub_ver.get("version", "")
                    findings.extend(_check_pkg("npm", sub_name, sub_version))
    return findings

def check_pip(filepath: str) -> list[dict]:
    """Parse requirements.txt for vulnerable deps."""
    findings = []
    if not os.path.exists(filepath):
        return [{"error": f"File not found: {filepath}"}]
    with open(filepath) as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#") or line.startswith("-"):
                continue
            m = re.match(r"([A-Za-z0-9_\-\.]+)\s*[=<>!~]+\s*([\d\.]+)", line, re.I)
            if m:
                name = m.group(1).lower()
                version = m.group(2)
                findings.extend(_check_pkg("pypi", name, version))
    return findings

def check_gem(filepath: str) -> list[dict]:
    """Parse Gemfile.lock for vulnerable deps."""
    findings = []
    if not os.path.exists(filepath):
        return [{"error": f"File not found: {filepath}"}]
    with open(filepath) as f:
        lines = f.readlines()
    current_gem = None
    for line in lines:
        m = re.match(r"^\s{4}(\w[\w\-\.]+)\s+\(([\d\.]+)", line)
        if m:
            current_gem = m.group(1).lower()
            version = m.group(2)
            findings.extend(_check_pkg("gem", current_gem, version))
    return findings

def _check_pkg(ecosystem: str, name: str, version: str) -> list[dict]:
    """Check a single package against known vulns."""
    findings = []
    name = name.lower()
    db = KNOWN_VULN_DB.get(ecosystem, {})
    vulns = db.get(name, [])
    for vuln in vulns:
        if compare_versions(version, vuln["max_version"]) <= 0:
            findings.append({
                "ecosystem": ecosystem,
                "package": name,
                "installed_version": version,
                "cve": vuln["cve"],
                "severity": vuln["severity"],
                "description": vuln["desc"],
                "max_patched_version": vuln["max_version"],
            })
    return findings

def list_rules() -> dict:
    """List all known vulnerable packages."""
    result = {}
    for eco, packages in KNOWN_VULN_DB.items():
        result[eco] = []
        for pkg, vulns in packages.items():
            for v in vulns:
                result[eco].append({"package": pkg, "cve": v["cve"], "severity": v["severity"], "description": v["desc"]})
    return result

def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "Usage: depscheck_assist.py <action> [args]"}, indent=2))
        sys.exit(1)
    action = sys.argv[1]
    try:
        extra = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    except (json.JSONDecodeError, IndexError):
        extra = {}

    if action == "check-npm":
        path = extra.get("path", "")
        if not path:
            print(json.dumps({"ok": False, "error": "path required"}, indent=2))
            return
        r = check_npm(path)
        print(json.dumps({"ok": True, "action": "check-npm", "file": path, "findings": r, "count": len(r), "ts": now_iso()}, indent=2))

    elif action == "check-pip":
        path = extra.get("path", "")
        if not path:
            print(json.dumps({"ok": False, "error": "path required"}, indent=2))
            return
        r = check_pip(path)
        print(json.dumps({"ok": True, "action": "check-pip", "file": path, "findings": r, "count": len(r), "ts": now_iso()}, indent=2))

    elif action == "check-gem":
        path = extra.get("path", "")
        if not path:
            print(json.dumps({"ok": False, "error": "path required"}, indent=2))
            return
        r = check_gem(path)
        print(json.dumps({"ok": True, "action": "check-gem", "file": path, "findings": r, "count": len(r), "ts": now_iso()}, indent=2))

    elif action == "list-rules":
        r = list_rules()
        print(json.dumps({"ok": True, "action": "list-rules", "rules": r, "ts": now_iso()}, indent=2))

    else:
        print(json.dumps({"ok": False, "error": f"Unknown action: {action}"}, indent=2))

if __name__ == "__main__":
    main()