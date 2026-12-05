#!/usr/bin/env python3
"""
Bug Bounty Assistant — Heavy lifting for bug bounty program management,
scope import from platforms (HackerOne, Bugcrowd, Intigriti), finding
tracking/dedup, CVSS scoring, and report generation.

Called by the TypeScript bridge via `python3 scripts/cyber/bugbounty_assist.py`.
Accepts JSON on stdin, returns JSON on stdout.
"""
import json
import sys
import re
import math
import hashlib
from datetime import datetime
from typing import Any


# ── Constants ──────────────────────────────────────────────────────

PLATFORM_PATTERNS = {
    "hackerone": [
        r"hackerone\.com/[a-z0-9._-]+/hacktivity",
        r"hackerone\.com/[a-z0-9._-]+",
    ],
    "bugcrowd": [
        r"bugcrowd\.com/[a-z0-9._-]+",
    ],
    "intigriti": [
        r"intigriti\.com/program/[a-z0-9._-]+",
    ],
}

DEFAULT_SEVERITIES = {
    "none": 0.0,
    "low": 0.1,
    "medium": 4.0,
    "high": 7.0,
    "critical": 9.0,
}

CVSS_METRICS = {
    "AV": {"N": 0.85, "A": 0.62, "L": 0.55, "P": 0.2},
    "AC": {"L": 0.77, "H": 0.44},
    "PR": {"N": 0.85, "L": 0.62, "H": 0.27},
    "UI": {"N": 0.85, "R": 0.62},
    "S": {"U": 1.0, "C": 1.0},
    "C": {"H": 0.56, "L": 0.22, "N": 0.0},
    "I": {"H": 0.56, "L": 0.22, "N": 0.0},
    "A": {"H": 0.56, "L": 0.22, "N": 0.0},
}

CWE_TOP_25 = {
    79: "Improper Neutralization of Input During Web Page Generation (XSS)",
    787: "Out-of-bounds Write",
    89: "Improper Neutralization of Special Elements in SQL Command (SQLi)",
    416: "Use After Free",
    78: "Improper Neutralization of Special Elements in OS Command (CMDi)",
    20: "Improper Input Validation",
    125: "Out-of-bounds Read",
    22: "Improper Limitation of a Pathname to a Restricted Directory (Path Traversal)",
    476: "NULL Pointer Dereference",
    862: "Missing Authorization",
    276: "Incorrect Default Permissions",
    798: "Use of Hard-coded Credentials",
    732: "Incorrect Permission Assignment for Critical Resource",
    287: "Improper Authentication",
    190: "Integer Overflow or Wraparound",
    502: "Deserialization of Untrusted Data",
    77: "Improper Neutralization of Special Elements in Command (Command Injection)",
    200: "Exposure of Sensitive Information to an Unauthorized Actor",
    119: "Improper Restriction of Operations within the Bounds of a Memory Buffer",
    400: "Uncontrolled Resource Consumption",
    306: "Missing Authentication for Critical Function",
    362: "Concurrent Execution using Shared Resource with Improper Synchronization (Race Condition)",
    295: "Improper Certificate Validation",
    94: "Improper Control of Generation of Code (Code Injection)",
    434: "Unrestricted Upload of File with Dangerous Type",
}


# ── Helpers ────────────────────────────────────────────────────────

def now_iso() -> str:
    return datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ")


# ── Scope Parsing ───────────────────────────────────────────────────

def parse_scope_text(text: str) -> dict:
    lines = [l.strip() for l in text.split("\n") if l.strip()]
    in_scope = []
    out_of_scope = []
    current = "in"

    for line in lines:
        ll = line.lower()
        if ll.startswith("# out") or ll.startswith("out of scope") or ll.startswith("out-of-scope"):
            current = "out"
            continue
        if ll.startswith("# in") or ll.startswith("in scope") or ll.startswith("in-scope"):
            current = "in"
            continue
        if ll.startswith("#") or ll.startswith("//") or ll.startswith("--"):
            continue
        entry = normalize_target(line)
        if entry:
            (in_scope if current == "in" else out_of_scope).append(entry)

    return {
        "platform": detect_platform(text),
        "in_scope": in_scope,
        "out_of_scope": out_of_scope,
        "total_targets": len(in_scope) + len(out_of_scope),
        "parsed_at": now_iso(),
    }


