#!/usr/bin/env python3
"""PCAP analyser — read basic pcap metadata, protocols, endpoints.

L4 Cyber Security Lab — Python Assisted Tools
"""

import json, sys, os, struct, socket
from datetime import datetime, timezone
from collections import Counter

PCAP_MAGIC = b"\xd4\xc3\xb2\xa1"
PCAPNG_MAGIC = b"\x0a\x0d\x0d\x0a"

def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

def parse_pcap(path: str, max_packets: int = 1000) -> dict:
    """Parse a .pcap file header and first N packets."""
    if not os.path.exists(path):
        return {"error": f"File not found: {path}"}
    result = {"type": "pcap", "path": path, "valid_pcap": False, "packet_count": 0, "protocols": Counter(), "src_ips": Counter(), "dst_ips": Counter(), "src_ports": Counter(), "dst_ports": Counter(), "packet_sizes": [], "ts": now_iso()}
    try:
        with open(path, "rb") as f:
            magic = f.read(4)
            if magic == PCAP_MAGIC:
                result["valid_pcap"] = True
                result["format"] = "pcap"
                # Read global header
                f.read(20)  # skip: major(2), minor(2), tz(4), sigfigs(4), snaplen(4), network(4)
                result["endianness"] = "little" if magic == b"\xd4\xc3\xb2\xa1" else "big"
                # Parse packets
                while f.tell() < os.path.getsize(path) and result["packet_count"] < max_packets:
                    header = f.read(16)
                    if len(header) < 16:
                        break
                    if result["endianness"] == "little":
                        ts_sec, ts_usec, incl_len, orig_len = struct.unpack("<IIII", header)
                    else:
                        ts_sec, ts_usec, incl_len, orig_len = struct.unpack(">IIII", header)
                    data = f.read(incl_len)
                    if len(data) < incl_len:
                        break
                    result["packet_count"] += 1
                    result["packet_sizes"].append(incl_len)
                    # Parse Ethernet + IP header
                    if len(data) >= 34:
                        eth_type = struct.unpack("!H", data[12:14])[0] if len(data) >= 14 else 0
                        if eth_type == 0x0800 and len(data) >= 34:  # IPv4
                            ip_header = data[14:34]
                            ip_ihl = (ip_header[0] & 0x0F) * 4
                            if len(ip_header) >= 20:
                                src_ip = socket.inet_ntoa(ip_header[12:16])
                                dst_ip = socket.inet_ntoa(ip_header[16:20])
                                proto = ip_header[9]
                                result["src_ips"][src_ip] += 1
                                result["dst_ips"][dst_ip] += 1
                                if ip_ihl >= 20:
                                    transport = data[14 + ip_ihl:]
                                    if proto == 6 and len(transport) >= 2:  # TCP
                                        sp, dp = struct.unpack("!HH", transport[0:4])
                                        result["src_ports"][sp] += 1
                                        result["dst_ports"][dp] += 1
                                        result["protocols"]["TCP"] += 1
                                    elif proto == 17 and len(transport) >= 2:  # UDP
                                        sp, dp = struct.unpack("!HH", transport[0:4])
                                        result["src_ports"][sp] += 1
                                        result["dst_ports"][dp] += 1
                                        result["protocols"]["UDP"] += 1
                                    elif proto == 1:
                                        result["protocols"]["ICMP"] += 1
                                    else:
                                        result["protocols"][f"IP-{proto}"] += 1
                        elif eth_type == 0x0806:
                            result["protocols"]["ARP"] += 1
                        elif eth_type == 0x86DD and len(data) >= 54:
                            result["protocols"]["IPv6"] += 1
            elif magic[:4] == PCAPNG_MAGIC:
                result["valid_pcap"] = True
                result["format"] = "pcapng"
                result["note"] = "PCAP-NG detected (limited parsing)"
            else:
                result["error"] = f"Unknown magic: {magic.hex()}"
    except Exception as e:
        result["error"] = str(e)
    if result["packet_count"] > 0:
        result["avg_packet_size"] = sum(result["packet_sizes"]) // len(result["packet_sizes"])
    result["top_src_ips"] = result["src_ips"].most_common(10)
    result["top_dst_ips"] = result["dst_ips"].most_common(10)
    result["top_dst_ports"] = result["dst_ports"].most_common(10)
    return result

def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "Usage: pcap_analyser_assist.py <action> [args]"}, indent=2))
        sys.exit(1)
    action = sys.argv[1]
    try:
        extra = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    except (json.JSONDecodeError, IndexError):
        extra = {}

    if action == "analyze":
        path = extra.get("path", "")
        max_packets = extra.get("max_packets", 1000)
        if not path:
            print(json.dumps({"ok": False, "error": "path required"}, indent=2))
            return
        r = parse_pcap(path, max_packets)
        print(json.dumps({"ok": True, "action": "analyze", "result": r, "ts": now_iso()}, indent=2))
    else:
        print(json.dumps({"ok": False, "error": f"Unknown action: {action}"}, indent=2))

if __name__ == "__main__":
    main()