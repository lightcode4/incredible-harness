#!/usr/bin/env python3
"""SNMP scanner — community strings, OID walk, service detection.

L4 Cyber Security Lab — Python Assisted Tools
"""

import json, sys, socket, struct
from datetime import datetime, timezone

COMMON_COMMUNITIES = ["public", "private", "manager", "admin", "read", "write", "community", "snmp", "c0m5r0", "all", "openview", "netman", "cisco", "hp", "ibm"]
SNMP_PORT = 161
SNMP_GET_REQUEST = b"\x30\x26\x02\x01\x01\x04\x06\x70\x75\x62\x6c\x69\x63\xa0\x19\x02\x04\x00\x00\x00\x01\x02\x01\x00\x02\x01\x00\x30\x0b\x30\x09\x06\x05\x2b\x06\x01\x02\x01\x01\x01\x00\x05\x00"

def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

def snmp_get(host: str, community: str = "public", port: int = SNMP_PORT, timeout: float = 3.0) -> dict:
    """Send an SNMP GET request for sysDescr."""
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.settimeout(timeout)
        # Build SNMP GET request packet with community string
        community_bytes = community.encode()
        pdu_type = b"\xa0"  # GetRequest
        req_id = b"\x02\x04\x00\x00\x00\x01"
        err = b"\x02\x01\x00\x02\x01\x00"
        oid = b"\x06\x05\x2b\x06\x01\x02\x01\x01\x01\x00"  # .1.3.6.1.2.1.1.1.0 = sysDescr
        null = b"\x05\x00"
        vbl = b"\x30" + struct.pack("B", len(oid) + len(null)) + oid + null
        pdu = pdu_type + struct.pack("B", len(req_id + err + vbl)) + req_id + err + vbl
        ver = b"\x02\x01\x01"  # v2c
        comm = b"\x04" + struct.pack("B", len(community_bytes)) + community_bytes
        seq = b"\x30" + struct.pack("B", len(ver + comm + pdu)) + ver + comm + pdu
        s.sendto(seq, (host, port))
        data, addr = s.recvfrom(4096)
        s.close()
        # Extract response info
        result = {"host": host, "port": port, "community": community, "responded": True, "response_size": len(data), "raw_hex": data[:64].hex()}
        # Try to extract string from response
        try:
            # Skip ASN.1 wrapping to find readable string
            text = data.decode("latin-1", errors="replace")
            result["raw_text_preview"] = text[:200]
        except Exception:
            pass
        return result
    except socket.timeout:
        return {"host": host, "port": port, "community": community, "responded": False, "error": "timeout"}
    except Exception as e:
        return {"host": host, "port": port, "community": community, "responded": False, "error": str(e)}

def scan_communities(host: str, port: int = SNMP_PORT, timeout: float = 3.0) -> list[dict]:
    """Brute-force common SNMP community strings."""
    results = []
    for community in COMMON_COMMUNITIES:
        r = snmp_get(host, community, port, timeout)
        results.append(r)
        if r["responded"]:
            break  # Stop at first hit
    return results

def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "Usage: snmp_scanner_assist.py <action> [args]"}, indent=2))
        sys.exit(1)
    action = sys.argv[1]
    try:
        extra = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    except (json.JSONDecodeError, IndexError):
        extra = {}

    if action == "probe":
        host = extra.get("host", "")
        community = extra.get("community", "public")
        port = extra.get("port", SNMP_PORT)
        if not host:
            print(json.dumps({"ok": False, "error": "host required"}, indent=2))
            return
        r = snmp_get(host, community, port)
        print(json.dumps({"ok": True, "action": "probe", "result": r, "ts": now_iso()}, indent=2))

    elif action == "scan-communities":
        host = extra.get("host", "")
        port = extra.get("port", SNMP_PORT)
        if not host:
            print(json.dumps({"ok": False, "error": "host required"}, indent=2))
            return
        r = scan_communities(host, port)
        found = [x for x in r if x.get("responded")]
        print(json.dumps({"ok": True, "action": "scan-communities", "host": host, "port": port, "results": r, "communities_found": len(found), "working": found, "ts": now_iso()}, indent=2))

    elif action == "list-communities":
        print(json.dumps({"ok": True, "action": "list-communities", "communities": COMMON_COMMUNITIES, "ts": now_iso()}, indent=2))

    else:
        print(json.dumps({"ok": False, "error": f"Unknown action: {action}"}, indent=2))

if __name__ == "__main__":
    main()