def detect_platform(text: str) -> str:
    for platform, patterns in PLATFORM_PATTERNS.items():
        for pat in patterns:
            if re.search(pat, text, re.IGNORECASE):
                return platform
    return "raw"


def normalize_target(raw: str) -> dict | None:
    raw = raw.strip().rstrip(".")
    if not raw or raw.startswith("#") or raw.startswith("//"):
        return None
    kind = "domain"
    val = raw
    if raw.startswith("*."):
        kind = "wildcard"
        val = raw[2:]
    elif re.match(r"^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}(/\d{1,2})?$", raw):
        kind = "ip_range" if "/" in raw else "ip"
    elif raw.startswith("http"):
        kind = "url"
    elif raw.startswith("android:") or raw.startswith("ios:") or raw.startswith("web:"):
        kind = "asset_type"
        val = raw.split(":", 1)[1].strip() if ":" in raw else raw
    elif re.match(r"^[a-z0-9][a-z0-9.-]+\.[a-z]{2,}$", raw, re.IGNORECASE):
        kind = "domain"
    elif re.match(r"^[a-f0-9]{32}$", raw, re.IGNORECASE) or re.match(r"^[a-f0-9]{40}$", raw, re.IGNORECASE):
        kind = "hash"
    else:
        kind = "unknown"
    return {"kind": kind, "value": val, "raw": raw}


# ── CVSS 3.1 Calculator ────────────────────────────────────────────

def calculate_cvss(params: dict) -> dict:
    vector = params.get("vector", "")
    if not vector:
        parts = ["CVSS:3.1"]
        for key in ["AV", "AC", "PR", "UI", "S", "C", "I", "A"]:
            val = params.get(key, "")
            if val in CVSS_METRICS.get(key, {}):
                parts.append(f"{key}:{val}")
        vector = "/".join(parts)
    if not vector.startswith("CVSS:3.1"):
        return {"error": "Invalid vector string", "vector": vector}

    metrics = {}
    for m in re.findall(r"([A-Z]+):([A-Z]+)", vector):
        metrics[m[0]] = m[1]

    required_metrics = ["AV", "AC", "PR", "UI", "S", "C", "I", "A"]
    missing = [k for k in required_metrics if k not in metrics]
    if missing:
        return {"error": f"Missing metrics: {', '.join(missing)}", "vector": vector}

    av = CVSS_METRICS["AV"].get(metrics["AV"], 0)
    ac = CVSS_METRICS["AC"].get(metrics["AC"], 0)
    pr = CVSS_METRICS["PR"].get(metrics["PR"], 0)
    ui = CVSS_METRICS["UI"].get(metrics["UI"], 0)
    s_val = metrics["S"]
    c = CVSS_METRICS["C"].get(metrics["C"], 0)
    i_val = CVSS_METRICS["I"].get(metrics["I"], 0)
    a = CVSS_METRICS["A"].get(metrics["A"], 0)

    iss = 1 - ((1 - c) * (1 - i_val) * (1 - a))
    impact = 6.42 * iss if s_val == "U" else 7.52 * (iss - 0.029) - 3.25 * ((iss - 0.02) ** 15)
    exploitability = 8.22 * av * ac * pr * ui

    if impact <= 0:
        base = 0
    elif s_val == "U":
        base = round(min(impact + exploitability, 10), 1)
    else:
        base = round(min(1.176 * (impact + exploitability), 10), 1)

    if base >= 9.0:
        severity = "critical"
    elif base >= 7.0:
        severity = "high"
    elif base >= 4.0:
        severity = "medium"
    elif base >= 0.1:
        severity = "low"
    else:
        severity = "none"

    return {
        "vector": vector,
        "base_score": base,
        "severity": severity,
        "impact_subscore": round(iss, 4),
        "impact_score": round(impact, 4),
        "exploitability_score": round(exploitability, 4),
        "metrics": metrics,
    }


