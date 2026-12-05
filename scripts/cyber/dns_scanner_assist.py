#!/usr/bin/env python3
"""DNS scanner — zone transfer, record enumeration, and resolver.

L4 Cyber Security Lab — Python Assisted Tools
"""
import json, sys, socket
from datetime import datetime, timezone

DNSSEC_RECORDS = ["A", "AAAA", "CNAME", "MX", "NS", "TXT", "SOA", "SRV", "CAA", "PTR"]
SRV_SERVICES = [
    "_sip._tcp", "_sip._udp", "_stun._tcp", "_stun._udp", "_xmpp._tcp",
    "_imap._tcp", "_pop3._tcp", "_ldap._tcp", "_kerberos._tcp", "_acme-challenge",
]

def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

def dns_resolve(domain: str, record_type: str = "A") -> list[str]:
    """Resolve DNS records."""
    import dns.resolver
    try:
        answers = dns.resolver.resolve(domain, record_type, lifetime=3)
        return [str(a) for a in answers]
    except Exception as e:
        return [f"ERROR: {e}"]

def resolve_all(domain: str) -> dict:
    """Resolve all common DNS record types."""
    results = {}
    for rt in DNSSEC_RECORDS:
        results[rt] = dns_resolve(domain, rt)
    return {"domain": domain, "records": results}

def zone_transfer_test(nameserver: str) -> dict:
    """Attempt DNS zone transfer (AXFR)."""
    import dns.query, dns.zone, dns.resolver
    results = {"nameserver": nameserver, "zone_transfer_possible": False, "records": []}
    try:
        # Get SOA to find authoritative NS
        soa = dns.resolver.resolve(nameserver, "SOA", lifetime=3)
        zone_name = None
        for a in soa:
            zone_name = str(a.mname).rstrip(".")
            break
        if not zone_name:
            return results
        ns = dns.resolver.resolve(zone_name, "NS", lifetime=3)
        for a in ns:
            ns_host = str(a).rstrip(".")
            try:
                ns_ip = socket.gethostbyname(ns_host)
                z = dns.zone.from_xfr(dns.query.xfr(ns_ip, zone_name, timeout=3, lifetime=3))
                if z and len(z.nodes) > 0:
                    results["zone_transfer_possible"] = True
                    results["nodes"] = len(z.nodes)
            except Exception:
                continue
    except Exception:
        pass
    return results

def enumerate_subdomains_guess(domain: str) -> list[str]:
    """Try common subdomain prefixes via DNS lookup."""
    prefixes = [
        "www", "mail", "ftp", "admin", "api", "blog", "cdn", "dev", "test",
        "stage", "staging", "prod", "web", "app", "m", "mobile", "secure",
        "vpn", "ns1", "ns2", "smtp", "imap", "pop", "webmail", "cpanel",
        "whm", "db", "mysql", "redis", "git", "docs", "help", "support",
        "status", "analytics", "tracking", "metrics", "monitor", "backup",
        "jenkins", "jira", "confluence", "wiki", "demo", "newsletter",
        "static", "assets", "uploads", "images", "media", "video", "download",
        "shop", "store", "billing", "payment", "checkout", "login", "auth",
        "sso", "oauth", "saml", "ldap", "proxy", "gateway", "nexus", "artifactory",
        "docker", "k8s", "kubernetes", "grafana", "prometheus", "elk", "kibana",
        "logs", "console", "dashboard", "panel", "adminpanel",
    ]
    found = []
    for p in prefixes:
        sub = f"{p}.{domain}"
        try:
            socket.gethostbyname(sub)
            found.append(sub)
        except socket.gaierror:
            pass
    return found

def check_dnssec(domain: str) -> dict:
    """Check DNSSEC status."""
    import dns.resolver
    result = {"domain": domain, "dnssec": False, "algorithms": [], "flags": ""}
    try:
        answers = dns.resolver.resolve(domain, "DNSKEY", lifetime=3)
        result["dnssec"] = True
        result["key_count"] = len(answers)
        for a in answers:
            result["algorithms"].append(a.algorithm)
    except Exception:
        result["dnssec"] = False
    return result

def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "Usage: dns_scanner_assist.py <action> [args]"}, indent=2)); sys.exit(1)
    action = sys.argv[1]
    try: extra = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    except: extra = {}
    if action == "resolve-all":
        domain = extra.get("domain", "")
        if not domain: print(json.dumps({"ok": False, "error": "domain required"})); return
        print(json.dumps({"ok": True, "action": "resolve-all", **resolve_all(domain), "ts": now_iso()}, indent=2))
    elif action == "enum-subdomains":
        domain = extra.get("domain", "")
        if not domain: print(json.dumps({"ok": False, "error": "domain required"})); return
        subs = enumerate_subdomains_guess(domain)
        print(json.dumps({"ok": True, "action": "enum-subdomains", "domain": domain, "subdomains": subs, "count": len(subs), "ts": now_iso()}, indent=2))
    elif action == "zone-transfer":
        ns = extra.get("nameserver", "")
        if not ns: print(json.dumps({"ok": False, "error": "nameserver required"})); return
        print(json.dumps({"ok": True, "action": "zone-transfer", **zone_transfer_test(ns), "ts": now_iso()}, indent=2))
    elif action == "dnssec":
        domain = extra.get("domain", "")
        if not domain: print(json.dumps({"ok": False, "error": "domain required"})); return
        print(json.dumps({"ok": True, "action": "dnssec", **check_dnssec(domain), "ts": now_iso()}, indent=2))
    else:
        print(json.dumps({"ok": False, "error": f"Unknown action: {action}"}, indent=2))

if __name__ == "__main__":
    main()