#!/usr/bin/env python3
"""MITM assistant — ARP spoofing detection, HTTP proxy config generation, traffic interception helpers.

L4 Cyber Security Lab — Python Assisted Tools
"""

import json, sys, socket, struct, hashlib
from datetime import datetime, timezone

def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

def detect_arp_spoof(interface: str = "") -> dict:
    """Detect potential ARP spoofing by checking for duplicate IP->MAC mappings.
    
    NOTE: Requires root/arp-scan on most systems. This is a detection-only tool.
    """
    result = {"interface": interface, "arp_table": [], "duplicates": [], "ts": now_iso()}
    try:
        import subprocess
        # Check arp table for duplicates
        out = subprocess.check_output(["arp", "-a"], timeout=5, stderr=subprocess.DEVNULL).decode("utf-8", errors="replace")
        lines = out.strip().split("\n")
        ip_to_mac = {}
        for line in lines:
            parts = line.split()
            if len(parts) >= 4:
                ip = parts[1].strip("()") if "(" in line else parts[0]
                mac = parts[3] if len(parts) > 3 else ""
                if ":" in mac and ip.count(".") == 3:
                    result["arp_table"].append({"ip": ip, "mac": mac})
                    if ip in ip_to_mac:
                        if ip_to_mac[ip] != mac:
                            result["duplicates"].append({"ip": ip, "mac1": ip_to_mac[ip], "mac2": mac})
                    else:
                        ip_to_mac[ip] = mac
    except FileNotFoundError:
        result["error"] = "arp command not found"
    except Exception as e:
        result["error"] = str(e)
    return result

def generate_proxy_pac(proxy_host: str, proxy_port: int = 8080, domains: list = None) -> str:
    """Generate a PAC (Proxy Auto-Config) file for MITM testing."""
    if domains is None:
        domains = []
    domain_list = ", ".join(f'"{d}"' for d in domains)
    return f"""function FindProxyForURL(url, host) {{
    // MITM test proxy configuration
    var domains = [{domain_list}];
    for (var i = 0; i < domains.length; i++) {{
        if (dnsDomainIs(host, domains[i])) {{
            return "PROXY {proxy_host}:{proxy_port}";
        }}
    }}
    return "DIRECT";
}}"""

def generate_mitmproxy_config(proxy_host: str = "0.0.0.0", proxy_port: int = 8080, upstream: str = "") -> dict:
    """Generate mitmproxy / mitmdump configuration."""
    config = {
        "listen_host": proxy_host,
        "listen_port": proxy_port,
        "mode": "regular",
        "ssl_insecure": True,
        "anticache": True,
    }
    if upstream:
        config["mode"] = "upstream"
        config["upstream_server"] = upstream
    commands = [
        f"mitmproxy --listen-host {proxy_host} --listen-port {proxy_port}",
        f"mitmweb --listen-host {proxy_host} --listen-port {proxy_port}",
        f"mitmdump --listen-host {proxy_host} --listen-port {proxy_port} -w captures.mitm",
    ]
    return {"config": config, "commands": commands}

def check_tls_mismatch(host: str, port: int = 443) -> dict:
    """Check for TLS certificate / SNI mismatch (potential MITM)."""
    result = {"host": host, "port": port, "connected": False, "cert_info": {}}
    try:
        import ssl as ssl_mod
        ctx = ssl_mod.create_default_context()
        ctx.check_hostname = False
        ctx.verify_mode = ssl_mod.CERT_NONE
        with socket.create_connection((host, port), timeout=5) as sock:
            with ctx.wrap_socket(sock, server_hostname=host) as ssock:
                result["connected"] = True
                cert = ssock.getpeercert()
                if cert:
                    subject = dict(x[0] for x in cert.get("subject", []))
                    result["cert_info"]["subject"] = subject.get("commonName", "")
                    result["cert_info"]["issuer"] = dict(x[0] for x in cert.get("issuer", [])).get("organizationName", "")
                    result["cert_info"]["san"] = cert.get("subjectAltName", [])
                    result["cert_info"]["valid_from"] = cert.get("notBefore", "")
                    result["cert_info"]["valid_to"] = cert.get("notAfter", "")
                    # Check if SNI matches
                    sni = host
                    cert_cn = subject.get("commonName", "")
                    result["sni_match"] = sni == cert_cn or any(sni == san[1] for san in cert.get("subjectAltName", []))
                result["cipher"] = ssock.cipher()
                result["version"] = ssock.version()
    except Exception as e:
        result["error"] = str(e)
    return result

def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "Usage: mitm_assist.py <action> [args]"}, indent=2))
        sys.exit(1)
    action = sys.argv[1]
    try:
        extra = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    except (json.JSONDecodeError, IndexError):
        extra = {}

    if action == "detect-arp-spoof":
        interface = extra.get("interface", "")
        r = detect_arp_spoof(interface)
        print(json.dumps({"ok": True, "action": "detect-arp-spoof", "result": r, "ts": now_iso()}, indent=2))

    elif action == "generate-pac":
        host = extra.get("proxy_host", "127.0.0.1")
        port = extra.get("proxy_port", 8080)
        domains = extra.get("domains", [])
        pac = generate_proxy_pac(host, port, domains)
        print(json.dumps({"ok": True, "action": "generate-pac", "pac": pac, "ts": now_iso()}, indent=2))

    elif action == "mitmproxy-config":
        host = extra.get("proxy_host", "0.0.0.0")
        port = extra.get("proxy_port", 8080)
        upstream = extra.get("upstream", "")
        r = generate_mitmproxy_config(host, port, upstream)
        print(json.dumps({"ok": True, "action": "mitmproxy-config", "result": r, "ts": now_iso()}, indent=2))

    elif action == "check-tls":
        host = extra.get("host", "")
        port = extra.get("port", 443)
        if not host:
            print(json.dumps({"ok": False, "error": "host required"}, indent=2))
            return
        r = check_tls_mismatch(host, port)
        print(json.dumps({"ok": True, "action": "check-tls", "result": r, "ts": now_iso()}, indent=2))

    else:
        print(json.dumps({"ok": False, "error": f"Unknown action: {action}"}, indent=2))

if __name__ == "__main__":
    main()