# ── Finding Dedup ──────────────────────────────────────────────────

STOP_WORDS = {
    "the", "a", "an", "is", "are", "was", "were", "be",
    "been", "being", "have", "has", "had", "do", "does",
    "did", "will", "would", "could", "should", "may",
    "might", "shall", "can", "need", "dare", "ought",
    "used", "to", "of", "in", "for", "on", "with",
    "at", "by", "from", "as", "into", "through",
    "during", "before", "after", "above", "below",
    "between", "out", "off", "over", "under", "again",
    "further", "then", "once",
}


def dedup_findings(input_data: dict) -> dict:
    findings = input_data.get("findings", [])
    threshold = float(input_data.get("threshold", 0.7))
    if not findings:
        return {"findings": [], "duplicates_removed": 0, "unique_count": 0}

    def tokenize(f: dict) -> tuple[set[str], str]:
        title = (f.get("title") or "").strip()
        desc = (f.get("description") or "").strip()
        words = set(re.findall(r"[a-z0-9]+", (title + " " + desc).lower()))
        words -= STOP_WORDS
        fp = hashlib.md5(" ".join(sorted(words)).encode()).hexdigest()
        return words, fp

    cleaned = []
    for f in findings:
        words, fp = tokenize(f)
        cleaned.append({**f, "_words": words, "_fingerprint": fp})

    unique = []
    seen_fps: set[str] = set()
    dup_count = 0

    for f in cleaned:
        fp = f["_fingerprint"]
        if fp in seen_fps:
            dup_count += 1
            continue
        is_dup = False
        for u in unique:
            intersection = f["_words"] & u["_words"]
            union = f["_words"] | u["_words"]
            if len(union) > 0 and len(intersection) / len(union) >= threshold:
                is_dup = True
                dup_count += 1
                break
        if not is_dup:
            seen_fps.add(fp)
            clean = {k: v for k, v in f.items() if not k.startswith("_")}
            unique.append(clean)

    return {
        "findings": unique,
        "duplicates_removed": dup_count,
        "unique_count": len(unique),
        "threshold": threshold,
    }


# ── Report Generation ──────────────────────────────────────────────

def generate_report(params: dict) -> dict:
    program = params.get("program", "Untitled Program")
    researcher = params.get("researcher", "Anonymous")
    targets = params.get("targets", [])
    findings = params.get("findings", [])
    include_poc = params.get("include_poc", True)
    include_remediation = params.get("include_remediation", True)

    now = now_iso()
    severity_counts = {"critical": 0, "high": 0, "medium": 0, "low": 0, "none": 0}
    for f in findings:
        sev = (f.get("severity") or "none").lower()
        if sev in severity_counts:
            severity_counts[sev] += 1

    target_lines = "\n".join(
        f"- `{t.get('kind', 'unknown')}` {t.get('value', t.get('raw', '??'))}"
        for t in targets
    )

    report = f"""# Bug Bounty Report — {program}

**Researcher:** {researcher}
**Date:** {now}
**Total Findings:** {len(findings)}
**Severity Breakdown:** Critical {severity_counts['critical']}, High {severity_counts['high']}, Medium {severity_counts['medium']}, Low {severity_counts['low']}

---

## Scope

### In-Scope Targets
{target_lines or '_No targets defined_'}

---

## Executive Summary

This report documents {len(findings)} security finding(s) identified during the assessment of **{program}**.
"""

    if severity_counts["critical"] > 0 or severity_counts["high"] > 0:
        urgent = severity_counts["critical"] + severity_counts["high"]
        report += f"\n> **⚠ Urgent:** {urgent} high-severity finding(s) require immediate attention.\n\n"

    report += "## Findings\n\n"
    for i, f in enumerate(findings, 1):
        title = f.get("title", f"Finding #{i}")
        sev = f.get("severity", "medium")
        cvss = f.get("cvss_score", "N/A")
        cwe = f.get("cwe_id", "N/A")
        desc = f.get("description", "No description provided.")
        steps = f.get("steps_to_reproduce") or f.get("poc_steps", "")
        impact = f.get("impact", "")
        remediation = f.get("remediation", "")

        report += f"""### {i}. {title}
**Severity:** `{sev.upper()}` | **CVSS:** {cvss} | **CWE:** {cwe}

**Description:**
{desc}

"""
        if steps:
            report += f"**Steps to Reproduce:**\n{steps}\n\n"
        if impact:
            report += f"**Impact:**\n{impact}\n\n"
        if include_remediation and remediation:
            report += f"**Remediation:**\n{remediation}\n\n"
        if include_poc and f.get("poc"):
            report += f"**Proof of Concept:**\n```\n{f['poc']}\n```\n\n"
        report += "---\n\n"

    report += f"---\n\n*Report generated by LightCode⁴ Bug Bounty Assistant on {now}*\n"
    return {
        "report_markdown": report,
        "program": program,
        "researcher": researcher,
        "finding_count": len(findings),
        "severity_summary": severity_counts,
        "generated_at": now,
    }


