#!/usr/bin/env python3
"""Vulnerability scanner — CVE lookup, CVSS scoring, and vulnerability matching.

L4 Cyber Security Lab — Python Assisted Tools
"""
import json, sys, re
from datetime import datetime, timezone
from urllib.request import Request, urlopen
from urllib.error import URLError, HTTPError

VULN_CATEGORIES = {
    "injection": ["SQL injection", "Command injection", "LDAP injection", "NoSQL injection", "XXE"],
    "broken_auth": ["Broken Authentication", "Session Management", "Weak passwords", "Default creds"],
    "sensitive_data": ["Sensitive Data Exposure", "Missing encryption", "Weak TLS", "PII leakage"],
    "xxe": ["XML External Entities", "XXE injection", "Document parsing"],
    "access_control": ["Broken Access Control", "IDOR", "Privilege Escalation", "Missing AuthZ"],
    "misconfiguration": ["Security Misconfiguration", "Default configs", "CORS misconfig", "Verbose errors"],
    "xss": ["Cross-Site Scripting", "XSS stored", "XSS reflected", "DOM XSS"],
    "deserialization": ["Insecure Deserialization", "Java deserialization", "PHP unserialize"],
    "components": ["Known Vulnerabilities", "Outdated libraries", "Component with known vulns"],
    "logging": ["Insufficient Logging", "Missing monitoring", "No audit trail"],
    "ssrf": ["Server-Side Request Forgery", "SSRF"],
    "csrf": ["Cross-Site Request Forgery", "CSRF"],
}

CVSS_SEVERITY = [
    {"min": 9.0, "max": 10.0, "severity": "CRITICAL"},
    {"min": 7.0, "max": 8.9, "severity": "HIGH"},
    {"min": 4.0, "max": 6.9, "severity": "MEDIUM"},
    {"min": 0.1, "max": 3.9, "severity": "LOW"},
]

SOFTWARE_VULNS = {
    "apache http server": [{"cve": "CVE-2021-41773", "cvss": 7.5, "desc": "Path traversal"}],
    "nginx": [{"cve": "CVE-2021-23017", "cvss": 6.1, "desc": "DNS resolution DoS"}],
    "openssl": [{"cve": "CVE-2022-3602", "cvss": 8.1, "desc": "X.509 Email Address 4-byte Buffer Overflow"}],
    "php": [{"cve": "CVE-2019-11043", "cvss": 9.8, "desc": "FPM Remote Code Execution"}],
    "mysql": [{"cve": "CVE-2023-21971", "cvss": 7.5, "desc": "MySQL Connectors RCE"}],
    "postgresql": [{"cve": "CVE-2023-2455", "cvss": 7.5, "desc": "Row Security Policies bypass"}],
    "wordpress": [{"cve": "CVE-2023-3460", "cvss": 8.8, "desc": "Ultimate Member Plugin RCE"}],
    "drupal": [{"cve": "CVE-2019-6340", "cvss": 7.5, "desc": "RESTful Web Services RCE"}],
    "joomla": [{"cve": "CVE-2023-23752", "cvss": 7.5, "desc": "Information disclosure"}],
}

def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

def cvss_score_to_severity(score: float) -> str:
    for band in CVSS_SEVERITY:
        if band["min"] <= score <= band["max"]:
            return band["severity"]
    return "UNKNOWN"

