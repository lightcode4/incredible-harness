#!/usr/bin/env python3
"""
C2 Assistant — Heavy lifting for Sliver C2 session parsing,
payload generation configs, listener management, and task automation.

Called by the TypeScript bridge via `python3 scripts/cyber/c2_assist.py`.
Accepts JSON on stdin, returns JSON on stdout.
"""
import json
import sys
import re
import struct
import base64
import os
from typing import Any


# Common C2 profile templates
C2_PROFILES = {
    "sliver_https": {
        "name": "Sliver HTTPS",
        "type": "sliver",
        "config": {
            "protocol": "https",
            "port": 443,
            "jitter": {"min": 30, "max": 120},
            "poll_interval": 60,
            "user_agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            "uri": ["/api/v1/analytics", "/api/v1/health", "/api/v1/events"],
            "secure": True,
            "domain_front": None,
        },
    },
    "sliver_dns": {
        "name": "Sliver DNS",
        "type": "sliver",
        "config": {
            "protocol": "dns",
            "port": 53,
            "jitter": {"min": 60, "max": 300},
            "poll_interval": 120,
            "dns_domain": "cdn-update.company.com",
            "dns_sub": "update",
            "dns_sub_rotation": True,
        },
    },
    "mythic_http": {
        "name": "Mythic HTTP",
        "type": "mythic",
        "config": {
            "callback_host": "https://analytics.company.com",
            "callback_interval": 30,
            "callback_jitter_min": 5,
            "callback_jitter_max": 30,
            "encrypted": True,
            "encryption_type": "aes256-gcm",
            "user_agent": "Mozilla/5.0 (X11; Linux x86_64; rv:102.0)",
        },
    },
    "cobalt_https": {
        "name": "Cobalt Strike HTTPS",
        "type": "cobalt",
        "config": {
            "beacon_type": "https",
            "port": 443,
            "dns_beacon": False,
            "http_post_size": 4096,
            "http_post_uri": "/submit.php",
            "jitter": 30,
            "sleeptime": 60000,
            "user_agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0",
        },
    },
}


def generate_payload_config(profile_id: str, custom_domain: str | None = None) -> dict | None:
    """Generate a C2 payload configuration from a profile template."""
    if profile_id not in C2_PROFILES:
        return None

    profile = json.loads(json.dumps(C2_PROFILES[profile_id]))  # deep copy
    if custom_domain:
        config = profile["config"]
        for key in config:
            if isinstance(config[key], str):
                config[key] = config[key].replace("company.com", custom_domain)
            elif isinstance(config[key], list):
                config[key] = [s.replace("company.com", custom_domain) for s in config[key] if isinstance(s, str)]

    return profile


def parse_sliver_session_log(log_content: str) -> list[dict]:
    """Parse Sliver C2 session logs into structured events."""
    sessions = []
    current = {}

    patterns = [
        (r"Session (\w+) joined", "event", "joined"),
        (r"Session (\w+) exited", "event", "exited"),
        (r"(\w+) \(Platform: (\w+), Hostname: (\w+), IP: ([\d.]+)\)", "session_info"),
        (r"\[task\] (\w+) -> (.+)", "task"),
        (r"\[output\] (.+)", "output"),
    ]

    for line in log_content.split("\n"):
        line = line.strip()
        if not line:
            continue

        for pattern, kind, *extra in patterns:
            m = re.search(pattern, line)
            if m:
                if kind == "event":
                    sessions.append({
                        "session_id": m.group(1),
                        "event": extra[0] if extra else "unknown",
                        "timestamp": line[:25] if len(line) > 25 else "",
                    })
                elif kind == "session_info":
                    current = {
                        "session_id": m.group(1),
                        "platform": m.group(2),
                        "hostname": m.group(3),
                        "ip": m.group(4),
                        "events": [],
                    }
                    sessions.append(current)
                elif kind == "task":
                    if current:
                        current.setdefault("tasks", []).append({
                            "id": m.group(1),
                            "command": m.group(2),
                        })
                elif kind == "output":
                    if current:
                        current.setdefault("outputs", []).append(m.group(1))

    return sessions


def generate_beacon_timeline(sessions: list[dict], duration_hours: int = 24) -> list[dict]:
    """Generate a synthetic beacon timeline for testing C2 detection."""
    import time
    import random
    from datetime import datetime, timedelta

    now = datetime.now()
    timeline = []

    for session in sessions:
        sid = session.get("session_id", "unknown")
        for h in range(duration_hours * 6):  # every 10 minutes
            t = now - timedelta(hours=duration_hours) + timedelta(minutes=h * 10)
            jitter = random.randint(-30, 30)
            if random.random() < 0.85:  # 85% beacon rate
                timeline.append({
                    "timestamp": t.isoformat(),
                    "session_id": sid,
                    "event": "beacon",
                    "jitter_ms": jitter * 1000,
                    "ip": session.get("ip", "0.0.0.0"),
                })

    return sorted(timeline, key=lambda x: x["timestamp"])


