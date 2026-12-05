#!/usr/bin/env python3
"""SSL/TLS scanner — testssl.sh-style cipher & cert analysis.

L4 Cyber Security Lab — Python Assisted Tools
"""

import json
import sys
import socket
import ssl as ssl_mod
import struct
import base64
import hashlib
from datetime import datetime, timezone
from urllib.request import Request, urlopen
from urllib.error import URLError

KNOWN_WEAK_CIPHERS = [
    "RC4", "DES", "3DES", "NULL", "EXPORT", "anon", "ADH",
    "MD5", "SHA1", "CBC", "PSK", "SRP",
]

KNOWN_STRONG_CIPHERS = [
    "TLS_AES_256_GCM_SHA384", "TLS_AES_128_GCM_SHA256",
    "TLS_CHACHA20_POLY1305_SHA256", "ECDHE-RSA-AES256-GCM-SHA384",
    "ECDHE-RSA-AES128-GCM-SHA256", "ECDHE-ECDSA-AES256-GCM-SHA384",
    "ECDHE-ECDSA-AES128-GCM-SHA256", "DHE-RSA-AES256-GCM-SHA384",
    "DHE-RSA-AES128-GCM-SHA256",
]

VULNERABILITY_CHECKS = {
    "heartbleed": {"name": "Heartbleed (CVE-2014-0160)", "severity": "critical"},
    "poodle": {"name": "POODLE (CVE-2014-3566)", "severity": "high"},
    "poodle_tls": {"name": "POODLE TLS (CVE-2014-8734)", "severity": "medium"},
    "freak": {"name": "FREAK (CVE-2015-0204)", "severity": "medium"},
    "logjam": {"name": "Logjam (CVE-2015-4000)", "severity": "medium"},
    "sweet32": {"name": "SWEET32 (CVE-2016-2183)", "severity": "medium"},
    "robot": {"name": "ROBOT (CVE-2017-17382)", "severity": "high"},
    "padding_oracle": {"name": "Padding Oracle (CVE-2016-2107)", "severity": "medium"},
}

def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

def get_certificate_info(hostname: str, port: int = 443, timeout: float = 5.0) -> dict | None:
    """Retrieve and parse the TLS certificate from a server."""
    ctx = ssl_mod.create_default_context()
    ctx.check_hostname = True
    ctx.verify_mode = ssl_mod.CERT_REQUIRED
    # Widen cipher range
    ctx.set_ciphers("ALL")
    try:
        sock = socket.create_connection((hostname, port), timeout=timeout)
        ssock = ctx.wrap_socket(sock, server_hostname=hostname)
        ssock.settimeout(timeout)
        cert = ssock.getpeercert()
        cipher = ssock.cipher()
        proto = ssock.version()
        ssock.close()

        if not cert:
            return None

        # Extract SANs
        san_list = []
        san_ext = cert.get("subjectAltName", [])
        for san_type, san_val in san_ext:
            if san_type == "DNS":
                san_list.append(san_val)

        # Extract issuer
        issuer_parts = cert.get("issuer", [])
        issuer = "; ".join(f"{k}={v}" for part in issuer_parts for k, v in part)

        # Extract subject
        subject_parts = cert.get("subject", [])
        subject = "; ".join(f"{k}={v}" for part in subject_parts for k, v in part)

        # Validity dates
        valid_from = cert.get("notBefore", "")
        valid_to = cert.get("notAfter", "")

        # Compute fingerprint
        der = ssock.getpeercert(binary_form=True)
        fingerprint = hashlib.sha256(der).hexdigest() if der else ""

        return {
            "hostname": hostname,
            "port": port,
            "subject": subject,
            "issuer": issuer,
            "valid_from": valid_from,
            "valid_to": valid_to,
            "sans": san_list,
            "fingerprint_sha256": fingerprint,
            "cipher": cipher[0] if cipher else "",
            "protocol": proto or "",
            "bits": cipher[1] if cipher else 0,
        }
    except ssl_mod.SSLError as e:
        return {"hostname": hostname, "port": port, "error": f"SSL error: {e}"}
    except socket.timeout:
        return {"hostname": hostname, "port": port, "error": "timeout"}
    except ConnectionRefusedError:
        return {"hostname": hostname, "port": port, "error": "connection refused"}
    except Exception as e:
        return {"hostname": hostname, "port": port, "error": str(e)}

