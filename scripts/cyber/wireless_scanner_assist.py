#!/usr/bin/env python3
"""Wireless scanner — WiFi SSID/AP detection, WPS checks, and Bluetooth scanning.

L4 Cyber Security Lab — Python Assisted Tools
"""
import json, sys
from datetime import datetime, timezone

def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

COMMON_WIFI_CHANNELS = {
    "2.4GHz": [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13],
    "5GHz": [36, 40, 44, 48, 52, 56, 60, 64, 100, 104, 108, 112, 116, 120, 124, 128, 132, 136, 140, 144, 149, 153, 157, 161, 165],
}

WEP_WPA = ["WEP", "WPA", "WPA2", "WPA3", "WPA2/WPA3 Mixed", "None (Open)", "WPA-Enterprise"]
WEAK_ENCRYPTION = ["WEP", "WPA", "None (Open)"]

def get_wifi_channels() -> dict:
    return COMMON_WIFI_CHANNELS

def analyze_network(ssid: str, encryption: str, channel: int, rssi: int = -60) -> dict:
    """Analyze a WiFi network for security issues."""
    findings = []
    if encryption in WEAK_ENCRYPTION:
        findings.append({"finding": f"Weak encryption: {encryption}", "risk": "critical"})
    if rssi > -50:
        findings.append({"finding": "Strong signal, may allow long-range attack", "risk": "medium"})
    if "default" in ssid.lower() or "linksys" in ssid.lower() or "netgear" in ssid.lower():
        findings.append({"finding": "Default SSID suggests default credentials likely", "risk": "medium"})
    if ssid.endswith("_5G") or ssid.endswith("-5G"):
        findings.append({"finding": "SSID reveals band segmentation", "risk": "low"})
    return {"ssid": ssid, "encryption": encryption, "channel": channel, "rssi": rssi, "findings": findings, "risk_score": len(findings)}

def check_wps(ssid: str, wps_enabled: bool = False) -> dict:
    """Check WPS vulnerability."""
    return {
        "ssid": ssid,
        "wps_enabled": wps_enabled,
        "wps_vulnerable": wps_enabled,
        "risk": "high" if wps_enabled else "none",
        "note": "WPS PIN can be brute-forced in 4-10 hours" if wps_enabled else None,
    }

def suggest_evil_twin_params(ssid: str, encryption: str = "WPA2") -> dict:
    """Suggest parameters for an evil twin attack."""
    return {
        "target_ssid": ssid,
        "suggested_ap_ssid": ssid,
        "channel": 6,
        "encryption": encryption,
        "interface": "wlan0mon",
        "handshake_capture": f"airodump-ng --bssid XX:XX:XX:XX:XX:XX -c 6 wlan0mon",
        "deauth_cmd": f"aireplay-ng -0 5 -a XX:XX:XX:XX:XX:XX wlan0mon",
    }

def parse_wireless_scan(raw_output: str) -> list[dict]:
    """Parse airodump-ng or iwlist scan output."""
    networks = []
    for line in raw_output.split("\n"):
        # Match typical iwlist or airodump line formats
        import re
        # Look for ESSID patterns
        m = re.search(r'ESSID:"([^"]+)"', line)
        if m:
            networks.append({"ssid": m.group(1), "source": "parsed"})
        # Look for Address patterns (BSSID)
        m = re.search(r'(?:Address|BSSID):\s*([0-9A-Fa-f:]{17})', line)
        if m:
            networks.append({"bssid": m.group(1), "source": "parsed"})
        # Look for Channel
        m = re.search(r'Channel:?\s*(\d+)', line)
        if m:
            networks.append({"channel": int(m.group(1))})
    return networks

def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "Usage: wireless_scanner_assist.py <action> [args]"}, indent=2)); sys.exit(1)
    action = sys.argv[1]
    try: extra = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    except: extra = {}
    if action == "analyze":
        ssid = extra.get("ssid", "TestNetwork")
        encryption = extra.get("encryption", "WPA2")
        channel = extra.get("channel", 6)
        rssi = extra.get("rssi", -60)
        print(json.dumps({"ok": True, "action": "analyze", **analyze_network(ssid, encryption, channel, rssi), "ts": now_iso()}, indent=2))
    elif action == "check-wps":
        ssid = extra.get("ssid", "TestNetwork")
        wps = extra.get("wps", False)
        print(json.dumps({"ok": True, "action": "check-wps", **check_wps(ssid, wps), "ts": now_iso()}, indent=2))
    elif action == "channels":
        print(json.dumps({"ok": True, "action": "channels", "channels": get_wifi_channels(), "ts": now_iso()}, indent=2))
    elif action == "evil-twin":
        ssid = extra.get("ssid", "TestNetwork")
        enc = extra.get("encryption", "WPA2")
        print(json.dumps({"ok": True, "action": "evil-twin", **suggest_evil_twin_params(ssid, enc), "ts": now_iso()}, indent=2))
    else:
        print(json.dumps({"ok": False, "error": f"Unknown action: {action}"}, indent=2))

if __name__ == "__main__":
    main()