def cve_lookup(cve_id: str) -> dict:
    """Look up a CVE using NVD API."""
    if not re.match(r'^CVE-\d{4}-\d{4,}$', cve_id.upper()):
        return {"ok": False, "error": f"Invalid CVE format: {cve_id}"}
    try:
        url = f"https://services.nvd.nist.gov/rest/json/cves/2.0?cveId={cve_id.upper()}"
        req = Request(url, headers={"User-Agent": "LightCode4-CyberLab/1.0"})
        resp = urlopen(req, timeout=10)
        data = json.loads(resp.read().decode("utf-8"))
        resp.close()
        vuln = data.get("vulnerabilities", [{}])[0].get("cve", {})
        metrics = vuln.get("metrics", {})
        cvss_data = metrics.get("cvssMetricV31", [{}])[0].get("cvssData", {}) or \
                    metrics.get("cvssMetricV30", [{}])[0].get("cvssData", {}) or {}
        desc = ""
        for d in vuln.get("descriptions", []):
            if d.get("lang") == "en":
                desc = d.get("value", "")
                break
        return {
            "ok": True,
            "cve": cve_id.upper(),
            "cvss": cvss_data.get("baseScore", 0),
            "severity": cvss_data.get("baseSeverity", "UNKNOWN"),
            "vector": cvss_data.get("vectorString", ""),
            "description": desc,
            "published": vuln.get("published", ""),
        }
    except HTTPError as e:
        return {"ok": False, "error": f"NVD API returned {e.code}"}
    except Exception as e:
        return {"ok": False, "error": str(e)}

def known_vulns_for_software(software: str) -> list[dict]:
    """Look up known vulnerabilities for a software name."""
    sw_lower = software.lower()
    for key, vulns in SOFTWARE_VULNS.items():
        if key in sw_lower or sw_lower in key:
            return vulns
    return []

def categorize_vulnerability(desc: str) -> list[str]:
    """Categorize a vulnerability description."""
    desc_lower = desc.lower()
    matched = []
    for cat, keywords in VULN_CATEGORIES.items():
        for kw in keywords:
            if any(w in desc_lower for w in kw.lower().split()):
                if cat not in matched:
                    matched.append(cat)
                break
    return matched

def manual_checklist() -> dict:
    """Return OWASP Top 10 + CWE checklist for manual review."""
    return {
        "owasp_top_10_2021": [
            "A01: Broken Access Control",
            "A02: Cryptographic Failures",
            "A03: Injection",
            "A04: Insecure Design",
            "A05: Security Misconfiguration",
            "A06: Vulnerable and Outdated Components",
            "A07: Identification and Authentication Failures",
            "A08: Software and Data Integrity Failures",
            "A09: Security Logging and Monitoring Failures",
            "A10: Server-Side Request Forgery",
        ],
        "cwe_top_25_2023": [
            "CWE-787: Out-of-bounds Write", "CWE-79: XSS",
            "CWE-89: SQL Injection", "CWE-416: Use After Free",
            "CWE-78: OS Command Injection", "CWE-20: Input Validation",
            "CWE-125: Out-of-bounds Read", "CWE-22: Path Traversal",
            "CWE-352: CSRF", "CWE-434: Unrestricted Upload",
            "CWE-862: Missing Authorization", "CWE-476: NULL Pointer Dereference",
        ],
    }

def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "Usage: vuln_scanner_assist.py <action> [args]"}, indent=2)); sys.exit(1)
    action = sys.argv[1]
    try: extra = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    except: extra = {}
    if action == "cve-lookup":
        cve = extra.get("cve", "")
        if not cve:
            print(json.dumps({"ok": False, "error": "cve required"})); return
        print(json.dumps({"ok": True, "action": "cve-lookup", **cve_lookup(cve), "ts": now_iso()}, indent=2))
    elif action == "software-vulns":
        software = extra.get("software", "")
        if not software:
            print(json.dumps({"ok": False, "error": "software required"})); return
        vulns = known_vulns_for_software(software)
        print(json.dumps({"ok": True, "action": "software-vulns", "software": software, "vulns": vulns, "count": len(vulns), "ts": now_iso()}, indent=2))
    elif action == "checklist":
        print(json.dumps({"ok": True, "action": "checklist", **manual_checklist(), "ts": now_iso()}, indent=2))
    else:
        print(json.dumps({"ok": False, "error": f"Unknown action: {action}"}, indent=2))

if __name__ == "__main__":
    main()