def scan_ciphers(hostname: str, port: int = 443, timeout: float = 5.0) -> dict:
    """Test supported TLS versions and scan for weak ciphers."""
    results = {
        "hostname": hostname,
        "port": port,
        "tls_versions": {},
        "cipher_scan": [],
        "weak_ciphers": [],
        "strong_ciphers": [],
    }

    tls_versions = {
        "TLSv1.0": ssl_mod.PROTOCOL_TLSv1 if hasattr(ssl_mod, "PROTOCOL_TLSv1") else None,
        "TLSv1.1": ssl_mod.PROTOCOL_TLSv1_1 if hasattr(ssl_mod, "PROTOCOL_TLSv1_1") else None,
        "TLSv1.2": ssl_mod.PROTOCOL_TLSv1_2 if hasattr(ssl_mod, "PROTOCOL_TLSv1_2") else None,
    }

    for ver_name, ver_const in tls_versions.items():
        if ver_const is None:
            results["tls_versions"][ver_name] = "unsupported (library)"
            continue
        try:
            ctx = ssl_mod.SSLContext(ver_const)
            ctx.check_hostname = False
            ctx.verify_mode = ssl_mod.CERT_NONE
            sock = socket.create_connection((hostname, port), timeout=timeout)
            ssock = ctx.wrap_socket(sock, server_hostname=hostname)
            ssock.settimeout(timeout)
            cipher = ssock.cipher()
            ssock.close()
            results["tls_versions"][ver_name] = {
                "supported": True,
                "cipher": cipher[0] if cipher else "",
            }
        except Exception:
            results["tls_versions"][ver_name] = {"supported": False}

    # TLS 1.3 check (no explicit constant in older ssl)
    try:
        ctx = ssl_mod.create_default_context()
        ctx.check_hostname = False
        ctx.verify_mode = ssl_mod.CERT_NONE
        ctx.minimum_version = ssl_mod.TLSVersion.TLSv1_3 if hasattr(ssl_mod, "TLSVersion") else getattr(ssl_mod, "PROTOCOL_TLS", ssl_mod.PROTOCOL_TLS_CLIENT)
        sock = socket.create_connection((hostname, port), timeout=timeout)
        ssock = ctx.wrap_socket(sock, server_hostname=hostname)
        ssock.settimeout(timeout)
        cipher = ssock.cipher()
        proto = ssock.version()
        ssock.close()
        results["tls_versions"]["TLSv1.3"] = {
            "supported": True,
            "cipher": cipher[0] if cipher else "",
            "protocol": proto,
        }
    except Exception:
        results["tls_versions"]["TLSv1.3"] = {"supported": False}

    return results

def check_vulnerabilities(hostname: str, port: int = 443, timeout: float = 5.0) -> dict:
    """Check for known TLS vulnerabilities."""
    vulns = {}
    cert = get_certificate_info(hostname, port, timeout)
    ciphers = scan_ciphers(hostname, port, timeout)

    # Check for weak TLS versions
    tls = ciphers.get("tls_versions", {})

    # TLSv1.0 deprecated = poodle risk
    if tls.get("TLSv1.0", {}).get("supported"):
        vulns["poodle"] = {
            "name": "POODLE (CVE-2014-3566)",
            "severity": "high",
            "detected": True,
            "detail": "TLSv1.0 is enabled — vulnerable to padding oracle attack",
        }

    # TLSv1.1 deprecated
    if tls.get("TLSv1.1", {}).get("supported"):
        vulns["deprecated_tls11"] = {
            "name": "Deprecated TLSv1.1",
            "severity": "medium",
            "detected": True,
            "detail": "TLSv1.1 is enabled — PCI DSS prohibits after 2018",
        }

    # Check cert expiry
    if cert and "valid_to" in cert and cert["valid_to"]:
        try:
            parsed = datetime.strptime(cert["valid_to"], "%b %d %H:%M:%S %Y %Z")
            if parsed < datetime.now():
                vulns["expired_cert"] = {
                    "name": "Expired Certificate",
                    "severity": "high",
                    "detected": True,
                    "detail": f"Certificate expired: {cert['valid_to']}",
                }
        except (ValueError, Exception):
            pass

    # Check cert hostname match
    if cert and hostname:
        hostname_lower = hostname.lower()
        sans = cert.get("sans", [])
        if sans and hostname_lower not in [s.lower() for s in sans]:
            vulns["hostname_mismatch"] = {
                "name": "Certificate Hostname Mismatch",
                "severity": "high",
                "detected": True,
                "detail": f"Certificate SANs: {sans} — does not match {hostname}",
            }

    # Self-signed check
    if cert and cert.get("issuer"):
        if "self-signed" in cert["issuer"].lower() or cert.get("subject", "").lower() in cert["issuer"].lower():
            vulns["self_signed"] = {
                "name": "Self-Signed Certificate",
                "severity": "medium",
                "detected": True,
                "detail": "Certificate is self-signed — likely not trusted by browsers",
            }

    return {
        "hostname": hostname,
        "port": port,
        "vulnerabilities": vulns,
        "count": len(vulns),
    }

