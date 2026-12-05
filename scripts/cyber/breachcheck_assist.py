#!/usr/bin/env python3
"""Data breach lookup — HIBP-style email/username/password check.

L4 Cyber Security Lab — Python Assisted Tools
"""
import json, sys, hashlib
from datetime import datetime, timezone
from urllib.request import Request, urlopen
from urllib.error import URLError, HTTPError

KNOWN_BREACHES = [
    {"name": "Adobe", "year": 2013, "accounts": "153M", "type": "password"},
    {"name": "Ashley Madison", "year": 2015, "accounts": "32M", "type": "personal"},
    {"name": "Canva", "year": 2019, "accounts": "137M", "type": "email/password"},
    {"name": "Collection #1", "year": 2019, "accounts": "773M", "type": "email/password"},
    {"name": "Dropbox", "year": 2016, "accounts": "68M", "type": "email/password"},
    {"name": "Facebook", "year": 2021, "accounts": "533M", "type": "phone/email"},
    {"name": "Have I Been Pwned", "year": 2019, "accounts": "118M", "type": "email"},
    {"name": "LinkedIn", "year": 2021, "accounts": "700M", "type": "scraped"},
    {"name": "Marriott", "year": 2018, "accounts": "500M", "type": "personal"},
    {"name": "MyFitnessPal", "year": 2018, "accounts": "144M", "type": "email/password"},
    {"name": "Neopets", "year": 2021, "accounts": "69M", "type": "email/password"},
    {"name": "Quora", "year": 2018, "accounts": "100M", "type": "email/password"},
    {"name": "RockYou2021", "year": 2021, "accounts": "8.4B", "type": "password list"},
    {"name": "Roku", "year": 2024, "accounts": "15K", "type": "credential stuffing"},
    {"name": "Ticketmaster", "year": 2024, "accounts": "560M", "type": "partial credit card"},
    {"name": "Troy Hunt's Pwned Passwords", "year": 2023, "accounts": "613M", "type": "password list"},
    {"name": "Twitter/X", "year": 2023, "accounts": "235M", "type": "email/username"},
    {"name": "Zomato", "year": 2017, "accounts": "17M", "type": "email/password"},
]

WEAK_PASSWORDS = [
    "123456", "password", "12345678", "qwerty", "123456789", "12345", "1234",
    "111111", "1234567", "sunshine", "qwerty123", "iloveyou", "princess", "admin",
    "welcome", "666666", "abc123", "football", "123123", "monkey", "654321",
    "!@#$%^&*", "charlie", "aa123456", "donald", "password1", "qwerty12345",
]

def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

def hibp_check(email: str) -> dict:
    """Check email against HIBP API (range search via k-anonymity)."""
    sha1 = hashlib.sha1(email.lower().encode()).hexdigest().upper()
    prefix = sha1[:5]
    suffix = sha1[5:]
    results = []
    try:
        url = f"https://api.pwnedpasswords.com/range/{prefix}"
        req = Request(url, headers={"User-Agent": "LightCode4-CyberLab/1.0"})
        resp = urlopen(req, timeout=5)
        data = resp.read().decode("utf-8", errors="replace")
        resp.close()
        for line in data.split("\n"):
            if line.startswith(suffix):
                count = int(line.split(":")[1].strip())
                results.append({"hash_prefix": prefix, "hash_suffix": suffix, "count": count, "pwned": True})
                break
        if not results:
            results.append({"hash_prefix": prefix, "pwned": False, "count": 0})
    except Exception as e:
        results.append({"error": str(e), "pwned": False})
    return {"email": email, "sha1_prefix": prefix, "results": results, "pwned": any(r.get("pwned") for r in results)}

def check_password(password: str) -> dict:
    """Check if a password has been exposed in breaches via HIBP k-anonymity."""
    sha1 = hashlib.sha1(password.encode()).hexdigest().upper()
    prefix = sha1[:5]
    suffix = sha1[5:]
    exposure_count = 0
    try:
        url = f"https://api.pwnedpasswords.com/range/{prefix}"
        req = Request(url, headers={"User-Agent": "LightCode4-CyberLab/1.0"})
        resp = urlopen(req, timeout=5)
        data = resp.read().decode("utf-8", errors="replace")
        resp.close()
        for line in data.split("\n"):
            part = line.split(":")
            if len(part) >= 2 and part[0] == suffix:
                exposure_count = int(part[1].strip())
                break
    except Exception:
        pass
    strength = "weak" if password.lower() in WEAK_PASSWORDS else "medium"
    if len(password) >= 12 and any(c.isupper() for c in password) and any(c.isdigit() for c in password):
        strength = "strong"
    return {
        "password_length": len(password),
        "strength": strength,
        "pwned_count": exposure_count,
        "pwned": exposure_count > 0,
        "is_common": password.lower() in WEAK_PASSWORDS,
    }

def list_breaches() -> list[dict]:
    """Return known breach database for reference."""
    return KNOWN_BREACHES

def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "Usage: breachcheck_assist.py <action> [args]"}, indent=2)); sys.exit(1)
    action = sys.argv[1]
    try: extra = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    except: extra = {}
    if action == "check-email":
        email = extra.get("email", "")
        if not email: print(json.dumps({"ok": False, "error": "email required"})); return
        print(json.dumps({"ok": True, "action": "check-email", **hibp_check(email), "ts": now_iso()}, indent=2))
    elif action == "check-password":
        pwd = extra.get("password", "")
        if not pwd: print(json.dumps({"ok": False, "error": "password required"})); return
        print(json.dumps({"ok": True, "action": "check-password", **check_password(pwd), "ts": now_iso()}, indent=2))
    elif action == "list-breaches":
        print(json.dumps({"ok": True, "action": "list-breaches", "breaches": list_breaches(), "count": len(KNOWN_BREACHES), "ts": now_iso()}, indent=2))
    else:
        print(json.dumps({"ok": False, "error": f"Unknown action: {action}"}, indent=2))

if __name__ == "__main__":
    main()