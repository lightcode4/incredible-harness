#!/usr/bin/env python3
"""IoT/OT scanner — MQTT, CoAP, Modbus, and industrial protocol detection.

L4 Cyber Security Lab — Python Assisted Tools
"""
import json, sys
from datetime import datetime, timezone

IOT_PROTOCOLS = {
    1883: {"name": "MQTT", "protocol": "MQTT", "description": "MQ Telemetry Transport", "default_tls": False},
    8883: {"name": "MQTT TLS", "protocol": "MQTT", "description": "MQTT over TLS", "default_tls": True},
    5683: {"name": "CoAP", "protocol": "CoAP", "description": "Constrained Application Protocol", "default_tls": False},
    5684: {"name": "CoAP DTLS", "protocol": "CoAP", "description": "CoAP with DTLS", "default_tls": True},
    502: {"name": "Modbus", "protocol": "Modbus TCP", "description": "Modbus TCP/IP", "default_tls": False},
    102: {"name": "IEC 61850", "protocol": "IEC 61850", "description": "IEC 61850 MMS", "default_tls": False},
    20000: {"name": "DNP3", "protocol": "DNP3", "description": "Distributed Network Protocol", "default_tls": False},
    44818: {"name": "EtherNet/IP", "protocol": "EtherNet/IP", "description": "Rockwell Automation", "default_tls": False},
    47808: {"name": "BACnet", "protocol": "BACnet", "description": "Building Automation and Control", "default_tls": False},
    4840: {"name": "OPC UA", "protocol": "OPC UA", "description": "OPC Unified Architecture", "default_tls": True},
    34962: {"name": "Profinet", "protocol": "Profinet", "description": "Process Field Net", "default_tls": False},
    34964: {"name": "Profinet RT", "protocol": "Profinet RT", "description": "Profinet Real-Time", "default_tls": False},
    # Additional IoT protocols
    808: {"name": "RTSP", "protocol": "RTSP", "description": "Real-Time Streaming Protocol (IP cams)", "default_tls": False},
    554: {"name": "RTSP Alt", "protocol": "RTSP", "description": "Real-Time Streaming", "default_tls": False},
    23: {"name": "Telnet", "protocol": "Telnet", "description": "Unencrypted console (common on IoT)", "default_tls": False},
    161: {"name": "SNMP", "protocol": "SNMP", "description": "Simple Network Management Protocol", "default_tls": False},
    1900: {"name": "UPnP", "protocol": "UPnP", "description": "Universal Plug and Play", "default_tls": False},
}

IOT_VULNERABILITIES = {
    "MQTT": [
        {"finding": "Unencrypted MQTT (port 1883 open)", "risk": "high", "desc": "Credentials and telemetry in plaintext"},
        {"finding": "MQTT without authentication", "risk": "critical", "desc": "Anyone can publish/subscribe to topics"},
        {"finding": "Default/empty MQTT credentials", "risk": "high", "desc": "Common on many IoT devices"},
    ],
    "Modbus": [
        {"finding": "Modbus TCP without authentication", "risk": "critical", "desc": "Anyone can read/write coils and registers"},
        {"finding": "Modbus function code 0x05 (write coil) accessible", "risk": "high", "desc": "Can toggle physical outputs"},
    ],
    "BACnet": [
        {"finding": "BACnet broadcast device discovery responds", "risk": "medium", "desc": "Device details exposed"},
    ],
    "SNMP": [
        {"finding": "SNMP with public/private community strings", "risk": "high", "desc": "Default read/write access"},
    ],
    "Telnet": [
        {"finding": "Telnet enabled with default credentials", "risk": "critical", "desc": "Full remote shell access"},
    ],
    "CoAP": [
        {"finding": "CoAP without DTLS (no encryption)", "risk": "medium", "desc": "Messages in plaintext"},
    ],
}

def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

def get_iot_protocols() -> dict:
    return {str(k): v for k, v in IOT_PROTOCOLS.items()}

def check_iot_ports(open_ports: list[int]) -> list[dict]:
    """Check a list of open ports against known IoT protocols."""
    findings = []
    for port in open_ports:
        if port in IOT_PROTOCOLS:
            proto = IOT_PROTOCOLS[port]
            findings.append({
                "port": port,
                "name": proto["name"],
                "protocol": proto["protocol"],
                "has_tls": proto["default_tls"],
                "description": proto["description"],
            })
    return findings

def iot_vulns_for_protocol(protocol: str) -> list[dict]:
    """Get vulnerabilities for a specific IoT protocol."""
    return IOT_VULNERABILITIES.get(protocol, [])

def mqtt_check(auth_enabled: bool = False, tls_enabled: bool = False) -> dict:
    """Check MQTT security posture."""
    findings = []
    if not tls_enabled:
        findings.append({"finding": "MQTT without TLS", "risk": "high", "desc": "Credentials sent in plaintext"})
    if not auth_enabled:
        findings.append({"finding": "MQTT without authentication", "risk": "critical", "desc": "Anonymous access allowed"})
    return {"mqtt_check": True, "findings": findings, "tls": tls_enabled, "auth": auth_enabled, "total_risks": len(findings)}

def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "Usage: iot_scanner_assist.py <action> [args]"}, indent=2)); sys.exit(1)
    action = sys.argv[1]
    try: extra = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    except: extra = {}
    if action == "check-ports":
        ports = extra.get("ports", [1883, 502, 5683])
        findings = check_iot_ports(ports)
        vulns = []
        for f in findings:
            vulns.extend(iot_vulns_for_protocol(f["protocol"]))
        print(json.dumps({"ok": True, "action": "check-ports", "findings": findings, "vulnerabilities": vulns, "ts": now_iso()}, indent=2))
    elif action == "protocols":
        print(json.dumps({"ok": True, "action": "protocols", "protocols": get_iot_protocols(), "count": len(IOT_PROTOCOLS), "ts": now_iso()}, indent=2))
    elif action == "mqtt-check":
        auth = extra.get("auth", False)
        tls = extra.get("tls", False)
        print(json.dumps({"ok": True, "action": "mqtt-check", **mqtt_check(auth, tls), "ts": now_iso()}, indent=2))
    else:
        print(json.dumps({"ok": False, "error": f"Unknown action: {action}"}, indent=2))

if __name__ == "__main__":
    main()