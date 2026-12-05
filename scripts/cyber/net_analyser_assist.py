#!/usr/bin/env python3
"""Network packet analyzer — PCAP reader, traffic analysis, and protocol detection.

L4 Cyber Security Lab — Python Assisted Tools
"""
import json, sys, os
from datetime import datetime, timezone

def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

PROTOCOL_PORTS = {
    21: "FTP", 22: "SSH", 23: "Telnet", 25: "SMTP", 53: "DNS",
    80: "HTTP", 110: "POP3", 123: "NTP", 143: "IMAP", 443: "HTTPS",
    445: "SMB", 993: "IMAPS", 995: "POP3S", 1433: "MSSQL", 1521: "Oracle",
    2049: "NFS", 3306: "MySQL", 3389: "RDP", 5432: "PostgreSQL",
    5900: "VNC", 6379: "Redis", 8080: "HTTP-Alt", 8443: "HTTPS-Alt",
    9090: "WebSocket", 27017: "MongoDB",
}

def analyze_pcap_basic(pcap_path: str) -> dict:
    """Basic analysis of a PCAP file using scapy if available."""
    result = {"file": pcap_path, "size_bytes": 0, "packet_count": 0, "protocols": {}, "src_ips": {}, "dst_ips": {}, "conversations": []}
    if not os.path.isfile(pcap_path):
        return {"ok": False, "error": f"File not found: {pcap_path}"}
    result["size_bytes"] = os.path.getsize(pcap_path)
    try:
        from scapy.all import rdpcap, IP, TCP, UDP
        packets = rdpcap(pcap_path)
        result["packet_count"] = len(packets)
        proto_counts = {}
        src_ips = {}
        dst_ips = {}
        conns = {}
        for pkt in packets:
            if IP in pkt:
                ip = pkt[IP]
                src_ips[ip.src] = src_ips.get(ip.src, 0) + 1
                dst_ips[ip.dst] = dst_ips.get(ip.dst, 0) + 1
                proto = "IP"
                if TCP in pkt:
                    proto = "TCP"
                    sport = pkt[TCP].sport
                    dport = pkt[TCP].dport
                    conn_key = f"{ip.src}:{sport}->{ip.dst}:{dport}"
                elif UDP in pkt:
                    proto = "UDP"
                    sport = pkt[UDP].sport
                    dport = pkt[UDP].dport
                    conn_key = f"{ip.src}:{sport}->{ip.dst}:{dport}"
                else:
                    conn_key = f"{ip.src}->{ip.dst}"
                proto_counts[proto] = proto_counts.get(proto, 0) + 1
                conns[conn_key] = conns.get(conn_key, 0) + 1
        result["protocols"] = proto_counts
        result["src_ips"] = dict(sorted(src_ips.items(), key=lambda x: -x[1])[:20])
        result["dst_ips"] = dict(sorted(dst_ips.items(), key=lambda x: -x[1])[:20])
        result["conversations"] = [{"conversation": k, "packets": v} for k, v in sorted(conns.items(), key=lambda x: -x[1])[:20]]
        result["scapy_available"] = True
    except ImportError:
        result["scapy_available"] = False
        result["note"] = "Install scapy for full PCAP analysis: pip install scapy"
    except Exception as e:
        result["error"] = str(e)
    return result

def port_analysis(ports: list[int]) -> list[dict]:
    """Analyze a list of ports for known services."""
    return [
        {"port": p, "service": PROTOCOL_PORTS.get(p, "Unknown"), "well_known": p in PROTOCOL_PORTS}
        for p in sorted(set(ports))
    ]

def traffic_pattern_check(ports: list[int]) -> dict:
    """Check for suspicious traffic patterns based on port use."""
    findings = []
    sensitive_ports = {21, 23, 3389, 22, 445, 1433, 3306, 5432, 6379, 5900}
    exposed = [p for p in ports if p in sensitive_ports]
    if exposed:
        findings.append({"finding": "Sensitive services exposed", "ports": exposed, "risk": "high"})
    web_ports = [p for p in ports if p in {80, 443, 8080, 8443}]
    if len(web_ports) >= 2:
        findings.append({"finding": "Multiple web interfaces detected", "ports": web_ports, "risk": "medium"})
    high_ports = [p for p in ports if p > 1024 and p not in PROTOCOL_PORTS]
    if len(high_ports) > 10:
        findings.append({"finding": "Many high ephemeral ports in use", "count": len(high_ports), "risk": "low"})
    return {"findings": findings, "count": len(findings)}

def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "Usage: net_analyser_assist.py <action> [args]"}, indent=2)); sys.exit(1)
    action = sys.argv[1]
    try: extra = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    except: extra = {}
    if action == "analyze-pcap":
        path = extra.get("path", "")
        if not path: print(json.dumps({"ok": False, "error": "path required"})); return
        print(json.dumps({"ok": True, "action": "analyze-pcap", **analyze_pcap_basic(path), "ts": now_iso()}, indent=2))
    elif action == "port-analysis":
        ports = extra.get("ports", [80, 443])
        print(json.dumps({"ok": True, "action": "port-analysis", "analysis": port_analysis(ports), "ts": now_iso()}, indent=2))
    elif action == "traffic-check":
        ports = extra.get("ports", [])
        if not ports: print(json.dumps({"ok": False, "error": "ports list required"})); return
        print(json.dumps({"ok": True, "action": "traffic-check", **traffic_pattern_check(ports), "ts": now_iso()}, indent=2))
    elif action == "protocols":
        prots = [{"port": k, "service": v} for k, v in sorted(PROTOCOL_PORTS.items())]
        print(json.dumps({"ok": True, "action": "protocols", "protocols": prots, "count": len(prots), "ts": now_iso()}, indent=2))
    else:
        print(json.dumps({"ok": False, "error": f"Unknown action: {action}"}, indent=2))

if __name__ == "__main__":
    main()