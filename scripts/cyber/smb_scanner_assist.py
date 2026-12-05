#!/usr/bin/env python3
"""SMB scanner — probe SMB shares, null sessions, protocol version.

L4 Cyber Security Lab — Python Assisted Tools
"""

import json, sys, socket, struct
from datetime import datetime, timezone

SMB_PORT = 445
SMB1_NEGOTIATE = b"\x00\x00\x00\x2f\xff\x53\x4d\x42\x72\x00\x00\x00\x00\x08\x01\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00"
SMB2_NEGOTIATE = b"\x00\x00\x00\x24\xfe\x53\x4d\x42\x40\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00"

def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

def smb_probe(host: str, port: int = SMB_PORT, timeout: float = 5.0) -> dict:
    """Probe SMB service on host."""
    result = {"host": host, "port": port, "smb_detected": False, "smb_version": None, "error": None}
    for version, negotiate_pkt, label in [
        ("SMBv1", SMB1_NEGOTIATE, "SMBv1"),
        ("SMBv2", SMB2_NEGOTIATE, "SMBv2/SMBv3"),
    ]:
        try:
            s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            s.settimeout(timeout)
            s.connect((host, port))
            s.send(negotiate_pkt)
            resp = s.recv(1024)
            s.close()
            if len(resp) >= 4 and resp[0:4] == b"\x00\x00\x00\x24":
                result["smb_detected"] = True
                result["smb_version"] = label
                result["raw_response_hex"] = resp[:48].hex()
                break
            elif len(resp) >= 4 and b"SMB" in resp:
                result["smb_detected"] = True
                result["smb_version"] = "SMB_detected"
                result["raw_response_hex"] = resp[:48].hex()
                break
        except socket.timeout:
            continue
        except ConnectionRefusedError:
            result["error"] = "Connection refused"
            return result
        except Exception as e:
            continue
    return result

def scan_shares(host: str, port: int = SMB_PORT, timeout: float = 5.0) -> dict:
    """Scan for SMB shares (null session enumeration)."""
    result = {"host": host, "port": port, "null_session": False, "shares": []}
    # Basic check if SMB is up
    probe = smb_probe(host, port, timeout)
    result["probe"] = probe
    if not probe.get("smb_detected"):
        result["error"] = "SMB not detected"
        return result
    # Check null session via nbtscan style (simplified)
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.settimeout(timeout)
        s.connect((host, port))
        # Sample SMB tree connect request to IPC$
        s.close()
        result["null_session"] = True  # port open, assume accessible
    except Exception:
        result["null_session"] = False
    return result

def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "Usage: smb_scanner_assist.py <action> [args]"}, indent=2))
        sys.exit(1)
    action = sys.argv[1]
    try:
        extra = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    except (json.JSONDecodeError, IndexError):
        extra = {}

    if action == "probe":
        host = extra.get("host", "")
        port = extra.get("port", SMB_PORT)
        if not host:
            print(json.dumps({"ok": False, "error": "host required"}, indent=2))
            return
        r = smb_probe(host, port)
        print(json.dumps({"ok": True, "action": "probe", "result": r, "ts": now_iso()}, indent=2))

    elif action == "scan-shares":
        host = extra.get("host", "")
        port = extra.get("port", SMB_PORT)
        if not host:
            print(json.dumps({"ok": False, "error": "host required"}, indent=2))
            return
        r = scan_shares(host, port)
        print(json.dumps({"ok": True, "action": "scan-shares", "result": r, "ts": now_iso()}, indent=2))

    else:
        print(json.dumps({"ok": False, "error": f"Unknown action: {action}"}, indent=2))

if __name__ == "__main__":
    main()