#!/usr/bin/env python3
"""OSINT — email/username/social reconnaissance.

L4 Cyber Security Lab — Python Assisted Tools
"""
import json, sys, re
from datetime import datetime, timezone
from urllib.request import Request, urlopen
from urllib.error import URLError, HTTPError

SOCIAL_PLATFORMS = [
    {"name": "GitHub", "url_template": "https://github.com/{username}", "check_selector": "Prolific"},
    {"name": "Twitter/X", "url_template": "https://twitter.com/{username}"},
    {"name": "LinkedIn", "url_template": "https://linkedin.com/in/{username}"},
    {"name": "Reddit", "url_template": "https://reddit.com/user/{username}"},
    {"name": "HackerNews", "url_template": "https://news.ycombinator.com/user?id={username}"},
    {"name": "Medium", "url_template": "https://medium.com/@{username}"},
    {"name": "Dev.to", "url_template": "https://dev.to/{username}"},
    {"name": "Keybase", "url_template": "https://keybase.io/{username}"},
    {"name": "Instagram", "url_template": "https://instagram.com/{username}"},
    {"name": "Telegram", "url_template": "https://t.me/{username}"},
    {"name": "YouTube", "url_template": "https://youtube.com/@{username}"},
    {"name": "Pinterest", "url_template": "https://pinterest.com/{username}"},
    {"name": "Twitch", "url_template": "https://twitch.tv/{username}"},
    {"name": "TikTok", "url_template": "https://tiktok.com/@{username}"},
    {"name": "GitLab", "url_template": "https://gitlab.com/{username}"},
]

COMMON_EMAIL_PATTERNS = [
    "{first}.{last}@{domain}", "{first}@{domain}", "{last}@{domain}",
    "{first}{last}@{domain}", "{f}{last}@{domain}", "{first}.{l}@{domain}",
    "{first}-{last}@{domain}", "{first}_{last}@{domain}",
]

def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

def extract_name_from_email(email: str) -> dict:
    """Extract possible first/last name from email local part."""
    local = email.split("@")[0] if "@" in email else email
    patterns = {
        r"^([a-z]+)\.([a-z]+)$": ("first", "last"),
        r"^([a-z]+)[-_]([a-z]+)$": ("first", "last"),
        r"^([a-z]+)([a-z]{2,})$": ("first", "last"),
    }
    for pat, groups in patterns.items():
        m = re.match(pat, local.lower())
        if m:
            return {"first": m.group(1), "last": m.group(2), "local": local}
    return {"first": local, "last": "", "local": local}

def enumerate_emails(domain: str, first: str = "", last: str = "") -> list[str]:
    """Generate possible email addresses for a domain."""
    emails = []
    if not first or not last:
        return [f"admin@{domain}", f"info@{domain}", f"contact@{domain}", f"support@{domain}", f"help@{domain}"]
    for pat in COMMON_EMAIL_PATTERNS:
        email = pat.format(f=first[0].lower(), l=last[0].lower(), first=first.lower(), last=last.lower(), domain=domain)
        emails.append(email)
    return list(set(emails))

def probe_username(username: str, timeout: float = 5.0) -> list[dict]:
    """Probe social platforms for a username."""
    results = []
    for platform in SOCIAL_PLATFORMS:
        url = platform["url_template"].format(username=username)
        try:
            req = Request(url, method="GET", headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"})
            resp = urlopen(req, timeout=timeout)
            found = resp.status == 200
            results.append({"platform": platform["name"], "url": url, "found": found, "status": resp.status})
            resp.close()
        except HTTPError as e:
            results.append({"platform": platform["name"], "url": url, "found": False, "status": e.code})
        except Exception as e:
            results.append({"platform": platform["name"], "url": url, "found": False, "error": str(e)})
    return results

def email_recon(email: str) -> dict:
    """Full email reconnaissance."""
    if "@" not in email:
        return {"ok": False, "error": "Invalid email"}
    domain = email.split("@")[1]
    name_info = extract_name_from_email(email)
    # Check MX records
    mx_servers = []
    try:
        import dns.resolver
        answers = dns.resolver.resolve(domain, "MX", lifetime=3)
        mx_servers = [str(a.exchange).rstrip(".") for a in answers]
    except Exception:
        pass
    return {
        "email": email,
        "domain": domain,
        "name_info": name_info,
        "mx_servers": mx_servers,
        "possible_emails": enumerate_emails(domain, name_info.get("first", ""), name_info.get("last", "")),
        "gravatar_url": f"https://www.gravatar.com/avatar/PLACEHOLDER?d=mp",
    }

def domain_recon(domain: str) -> dict:
    """Full domain reconnaissance."""
    import dns.resolver as dns_r
    records = {}
    for rt in ["A", "AAAA", "MX", "NS", "TXT", "SOA", "CNAME"]:
        try:
            answers = dns_r.resolve(domain, rt, lifetime=3)
            records[rt] = [str(a) for a in answers]
        except Exception:
            records[rt] = []
    return {
        "domain": domain,
        "dns_records": records,
        "admin_email": f"admin@{domain}",
        "whois_like": f"whois {domain}",
    }

def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "Usage: osint_assist.py <action> [args]"}, indent=2)); sys.exit(1)
    action = sys.argv[1]
    try: extra = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    except: extra = {}
    if action == "email-recon":
        email = extra.get("email", "")
        if not email: print(json.dumps({"ok": False, "error": "email required"})); return
        print(json.dumps({"ok": True, "action": "email-recon", **email_recon(email), "ts": now_iso()}, indent=2))
    elif action == "username-recon":
        username = extra.get("username", "")
        if not username: print(json.dumps({"ok": False, "error": "username required"})); return
        profiles = probe_username(username)
        found = [p for p in profiles if p.get("found")]
        print(json.dumps({"ok": True, "action": "username-recon", "username": username, "profiles": profiles, "found_count": len(found), "ts": now_iso()}, indent=2))
    elif action == "domain-recon":
        domain = extra.get("domain", "")
        if not domain: print(json.dumps({"ok": False, "error": "domain required"})); return
        print(json.dumps({"ok": True, "action": "domain-recon", **domain_recon(domain), "ts": now_iso()}, indent=2))
    else:
        print(json.dumps({"ok": False, "error": f"Unknown action: {action}"}, indent=2))

if __name__ == "__main__":
    main()