def encode_sliver_payload(profile: dict, output_format: str = "base64") -> dict:
    """Encode a Sliver payload configuration (mock)."""
    config_bytes = json.dumps(profile, indent=2).encode()
    
    result = {
        "profile_name": profile.get("name", "unknown"),
        "profile_type": profile.get("type", "generic"),
        "size_bytes": len(config_bytes),
    }

    if output_format == "base64":
        result["encoded"] = base64.b64encode(config_bytes).decode()
    elif output_format == "hex":
        result["encoded"] = config_bytes.hex()
    elif output_format == "json":
        result["encoded"] = profile
    else:
        result["encoded"] = profile

    return result


def detect_c2_beacon(headers: dict, body: str, uri: str) -> dict:
    """
    Analyze HTTP request/response for C2 beacon signatures.
    """
    import time
    
    findings = []
    combined = f"{json.dumps(headers)}\n{body}"
    combined_lower = combined.lower()

    # Check for C2 signatures
    signatures = [
        ("sliver_beacon", r"jitter|poll_interval|session_key|nonce"),
        ("cobalt_beacon", r"user-agent:.*(?:Mozilla/5\.0.*Chrome|Mozilla/4\.0)"),
        ("mythic_beacon", r"callback|apfell|mythic"),
        ("empire_beacon", r"empire|stager|powershell.*-e.*[A-Za-z0-9+/=]{100,}"),
        ("metasploit_beacon", r"meterpreter|stageless|reverse_http"),
        ("beacon_interval", r"\d{4,8}"),  # suspicious numeric tokens
        ("encoded_payload", r"[A-Za-z0-9+/]{100,}[=]{0,2}"),
        ("c2_uri", r"(?:/api/v\d/|/submit\.php|/gate\.php|/modules/|/newscreen|/desktop(?:\.json)?)"),
    ]

    for sig_name, sig_pattern in signatures:
        if re.search(sig_pattern, combined_lower):
            findings.append({
                "signature": sig_name,
                "confidence": 0.5 if "beacon" in sig_name else 0.7 if "encoded" in sig_name else 0.4,
                "pattern": sig_pattern,
            })

    # URI analysis
    if uri:
        suspicious_endpoints = ["/submit.php", "/gate.php", "/modules/", "/newscreen",
                                 "/desktop.json", "/tmj", "/jspb", "/ping"]
        for ep in suspicious_endpoints:
            if ep in uri:
                findings.append({
                    "signature": f"suspicious_uri_{ep.strip('/')}",
                    "confidence": 0.6,
                    "pattern": ep,
                })

    # Determine risk level
    if findings:
        max_conf = max(f["confidence"] for f in findings)
        if max_conf >= 0.7:
            risk = "high"
        elif max_conf >= 0.4:
            risk = "medium"
        else:
            risk = "low"
    else:
        risk = "none"

    return {
        "analyzed_at": time.time(),
        "risk": risk,
        "finding_count": len(findings),
        "findings": findings,
        "suggested_action": "block" if risk == "high" else "monitor" if risk == "medium" else "ignore",
    }


def main():
    input_data = json.load(sys.stdin)
    action = input_data.get("action", "list_profiles")

    result = {"ok": False, "error": None, "data": None}

    if action == "list_profiles":
        profiles = {k: {"name": v["name"], "type": v["type"]} for k, v in C2_PROFILES.items()}
        result["data"] = profiles
        result["ok"] = True

    elif action == "get_profile":
        profile_id = input_data.get("profile_id", "sliver_https")
        custom_domain = input_data.get("domain")
        profile = generate_payload_config(profile_id, custom_domain)
        if profile:
            result["data"] = profile
            result["ok"] = True
        else:
            result["error"] = f"Unknown profile: {profile_id}"

    elif action == "encode_payload":
        profile_id = input_data.get("profile_id", "sliver_https")
        domain = input_data.get("domain")
        fmt = input_data.get("format", "base64")
        profile = generate_payload_config(profile_id, domain)
        if profile:
            result["data"] = encode_sliver_payload(profile, fmt)
            result["ok"] = True
        else:
            result["error"] = f"Unknown profile: {profile_id}"

    elif action == "parse_logs":
        log = input_data.get("log", "")
        result["data"] = parse_sliver_session_log(log)
        result["ok"] = True

    elif action == "generate_timeline":
        sessions = input_data.get("sessions", [])
        hours = input_data.get("hours", 24)
        result["data"] = generate_beacon_timeline(sessions, hours)
        result["ok"] = True

    elif action == "detect_beacon":
        headers = input_data.get("headers", {})
        body = input_data.get("body", "")
        uri = input_data.get("uri", "")
        result["data"] = detect_c2_beacon(headers, body, uri)
        result["ok"] = True

    else:
        result["error"] = f"Unknown action: {action}"

    json.dump(result, sys.stdout, indent=2)


if __name__ == "__main__":
    main()