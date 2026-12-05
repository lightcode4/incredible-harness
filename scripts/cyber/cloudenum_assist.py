#!/usr/bin/env python3
"""Cloud enumeration — AWS/Azure/GCP bucket & metadata checks.

L4 Cyber Security Lab — Python Assisted Tools
"""
import json, sys
from datetime import datetime, timezone
from urllib.request import Request, urlopen
from urllib.error import URLError, HTTPError

def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

def check_aws_bucket(bucket_name: str) -> dict:
    """Check if an AWS S3 bucket exists and is publicly accessible."""
    urls = [
        f"https://{bucket_name}.s3.amazonaws.com/",
        f"https://{bucket_name}.s3.us-east-1.amazonaws.com/",
        f"https://s3.amazonaws.com/{bucket_name}/",
    ]
    results = []
    for url in urls:
        try:
            req = Request(url, method="GET", headers={"User-Agent": "LightCode4-CyberLab/1.0"})
            resp = urlopen(req, timeout=5)
            body = resp.read().decode("utf-8", errors="replace")[:500]
            is_public = True
            can_list = "<Contents>" in body or "<Key>" in body
            results.append({"url": url, "exists": True, "public": is_public, "listable": can_list, "status": resp.status, "body_preview": body[:200]})
            resp.close()
        except HTTPError as e:
            results.append({"url": url, "exists": e.code != 404, "public": False, "listable": False, "status": e.code})
        except Exception as e:
            results.append({"url": url, "exists": False, "error": str(e)})
    return {"bucket": bucket_name, "provider": "AWS S3", "results": results, "accessible": any(r.get("public") for r in results)}

def check_azure_blob(container: str) -> dict:
    """Check if an Azure Blob container is publicly accessible."""
    urls = [
        f"https://{container}.blob.core.windows.net/",
        f"https://{container}.blob.core.windows.net/?restype=container&comp=list",
    ]
    results = []
    for url in urls:
        try:
            req = Request(url, method="GET", headers={"User-Agent": "LightCode4-CyberLab/1.0"})
            resp = urlopen(req, timeout=5)
            body = resp.read().decode("utf-8", errors="replace")[:500]
            can_list = "Blob" in body or "Container" in body
            results.append({"url": url, "exists": True, "public": True, "listable": can_list, "status": resp.status, "body_preview": body[:200]})
            resp.close()
        except HTTPError as e:
            results.append({"url": url, "exists": e.code != 404, "public": False, "listable": False, "status": e.code})
        except Exception as e:
            results.append({"url": url, "exists": False, "error": str(e)})
    return {"container": container, "provider": "Azure Blob", "results": results, "accessible": any(r.get("public") for r in results)}

def check_gcp_bucket(bucket_name: str) -> dict:
    """Check if a GCP Cloud Storage bucket is publicly accessible."""
    urls = [
        f"https://storage.googleapis.com/{bucket_name}/",
        f"https://{bucket_name}.storage.googleapis.com/",
    ]
    results = []
    for url in urls:
        try:
            req = Request(url, method="GET", headers={"User-Agent": "LightCode4-CyberLab/1.0"})
            resp = urlopen(req, timeout=5)
            body = resp.read().decode("utf-8", errors="replace")[:500]
            can_list = "<Contents>" in body or "<Bucket>" in body
            results.append({"url": url, "exists": True, "public": True, "listable": can_list, "status": resp.status, "body_preview": body[:200]})
            resp.close()
        except HTTPError as e:
            results.append({"url": url, "exists": e.code != 404, "public": False, "listable": False, "status": e.code})
        except Exception as e:
            results.append({"url": url, "exists": False, "error": str(e)})
    return {"bucket": bucket_name, "provider": "GCP Cloud Storage", "results": results, "accessible": any(r.get("public") for r in results)}

def enumerate_cloud_for_domain(domain: str) -> dict:
    """Enumerate common cloud services by domain."""
    name = domain.split(".")[0]
    findings = []
    # AWS permutations
    for perm in [name, f"{name}-backup", f"{name}-data", f"{name}-assets", f"{name}-uploads", f"{name}-config"]:
        r = check_aws_bucket(perm)
        if any(res.get("exists") for res in r["results"]):
            findings.append({"type": "aws", "name": perm, **r})
    # Azure permutations
    for perm in [name, f"{name}backup", f"{name}data", f"{name}assets"]:
        r = check_azure_blob(perm)
        if any(res.get("exists") for res in r["results"]):
            findings.append({"type": "azure", "name": perm, **r})
    # GCP permutations
    for perm in [name, f"{name}-backup", f"{name}-data", f"{name}-assets"]:
        r = check_gcp_bucket(perm)
        if any(res.get("exists") for res in r["results"]):
            findings.append({"type": "gcp", "name": perm, **r})
    return {"domain": domain, "findings": findings, "count": len(findings), "accessible_count": sum(1 for f in findings if f.get("accessible"))}

def metadata_endpoints() -> list[dict]:
    """List of known cloud metadata endpoints for SSRF exploitation."""
    return [
        {"provider": "AWS", "url": "http://169.254.169.254/latest/meta-data/", "description": "AWS Instance Metadata"},
        {"provider": "AWS", "url": "http://169.254.169.254/latest/user-data/", "description": "AWS User Data"},
        {"provider": "AWS", "url": "http://169.254.169.254/latest/meta-data/iam/security-credentials/", "description": "AWS IAM Roles"},
        {"provider": "GCP", "url": "http://metadata.google.internal/computeMetadata/v1/", "description": "GCP Metadata", "header": "Metadata-Flavor: Google"},
        {"provider": "Azure", "url": "http://169.254.169.254/metadata/instance?api-version=2021-02-01", "description": "Azure Instance Metadata"},
        {"provider": "Azure", "url": "http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https://management.azure.com/", "description": "Azure Managed Identity Token"},
        {"provider": "DigitalOcean", "url": "http://169.254.169.254/metadata/v1.json", "description": "DO Metadata"},
        {"provider": "Alibaba", "url": "http://100.100.100.200/latest/meta-data/", "description": "Alibaba Cloud Metadata"},
        {"provider": "Oracle Cloud", "url": "http://169.254.169.254/opc/v1/", "description": "OCI Metadata"},
    ]

def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "Usage: cloudenum_assist.py <action> [args]"}, indent=2)); sys.exit(1)
    action = sys.argv[1]
    try: extra = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    except: extra = {}
    if action == "check-bucket":
        name = extra.get("bucket_name", extra.get("name", ""))
        provider = extra.get("provider", "aws").lower()
        if not name: print(json.dumps({"ok": False, "error": "bucket_name required"})); return
        if provider == "aws": r = check_aws_bucket(name)
        elif provider == "azure": r = check_azure_blob(name)
        elif provider == "gcp": r = check_gcp_bucket(name)
        else: r = {"error": f"Unknown provider: {provider}"}
        print(json.dumps({"ok": True, "action": "check-bucket", **r, "ts": now_iso()}, indent=2))
    elif action == "enumerate":
        domain = extra.get("domain", "")
        if not domain: print(json.dumps({"ok": False, "error": "domain required"})); return
        r = enumerate_cloud_for_domain(domain)
        print(json.dumps({"ok": True, "action": "enumerate", **r, "ts": now_iso()}, indent=2))
    elif action == "list-services":
        print(json.dumps({"ok": True, "action": "list-services", "services": metadata_endpoints(), "ts": now_iso()}, indent=2))
    else:
        print(json.dumps({"ok": False, "error": f"Unknown action: {action}"}, indent=2))

if __name__ == "__main__":
    main()