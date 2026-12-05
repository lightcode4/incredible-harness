#!/usr/bin/env python3
"""Docker security analyser — Dockerfile, docker-compose, config audit.

L4 Cyber Security Lab — Python Assisted Tools
"""

import json, sys, os, re
from datetime import datetime, timezone

DOCKERFILE_CHECKS = [
    {"id": "ROOT_USER", "pattern": r"^FROM\s+\S+", "severity": "medium", "desc": "Consider using a non-root user (USER directive)"},
    {"id": "LATEST_TAG", "pattern": r":latest", "severity": "medium", "desc": "Avoid 'latest' tag, pin to specific version"},
    {"id": "HARDCODED_SECRET", "pattern": r"(ENV\s+(PASS|SECRET|TOKEN|KEY|PWD|CREDENTIAL)\s*=\s*['\"]?\S+)", "severity": "high", "desc": "Hardcoded secret in ENV"},
    {"id": "ADD_OVER_COPY", "pattern": r"^ADD\s+", "severity": "low", "desc": "Prefer COPY over ADD unless extracting archives"},
    {"id": "APT_ADD_REPO", "pattern": r"apt-add-repository", "severity": "low", "desc": "Adding external APT repos increases supply chain risk"},
    {"id": "CURL_PIPE_BASH", "pattern": r"curl.*\|.*bash", "severity": "high", "desc": "Piping curl to bash is dangerous"},
    {"id": "WGET_PIPE_BASH", "pattern": r"wget.*\|.*bash", "severity": "high", "desc": "Piping wget to bash is dangerous"},
    {"id": "EXPOSE_ALL", "pattern": r"EXPOSE\s+0\.0\.0\.0", "severity": "medium", "desc": "Exposing on all interfaces"},
    {"id": "PRIVILEGED", "pattern": r"--privileged", "severity": "high", "desc": "Running in privileged mode"},
    {"id": "NO_HEALTHCHECK", "pattern": r"^FROM\s+", "severity": "low", "desc": "Consider adding HEALTHCHECK"},
    {"id": "CHMOD_777", "pattern": r"chmod\s+777", "severity": "high", "desc": "Setting world-writable permissions"},
    {"id": "SSH_COPY_ID", "pattern": r"ssh-copy-id", "severity": "high", "desc": "SSH keys built into image"},
    {"id": "NPM_NO_PACKAGE_LOCK", "pattern": r"npm\s+install", "severity": "low", "desc": "Consider using package-lock.json"},
    {"id": "PYTHON_PIP_NO_LOCK", "pattern": r"pip\s+install", "severity": "low", "desc": "Consider pinning pip versions"},
    {"id": "MULTI_STAGE", "pattern": r"^FROM\s+\S+\s+AS\s+", "severity": "info", "desc": "Multi-stage build detected (good)"},
]

COMPOSE_CHECKS = [
    {"id": "PORTS_ALL", "pattern": r"ports:\s*\n\s+- \"?0\.0\.0\.0", "severity": "medium", "desc": "Binding to all interfaces"},
    {"id": "NO_RESTART", "pattern": r"restart:\s+always|restart:\s+unless-stopped", "severity": "info", "desc": "Restart policy configured"},
    {"id": "PRIVILEGED_MODE", "pattern": r"privileged:\s+true", "severity": "high", "desc": "Privileged mode enabled"},
    {"id": "VOLUME_BIND", "pattern": r"volumes:\s*\n\s+- ./", "severity": "low", "desc": "Bind mount from host"},
    {"id": "ENV_FILE", "pattern": r"env_file:", "severity": "info", "desc": "Using env_file (good practice)"},
]

def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

def check_dockerfile(path: str) -> dict:
    if not os.path.exists(path):
        return {"error": f"File not found: {path}"}
    with open(path) as f:
        content = f.read()
    findings = []
    lines = content.split("\n")
    for check in DOCKERFILE_CHECKS:
        for i, line in enumerate(lines, 1):
            if re.search(check["pattern"], line, re.I):
                findings.append({
                    "line": i,
                    "id": check["id"],
                    "severity": check["severity"],
                    "description": check["desc"],
                    "line_content": line.strip()[:80],
                })
                break
    severity_order = {"critical": 0, "high": 1, "medium": 2, "low": 3, "info": 4}
    findings.sort(key=lambda x: severity_order.get(x["severity"], 99))
    return {"path": path, "findings": findings, "total": len(findings), "has_multi_stage": any(f["id"] == "MULTI_STAGE" for f in findings)}

def check_compose(path: str) -> dict:
    if not os.path.exists(path):
        return {"error": f"File not found: {path}"}
    with open(path) as f:
        content = f.read()
    findings = []
    for check in COMPOSE_CHECKS:
        if re.search(check["pattern"], content, re.MULTILINE | re.I):
            findings.append({
                "id": check["id"],
                "severity": check["severity"],
                "description": check["desc"],
            })
    return {"path": path, "findings": findings, "total": len(findings)}

def list_rules() -> dict:
    return {"dockerfile_checks": DOCKERFILE_CHECKS, "compose_checks": COMPOSE_CHECKS}

def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "Usage: dockersec_assist.py <action> [args]"}, indent=2))
        sys.exit(1)
    action = sys.argv[1]
    try:
        extra = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    except (json.JSONDecodeError, IndexError):
        extra = {}

    if action == "check-dockerfile":
        path = extra.get("path", "Dockerfile")
        r = check_dockerfile(path)
        print(json.dumps({"ok": True, "action": "check-dockerfile", "result": r, "ts": now_iso()}, indent=2))

    elif action == "check-compose":
        path = extra.get("path", "docker-compose.yml")
        r = check_compose(path)
        print(json.dumps({"ok": True, "action": "check-compose", "result": r, "ts": now_iso()}, indent=2))

    elif action == "list-rules":
        print(json.dumps({"ok": True, "action": "list-rules", "rules": list_rules(), "ts": now_iso()}, indent=2))

    else:
        print(json.dumps({"ok": False, "error": f"Unknown action: {action}"}, indent=2))

if __name__ == "__main__":
    main()