# ── Program Stats ──────────────────────────────────────────────────

def program_stats(params: dict) -> dict:
    findings = params.get("findings", [])
    severity_counts = {"critical": 0, "high": 0, "medium": 0, "low": 0, "none": 0}
    cwe_counts: dict[str, int] = {}
    max_severity = "none"
    total_cvss = 0.0
    cvss_count = 0

    for f in findings:
        sev = (f.get("severity") or "none").lower()
        if sev in severity_counts:
            severity_counts[sev] += 1
        if sev in DEFAULT_SEVERITIES and DEFAULT_SEVERITIES[sev] > DEFAULT_SEVERITIES.get(max_severity, 0):
            max_severity = sev
        cwe = f.get("cwe_id", "")
        if cwe:
            cwe_counts[cwe] = cwe_counts.get(cwe, 0) + 1
        cs = f.get("cvss_score")
        if cs is not None:
            try:
                total_cvss += float(cs)
                cvss_count += 1
            except (ValueError, TypeError):
                pass

    top_cwe_details = []
    for cwe_id, cnt in sorted(cwe_counts.items(), key=lambda x: -x[1])[:10]:
        cwe_num = 0
        try:
            cwe_num = int(cwe_id.replace("CWE-", "").replace("cwe-", ""))
        except ValueError:
            pass
        top_cwe_details.append({"cwe_id": cwe_id, "count": cnt, "name": CWE_TOP_25.get(cwe_num, "")})

    return {
        "total_findings": len(findings),
        "severity_breakdown": severity_counts,
        "max_severity": max_severity,
        "avg_cvss": round(total_cvss / cvss_count, 2) if cvss_count > 0 else 0,
        "top_cwes": top_cwe_details,
        "hacker_ready": max_severity in ("high", "critical"),
    }


# ── Action Router ──────────────────────────────────────────────────

def handle_action(action: str, data: dict) -> dict:
    if action == "parse_scope":
        text = data.get("text", "")
        if not text:
            return {"ok": False, "error": "Missing 'text'"}
        return {"ok": True, "data": parse_scope_text(text)}

    elif action == "calculate_cvss":
        return {"ok": True, "data": calculate_cvss(data)}

    elif action == "dedup":
        return {"ok": True, "data": dedup_findings(data)}

    elif action == "generate_report":
        return {"ok": True, "data": generate_report(data)}

    elif action == "stats":
        return {"ok": True, "data": program_stats(data)}

    else:
        return {"ok": False, "error": f"Unknown action: {action}"}


if __name__ == "__main__":
    raw = sys.stdin.read()
    try:
        payload = json.loads(raw) if raw.strip() else {}
    except json.JSONDecodeError as e:
        print(json.dumps({"ok": False, "error": f"Invalid JSON input: {e}"}))
        sys.exit(1)

    action = payload.get("action", "")
    if not action:
        print(json.dumps({"ok": False, "error": "Missing 'action' field"}))
        sys.exit(1)

    result = handle_action(action, payload)
    print(json.dumps(result))