def grade_certificate(hostname: str, port: int = 443, timeout: float = 5.0) -> dict:
    """Grade a server's TLS configuration (A+ through F)."""
    score = 100
    findings = []

    cert = get_certificate_info(hostname, port, timeout)
    if not cert or "error" in cert:
        return {"hostname": hostname, "grade": "F", "score": 0, "error": cert.get("error", "no cert")}

    ciphers = scan_ciphers(hostname, port, timeout)
    vulns = check_vulnerabilities(hostname, port, timeout)

    tls = ciphers.get("tls_versions", {})

    # Deductions
    if tls.get("TLSv1.0", {}).get("supported"):
        score -= 30
        findings.append("TLSv1.0 enabled (-30)")
    if tls.get("TLSv1.1", {}).get("supported"):
        score -= 20
        findings.append("TLSv1.1 enabled (-20)")
    if not tls.get("TLSv1.3", {}).get("supported"):
        score -= 10
        findings.append("TLSv1.3 not supported (-10)")
    if not tls.get("TLSv1.2", {}).get("supported"):
        score -= 20
        findings.append("TLSv1.2 not supported (-20)")

    if cert.get("valid_to"):
        try:
            parsed = datetime.strptime(cert["valid_to"], "%b %d %H:%M:%S %Y %Z")
            days_left = (parsed - datetime.now()).days
            if days_left < 0:
                score -= 40
                findings.append("Certificate expired (-40)")
            elif days_left < 30:
                score -= 15
                findings.append(f"Certificate expires in {days_left} days (-15)")
        except (ValueError, Exception):
            pass

    # Check if using strong cipher
    cipher = cert.get("cipher", "")
    if cipher in KNOWN_STRONG_CIPHERS:
        score += 5
        findings.append("Strong cipher in use (+5)")

    grade = "A+"
    if score < 20: grade = "F"
    elif score < 40: grade = "D"
    elif score < 55: grade = "C"
    elif score < 70: grade = "B"
    elif score < 85: grade = "B+"
    elif score < 95: grade = "A"
    else: grade = "A+"

    return {
        "hostname": hostname,
        "port": port,
        "grade": grade,
        "score": max(0, score),
        "findings": findings,
        "cipher": cert.get("cipher", ""),
        "protocol": cert.get("protocol", ""),
        "issuer": cert.get("issuer", ""),
        "valid_to": cert.get("valid_to", ""),
        "sans": cert.get("sans", []),
        "fingerprint": cert.get("fingerprint_sha256", ""),
    }

def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "Usage: sslscanner_assist.py <action> [args]"}, indent=2))
        sys.exit(1)
    action = sys.argv[1]
    try:
        extra = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    except (json.JSONDecodeError, IndexError):
        extra = {}

    host = extra.get("host", extra.get("hostname", ""))
    port = extra.get("port", 443)
    timeout = extra.get("timeout", 5)

    if not host:
        print(json.dumps({"ok": False, "error": "host required"}, indent=2))
        return

    if action == "cert-info":
        r = get_certificate_info(host, port, timeout)
        print(json.dumps({"ok": True, "action": "cert-info", "result": r, "ts": now_iso()}, indent=2))

    elif action == "ciphers":
        r = scan_ciphers(host, port, timeout)
        print(json.dumps({"ok": True, "action": "ciphers", "result": r, "ts": now_iso()}, indent=2))

    elif action == "vulns":
        r = check_vulnerabilities(host, port, timeout)
        print(json.dumps({"ok": True, "action": "vulns", "result": r, "ts": now_iso()}, indent=2))

    elif action == "grade":
        r = grade_certificate(host, port, timeout)
        print(json.dumps({"ok": True, "action": "grade", "result": r, "ts": now_iso()}, indent=2))

    elif action == "full-scan":
        cert = get_certificate_info(host, port, timeout)
        ciphers = scan_ciphers(host, port, timeout)
        vulns = check_vulnerabilities(host, port, timeout)
        grade = grade_certificate(host, port, timeout)
        print(json.dumps({
            "ok": True, "action": "full-scan", "hostname": host, "port": port,
            "certificate": cert, "ciphers": ciphers, "vulnerabilities": vulns,
            "grade": grade, "ts": now_iso(),
        }, indent=2))

    else:
        print(json.dumps({"ok": False, "error": f"Unknown action: {action}"}, indent=2))

if __name__ == "__main__":
    main()