#!/usr/bin/env python3
"""
Recon Assistant — Heavy lifting for subdomain enumeration, port scan fusion,
technology fingerprinting, and data enrichment.

Called by the TypeScript bridge via `python3 scripts/cyber/recon_assist.py`.
Accepts JSON on stdin, returns JSON on stdout.
"""
import json
import sys
import socket
import ssl
import urllib.request
import urllib.error
from typing import Any


def crtsh_lookup(domain: str) -> list[dict]:
    """Query crt.sh for certificate-transparency subdomains."""
    url = f"https://crt.sh/?q=%25.{domain}&output=json"
    results: list[dict] = []
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "LightCode4-Recon/1.0"})
        with urllib.request.urlopen(req, timeout=20) as resp:
            data = json.loads(resp.read().decode())
            seen = set()
            for entry in data:
                for name in entry.get("name_value", "").split("\n"):
                    trimmed = name.strip().lower()
                    if trimmed.endswith(f".{domain}") and trimmed not in seen and "." in trimmed:
                        seen.add(trimmed)
                        results.append({"subdomain": trimmed, "source": "crtsh"})
    except Exception as e:
        sys.stderr.write(f"crt.sh error: {e}\n")
    return results


def resolve_subdomain(sub: str, timeout: float = 3.0) -> dict | None:
    """Resolve a subdomain to its IPv4 address."""
    try:
        ips = socket.getaddrinfo(sub, None, socket.AF_INET)
        if ips:
            return {"subdomain": sub, "source": "dns", "ip": ips[0][4][0]}
    except (socket.gaierror, OSError):
        pass
    return None


def brute_subdomains(domain: str, prefixes: list[str] | None = None) -> list[dict]:
    """DNS brute-force common subdomain prefixes."""
    if prefixes is None:
        prefixes = [
            "www", "mail", "admin", "api", "dev", "test", "staging", "blog",
            "cdn", "static", "assets", "img", "images", "media", "video",
            "docs", "help", "support", "status", "app", "portal", "webmail",
            "vpn", "remote", "git", "jenkins", "jira", "confluence", "wiki",
            "monitor", "grafana", "prometheus", "kibana", "ns1", "ns2",
            "mx", "smtp", "pop", "imap", "calendar", "drive", "cloud",
            "login", "auth", "sso", "idp", "console", "dashboard", "analytics",
            "research", "labs", "stage", "prod", "dev-api", "staging-api",
            "ws", "wss", "mqtt", "ntp", "radius", "ldap", "sip", "h323",
            "dns1", "dns2", "owa", "autodiscover", "lyncdiscover",
        ]
    results: list[dict] = []
    for prefix in prefixes:
        sub = f"{prefix}.{domain}"
        r = resolve_subdomain(sub)
        if r:
            results.append(r)
    return results


def tcp_banner_grab(host: str, port: int, timeout: float = 5.0) -> str | None:
    """Grab a TCP service banner."""
    try:
        s = socket.create_connection((host, port), timeout=timeout)
        s.settimeout(timeout)
        if port == 443:
            ctx = ssl.create_default_context()
            ctx.check_hostname = False
            ctx.verify_mode = ssl.CERT_NONE
            s = ctx.wrap_socket(s, server_hostname=host)
        s.sendall(b"\r\n")
        banner = s.recv(1024).decode("utf-8", errors="replace").strip()
        s.close()
        return banner[:200] if banner else None
    except Exception:
        return None


def scan_tcp_ports(
    host: str,
    ports: list[int],
    concurrency: int = 50,
    timeout: float = 3.0,
) -> list[dict]:
    """TCP port scan with banner grabbing."""
    import concurrent.futures

    results: list[dict] = []

    def check_port(port: int) -> dict | None:
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.settimeout(timeout)
        try:
            s.connect((host, port))
            s.close()
            banner = tcp_banner_grab(host, port, timeout)
            return {
                "port": port,
                "protocol": "tcp",
                "state": "open",
                "service": guess_service(port),
                "banner": banner,
            }
        except (socket.timeout, ConnectionRefusedError, OSError):
            return None
        finally:
            s.close()

    with concurrent.futures.ThreadPoolExecutor(max_workers=concurrency) as pool:
        for r in pool.map(check_port, ports):
            if r:
                results.append(r)

    return sorted(results, key=lambda x: x["port"])


def guess_service(port: int) -> str:
    mapping = {
        21: "FTP", 22: "SSH", 23: "Telnet", 25: "SMTP", 53: "DNS",
        80: "HTTP", 110: "POP3", 111: "RPC", 135: "MSRPC", 139: "NetBIOS",
        143: "IMAP", 443: "HTTPS", 445: "SMB", 465: "SMTPS", 587: "SMTP",
        993: "IMAPS", 995: "POP3S", 1433: "MSSQL", 1521: "Oracle",
        2049: "NFS", 3306: "MySQL", 3389: "RDP", 5432: "PostgreSQL",
        5900: "VNC", 5901: "VNC-1", 6379: "Redis", 6443: "HTTPS-Alt",
        8080: "HTTP-Proxy", 8443: "HTTPS-Alt", 9000: "HTTP-Alt",
        9090: "HTTP-Alt", 27017: "MongoDB",
    }
    return mapping.get(port, "unknown")


def fingerprint_tech(headers: dict, body: str) -> list[dict]:
    """Detect web technologies from HTTP headers and body."""
    import re
    patterns: list[tuple[str, float, str]] = [
        ("nginx", 0.9, r"nginx"),
        ("Apache", 0.9, r"Apache"),
        ("Cloudflare", 0.8, r"cloudflare"),
        ("WordPress", 0.9, r"wp-content|wp-includes|wordpress"),
        ("React", 0.7, r"_react|react\.js|react-dom"),
        ("Next.js", 0.9, r"__NEXT_DATA__|_next/static"),
        ("Vue.js", 0.9, r"vue\.js|vue\.min\.js|__VUE"),
        ("Angular", 0.8, r"angular\.js|ng-app|ng-version"),
        ("Django", 0.8, r"django|csrfmiddlewaretoken"),
        ("Rails", 0.8, r"rails|csrf-param|csrf-token"),
        ("Express", 0.6, r"express"),
        ("PHP", 0.9, r"X-Powered-By:\s*PHP"),
        ("Node.js", 0.8, r"server:\s*node\.js"),
        ("IIS", 0.9, r"Microsoft-IIS"),
        ("Joomla", 0.7, r"joomla"),
        ("GitHub Pages", 0.7, r"GitHub\.com"),
        ("Netlify", 0.8, r"Netlify"),
        ("Vercel", 0.8, r"Vercel"),
        ("Fastly", 0.7, r"Fastly"),
        ("Akamai", 0.7, r"akamai"),
    ]
    combined = f"{json.dumps(headers)}\n{body}"
    results: list[dict] = []
    for name, confidence, regex in patterns:
        if re.search(regex, combined, re.IGNORECASE):
            match = re.search(regex, combined, re.IGNORECASE)
            results.append({
                "name": name,
                "confidence": confidence,
                "evidence": match.group(0)[:120] if match else regex[:120],
            })
    return results


def http_probe(host: str, port: int, use_tls: bool, timeout: float = 8.0) -> dict | None:
    """Probe an HTTP(S) service and extract headers, title, tech."""
    protocol = "https" if use_tls else "http"
    url = f"{protocol}://{host}:{port}/"
    try:
        req = urllib.request.Request(
            url,
            headers={"User-Agent": "LightCode4-Recon/1.0"},
            method="GET",
        )
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read().decode("utf-8", errors="replace")
            headers = dict(resp.headers.items())
            title = None
            import re
            m = re.search(r"<title[^>]*>([^<]+)</title>", body, re.IGNORECASE)
            if m:
                title = m.group(1).strip()

            tech = fingerprint_tech(headers, body[:2000])

            return {
                "url": url,
                "status": resp.status,
                "headers": dict(resp.headers),
                "body_snippet": body[:500],
                "title": title,
                "server": headers.get("Server") or headers.get("server"),
                "content_type": headers.get("Content-Type") or headers.get("content-type"),
                "tech": tech,
            }
    except Exception as e:
        sys.stderr.write(f"HTTP probe failed {url}: {e}\n")
        return None


def main():
    input_data = json.load(sys.stdin)
    action = input_data.get("action", "full_recon")
    domain = input_data.get("domain", "")
    host = input_data.get("host", "")
    ports = input_data.get("ports", list(range(1, 1024)))

    result = {"ok": False, "error": None, "duration_ms": 0, "data": None}

    if action == "crtsh":
        result["data"] = crtsh_lookup(domain)
        result["ok"] = True
    elif action == "brute_subdomains":
        result["data"] = brute_subdomains(domain)
        result["ok"] = True
    elif action == "port_scan":
        result["data"] = scan_tcp_ports(host, ports)
        result["ok"] = True
    elif action == "banner_grab":
        result["data"] = tcp_banner_grab(host, ports[0] if ports else 80)
        result["ok"] = True
    elif action == "http_probe":
        result["data"] = http_probe(host, ports[0] if ports else 443, ports[0] in [443, 8443])
        result["ok"] = True
    elif action == "fingerprint":
        headers = input_data.get("headers", {})
        body = input_data.get("body", "")
        result["data"] = fingerprint_tech(headers, body)
        result["ok"] = True
    elif action == "full_recon":
        # Run full recon pipeline: crt.sh + brute + port scan + HTTP probe
        import time
        start = time.time()
        subdomains = crtsh_lookup(domain) + brute_subdomains(domain)
        result["data"] = {
            "subdomains": subdomains,
            "ports": [],
            "tech": [],
            "http_probes": [],
        }

        # Deduplicate IPs for port scanning
        ips = set()
        for s in subdomains:
            if s.get("ip"):
                ips.add(s["ip"])
        try:
            root_ip = socket.gethostbyname(domain)
            ips.add(root_ip)
        except socket.gaierror:
            pass

        # Port scan first IP
        if ips:
            target_host = next(iter(ips))
            result["data"]["ports"] = scan_tcp_ports(target_host, ports[:50])  # limit to 50 ports

            # HTTP probe any web ports
            web_ports = [p for p in result["data"]["ports"] if p["port"] in [80, 443, 8080, 8443]]
            for p in web_ports[:3]:
                use_tls = p["port"] in [443, 8443]
                probe = http_probe(target_host, p["port"], use_tls)
                if probe:
                    result["data"]["http_probes"].append(probe)
                    if probe.get("tech"):
                        result["data"]["tech"].extend(probe["tech"])

        result["duration_ms"] = int((time.time() - start) * 1000)
        result["ok"] = True
    else:
        result["error"] = f"Unknown action: {action}"

    json.dump(result, sys.stdout, indent=2)


if __name__ == "__main__":
    main()