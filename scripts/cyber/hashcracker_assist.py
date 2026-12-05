#!/usr/bin/env python3
"""
Hash Cracker — Hash type identification, dictionary attack, brute-force
dispatch, and hash analysis. Supports common hash formats through both
built-in detection and external tools (hashcat, john).

Called by the TypeScript bridge via `python3 scripts/cyber/hashcracker_assist.py`.
Accepts JSON on stdin, returns JSON on stdout.

External tools (optional):
  hashcat   — GPU-accelerated cracking
  john      — John the Ripper CPU cracking
"""
import json
import sys
import os
import re
import hashlib
import subprocess
import itertools
import string
from datetime import datetime
from typing import Any
from urllib.parse import quote

# ── Constants ──────────────────────────────────────────────────────

# Hash patterns: (name, regex, bit_length, example)
HASH_PATTERNS: list[tuple[str, re.Pattern, int, str]] = [
    ("MD5", re.compile(r"^[a-f0-9]{32}$", re.I), 128, "5f4dcc3b5aa765d61d8327deb882cf99"),
    ("MD4", re.compile(r"^[a-f0-9]{32}$", re.I), 128, "b89a2b9b0c3f1d4e5f6a7b8c9d0e1f2a"),
    ("SHA-1", re.compile(r"^[a-f0-9]{40}$", re.I), 160, "da39a3ee5e6b4b0d3255bfef95601890afd80709"),
    ("SHA-224", re.compile(r"^[a-f0-9]{56}$", re.I), 224, "d14a028c2a3a2bc947c58f21e4a5b6c7d8e9f0a1b2c3d4e5f6"),
    ("SHA-256", re.compile(r"^[a-f0-9]{64}$", re.I), 256, "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca4959917853b35ae"),
    ("SHA-384", re.compile(r"^[a-f0-9]{96}$", re.I), 384, "38b060a751ac963d8e8b8f8f4e8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f"),
    ("SHA-512", re.compile(r"^[a-f0-9]{128}$", re.I), 512, "cf83e1357eefb8bdf1542850d66d6777e50e3a1b8f4e5d6c7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0"),
    ("bcrypt", re.compile(r"^\$2[abxy]\$\d{2}\$[a-zA-Z0-9./]{53}$"), 184, "$2b$12$abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"),
    ("bcrypt (short)", re.compile(r"^\$2[abxy]\$\d{2}\$[a-zA-Z0-9./]{52}$"), 184, "$2b$12$abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"),
    ("SHA-512 crypt", re.compile(r"^\$6\$.{0,16}\$[a-zA-Z0-9./]{86}$"), 512, "$6$salt$hash"),
    ("SHA-256 crypt", re.compile(r"^\$5\$.{0,16}\$[a-zA-Z0-9./]{43}$"), 256, "$5$salt$hash"),
    ("MD5 crypt", re.compile(r"^\$1\$.{0,8}\$[a-zA-Z0-9./]{22}$"), 128, "$1$salt$hash"),
    ("NTLM", re.compile(r"^[a-f0-9]{32}$", re.I), 128, "b89a2b9b0c3f1d4e5f6a7b8c9d0e1f2a"),
    ("LM", re.compile(r"^[a-f0-9]{32}$", re.I), 128, "aad3b435b51404eeaad3b435b51404ee"),
    ("SHA-512/256", re.compile(r"^[a-f0-9]{64}$", re.I), 256, ""),
    ("RIPEMD-160", re.compile(r"^[a-f0-9]{40}$", re.I), 160, ""),
    ("Whirlpool", re.compile(r"^[a-f0-9]{128}$", re.I), 512, ""),
    ("DES crypt", re.compile(r"^[a-zA-Z0-9./]{13}$"), 56, "xxxxxxx_hash"),
    ("MD5(HMAC)", re.compile(r"^[a-f0-9]{32}:[a-f0-9]+$", re.I), 128, ""),
    ("SHA1(HMAC)", re.compile(r"^[a-f0-9]{40}:[a-f0-9]+$", re.I), 160, ""),
    ("SHA256(HMAC)", re.compile(r"^[a-f0-9]{64}:[a-f0-9]+$", re.I), 256, ""),
    ("Argon2", re.compile(r"^\$argon2[di]?\$.*\$.*\$.*$"), 256, "$argon2id$v=19$m=65536,t=3,p=4$salt$hash"),
    ("scrypt", re.compile(r"^\$scrypt\$.{0,16}\$.{0,86}$"), 256, "$scrypt$salt$hash"),
    ("PBKDF2-HMAC-SHA256", re.compile(r"^\$pbkdf2-sha256\$.*\$.*$"), 256, "$pbkdf2-sha256$iterations$salt$hash"),
]

# Hashcat mode mapping (hash_type -> mode)
HASHCAT_MODES: dict[str, list[int]] = {
    "MD5": [0],
    "SHA-1": [100],
    "SHA-256": [1400],
    "SHA-384": [10800],
    "SHA-512": [1800],
    "NTLM": [1000],
    "LM": [3000],
    "bcrypt": [3200],
    "MD5 crypt": [500],
    "SHA-256 crypt": [5800],
    "SHA-512 crypt": [1800],
    "SHA-512/256": [1450],
    "Argon2": [29600],
    "scrypt": [8900],
}

TOOL_PATHS = {
    "hashcat": ["/usr/bin/hashcat", "/usr/local/bin/hashcat", "hashcat"],
    "john": ["/usr/bin/john", "/usr/local/bin/john", "john"],
}

WORDLISTS = [
    "/usr/share/wordlists/rockyou.txt.gz",
    "/usr/share/wordlists/rockyou.txt",
    "/usr/share/seclists/Passwords/Common-Credentials/10k-most-common.txt",
    "/usr/share/dict/words",
    "/etc/dictionaries-common/words",
    os.path.expanduser("~/wordlists/rockyou.txt"),
]


# ── Helpers ────────────────────────────────────────────────────────

def now_iso() -> str:
    return datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ")


def find_tool(name: str) -> str | None:
    """Find tool binary."""
    paths = TOOL_PATHS.get(name, [name])
    for p in paths:
        if os.path.isfile(p) and os.access(p, os.X_OK):
            return p
    # Search PATH
    for dir_path in os.environ.get("PATH", "").split(":"):
        candidate = os.path.join(dir_path, name)
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def find_wordlist() -> str | None:
    """Find a wordlist on the system."""
    for wl in WORDLISTS:
        if os.path.isfile(wl):
            return wl
    return None


# ── Hash Identification ────────────────────────────────────────────

def identify_hash(hash_str: str) -> list[dict]:
    """Identify possible hash types for a given hash string."""
    hash_str = hash_str.strip()
    possibilities: list[dict] = []

    for name, pattern, _bits, _example in HASH_PATTERNS:
        if pattern.match(hash_str):
            # Disambiguate NTLM vs MD5 vs LM
            if name == "MD5" and len(hash_str) == 32:
                if hash_str.upper() == hash_str:
                    possibilities.append({"type": "NTLM", "confidence": 0.6, "mode": 1000,
                                          "note": "All-caps 32-char hex — likely NTLM"})
                else:
                    possibilities.append({"type": name, "confidence": 0.7, "mode": 0,
                                          "note": "32-char hex lowercase or mixed — likely MD5"})
            elif name == "NTLM" and len(hash_str) == 32:
                continue  # handled by MD5 disambiguation
            else:
                possibilities.append({"type": name, "confidence": 0.8, "mode": HASHCAT_MODES.get(name, [0])[0],
                                      "note": ""})

    # Additional checks
    if len(hash_str) == 32 and hash_str.isalnum():
        # Check for specific patterns like Wordpress, Drupal, etc.
        if hash_str.startswith("$P$") or hash_str.startswith("$H$"):
            possibilities.insert(0, {"type": "phpass (WordPress/Drupal)", "confidence": 0.9,
                                     "mode": 400, "note": "Starts with $P$ or $H$ — phpass"})

    if not possibilities:
        return [{"type": "unknown", "confidence": 0, "mode": 0, "note": "Hash format not recognized"}]

    # Sort by confidence descending
    possibilities.sort(key=lambda x: x["confidence"], reverse=True)
    return possibilities


# ── Dictionary Attack ─────────────────────────────────────────────

def dictionary_attack(hash_str: str, hash_type: str = "", wordlist_path: str = "") -> dict:
    """Attempt to crack a hash using a wordlist."""
    if not wordlist_path:
        wordlist_path = find_wordlist() or ""

    if not wordlist_path:
        return {"ok": False, "error": "No wordlist found on system"}

    # Try built-in Python cracking first for simple hashes
    hash_lower = hash_str.strip().lower()
    result = {
        "cracked": False,
        "password": "",
        "method": "",
        "wordlist": wordlist_path,
        "attempts": 0,
        "duration_ms": 0,
    }

    import time
    start = time.time()

    # Identify hash type if not specified
    if not hash_type:
        types = identify_hash(hash_str)
        hash_type = types[0]["type"] if types else "MD5"

    hash_type_lower = hash_type.lower()

    try:
        with open(wordlist_path, "r", encoding="latin-1", errors="replace") as f:
            for line in f:
                word = line.strip()
                if not word:
                    continue
                result["attempts"] += 1

                # Try different hash functions based on type
                computed = ""
                if "md5" in hash_type_lower:
                    computed = hashlib.md5(word.encode()).hexdigest()
                elif "sha1" in hash_type_lower or "sha-1" in hash_type_lower:
                    computed = hashlib.sha1(word.encode()).hexdigest()
                elif "sha256" in hash_type_lower or "sha-256" in hash_type_lower:
                    computed = hashlib.sha256(word.encode()).hexdigest()
                elif "sha512" in hash_type_lower or "sha-512" in hash_type_lower:
                    computed = hashlib.sha512(word.encode()).hexdigest()
                elif "sha224" in hash_type_lower or "sha-224" in hash_type_lower:
                    computed = hashlib.sha224(word.encode()).hexdigest()
                elif "sha384" in hash_type_lower or "sha-384" in hash_type_lower:
                    computed = hashlib.sha384(word.encode()).hexdigest()
                elif "ntlm" in hash_type_lower:
                    computed = hashlib.new("md4", word.encode("utf-16le")).hexdigest().upper()
                elif "ripemd" in hash_type_lower:
                    computed = hashlib.new("ripemd160", word.encode()).hexdigest()
                elif "whirlpool" in hash_type_lower:
                    try:
                        computed = hashlib.new("whirlpool", word.encode()).hexdigest()
                    except ValueError:
                        pass

                if computed and computed.upper() == hash_str.strip().upper():
                    result["cracked"] = True
                    result["password"] = word
                    result["method"] = f"python3 built-in ({hash_type})"
                    break

                # Limit attempts to prevent long runs
                if result["attempts"] >= 100000:
                    break
    except FileNotFoundError:
        return {"ok": False, "error": f"Wordlist not found: {wordlist_path}"}
    except Exception as e:
        return {"ok": False, "error": f"Dictionary attack failed: {e}"}

    result["duration_ms"] = int((time.time() - start) * 1000)
    return {"ok": True, "data": result, "status": "found" if result["cracked"] else "not_found"}


# ── External Tool Cracking ─────────────────────────────────────────

def crack_with_hashcat(hash_str: str, hash_type: str, wordlist: str = "", extra_args: str = "") -> dict:
    """Attempt to crack a hash using hashcat."""
    hashcat = find_tool("hashcat")
    if not hashcat:
        return {"ok": False, "error": "hashcat not found on system"}

    if not wordlist:
        wordlist = find_wordlist() or ""
    if not wordlist:
        return {"ok": False, "error": "No wordlist found"}

    # Get hashcat mode
    types = identify_hash(hash_str)
    mode = types[0].get("mode", 0) if types else 0
    if hash_type:
        for t in types:
            if t["type"].lower() == hash_type.lower():
                mode = t.get("mode", mode)
                break

    if mode == 0 and types:
        mode = types[0].get("mode", 0)

    # Write hash to temp file
    import tempfile
    tmp = tempfile.NamedTemporaryFile(mode="w", suffix=".hash", delete=False, prefix="hash_")
    tmp.write(hash_str)
    tmp.close()

    try:
        cmd = [hashcat, "-m", str(mode), tmp.name, wordlist, "--force", "-O"]
        if extra_args:
            cmd.extend(extra_args.split())

        result = subprocess.run(
            cmd, capture_output=True, text=True, timeout=300,
        )

        # Check if cracked
        if "Cracked" in result.stdout or result.returncode == 0:
            # Try to extract password from hashcat output/potfile
            potfile = os.path.expanduser("~/.hashcat/hashcat.potfile")
            password = ""
            if os.path.isfile(potfile):
                with open(potfile, "r") as pf:
                    for line in pf:
                        if hash_str.lower() in line.lower():
                            parts = line.split(":")
                            if len(parts) > 1:
                                password = parts[-1].strip()
                            break

            return {
                "ok": True,
                "data": {
                    "cracked": bool(password),
                    "password": password,
                    "method": "hashcat",
                    "mode": mode,
                    "stdout": result.stdout[-500:],
                    "stderr": result.stderr[-500:],
                },
            }
        else:
            return {
                "ok": True,
                "data": {
                    "cracked": False,
                    "password": "",
                    "method": "hashcat",
                    "mode": mode,
                    "stdout": result.stdout[-500:],
                    "stderr": result.stderr[-500:],
                },
            }
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "hashcat timed out after 300s"}
    except Exception as e:
        return {"ok": False, "error": f"hashcat error: {e}"}
    finally:
        try:
            os.unlink(tmp.name)
        except OSError:
            pass


def crack_with_john(hash_str: str, hash_type: str, wordlist: str = "") -> dict:
    """Attempt to crack a hash using John the Ripper."""
    john = find_tool("john")
    if not john:
        return {"ok": False, "error": "john not found on system"}

    if not wordlist:
        wordlist = find_wordlist() or ""
    if not wordlist:
        return {"ok": False, "error": "No wordlist found"}

    import tempfile
    tmp = tempfile.NamedTemporaryFile(mode="w", suffix=".hash", delete=False, prefix="john_")
    # Write hash in john format
    tmp.write(f"hash:{hash_str}\n")
    tmp.close()

    try:
        result = subprocess.run(
            [john, f"--wordlist={wordlist}", tmp.name, "--format=auto"],
            capture_output=True, text=True, timeout=300,
        )

        # Check if cracked
        show_result = subprocess.run(
            [john, "--show", tmp.name],
            capture_output=True, text=True, timeout=30,
        )

        cracked = False
        password = ""
        for line in show_result.stdout.split("\n"):
            if ":" in line and "password" in line.lower():
                cracked = True
                parts = line.split(":")
                if len(parts) > 1:
                    password = parts[1].strip()

        return {
            "ok": True,
            "data": {
                "cracked": cracked,
                "password": password,
                "method": "john",
                "stdout": result.stdout[-500:],
                "stderr": result.stderr[-500:],
            },
        }
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "john timed out after 300s"}
    except Exception as e:
        return {"ok": False, "error": f"john error: {e}"}
    finally:
        try:
            os.unlink(tmp.name)
        except OSError:
            pass


# ── Brute Force (limited) ──────────────────────────────────────────

def brute_force_short(hash_str: str, max_len: int = 4, charset: str = "abcdefghijklmnopqrstuvwxyz") -> dict:
    """Brute-force short hashes (max_len <= 4)."""
    hash_lower = hash_str.strip().lower()
    hash_types = identify_hash(hash_str)
    hash_type = hash_types[0]["type"] if hash_types else "MD5"

    import time
    start = time.time()
    attempts = 0
    found = ""

    for length in range(1, max_len + 1):
        for combo in itertools.product(charset, repeat=length):
            word = "".join(combo)
            attempts += 1

            computed = ""
            if "md5" in hash_type.lower():
                computed = hashlib.md5(word.encode()).hexdigest()
            elif "sha1" in hash_type.lower() or "sha-1" in hash_type.lower():
                computed = hashlib.sha1(word.encode()).hexdigest()
            elif "sha256" in hash_type.lower() or "sha-256" in hash_type.lower():
                computed = hashlib.sha256(word.encode()).hexdigest()
            elif "sha512" in hash_type.lower() or "sha-512" in hash_type.lower():
                computed = hashlib.sha512(word.encode()).hexdigest()
            else:
                computed = hashlib.md5(word.encode()).hexdigest()

            if computed.lower() == hash_lower:
                found = word
                break

            if attempts % 50000 == 0:
                sys.stderr.write(f"Brute force: {attempts} attempts...\n")

        if found:
            break

    elapsed = int((time.time() - start) * 1000)
    return {
        "ok": True,
        "data": {
            "cracked": bool(found),
            "password": found,
            "method": "brute_force",
            "max_len": max_len,
            "charset": charset,
            "attempts": attempts,
            "duration_ms": elapsed,
        },
        "status": "found" if found else "not_found",
    }


# ── Stats ──────────────────────────────────────────────────────────

def cracker_stats() -> dict:
    """Report available tools and wordlists."""
    return {
        "hashcat_available": find_tool("hashcat") is not None,
        "hashcat_path": find_tool("hashcat") or "",
        "john_available": find_tool("john") is not None,
        "john_path": find_tool("john") or "",
        "wordlist_found": find_wordlist() is not None,
        "wordlist_path": find_wordlist() or "",
        "builtin_hashes": [h[0] for h in HASH_PATTERNS],
        "timestamp": now_iso(),
    }


# ── Action Router ──────────────────────────────────────────────────

def handle_action(action: str, data: dict) -> dict:
    if action == "stats":
        return {"ok": True, "data": cracker_stats()}

    elif action == "identify":
        hash_str = data.get("hash", "")
        if not hash_str:
            return {"ok": False, "error": "Missing 'hash'"}
        return {"ok": True, "data": {"hash": hash_str, "possible_types": identify_hash(hash_str)}}

    elif action == "dictionary":
        hash_str = data.get("hash", "")
        hash_type = data.get("hash_type", "")
        wordlist = data.get("wordlist", "")
        if not hash_str:
            return {"ok": False, "error": "Missing 'hash'"}
        return dictionary_attack(hash_str, hash_type, wordlist)

    elif action == "bruteforce":
        hash_str = data.get("hash", "")
        max_len = int(data.get("max_len", 4))
        charset = data.get("charset", string.ascii_lowercase + string.digits)
        if not hash_str:
            return {"ok": False, "error": "Missing 'hash'"}
        return brute_force_short(hash_str, max_len, charset)

    elif action == "hashcat":
        hash_str = data.get("hash", "")
        hash_type = data.get("hash_type", "")
        wordlist = data.get("wordlist", "")
        extra_args = data.get("extra_args", "")
        if not hash_str:
            return {"ok": False, "error": "Missing 'hash'"}
        return crack_with_hashcat(hash_str, hash_type, wordlist, extra_args)

    elif action == "john":
        hash_str = data.get("hash", "")
        hash_type = data.get("hash_type", "")
        wordlist = data.get("wordlist", "")
        if not hash_str:
            return {"ok": False, "error": "Missing 'hash'"}
        return crack_with_john(hash_str, hash_type, wordlist)

    elif action == "analyze":
        hash_str = data.get("hash", "")
        if not hash_str:
            return {"ok": False, "error": "Missing 'hash'"}
        types = identify_hash(hash_str)
        return {
            "ok": True,
            "data": {
                "hash": hash_str,
                "length": len(hash_str),
                "possible_types": types,
                "has_builtin_support": any(t["type"] in [h[0] for h in HASH_PATTERNS] for t in types),
                "external_tools_available": {
                    "hashcat": find_tool("hashcat") is not None,
                    "john": find_tool("john") is not None,
                },
            },
        }

    else:
        return {"ok": False, "error": f"Unknown action: {action}"}


if __name__ == "__main__":
    raw = sys.stdin.read()
    try:
        payload = json.loads(raw) if raw.strip() else {}
    except json.JSONDecodeError as e:
        print(json.dumps({"ok": False, "error": f"Invalid JSON input: {e}"}))
        sys.exit(1)

    action = payload.get("action", "")
    if not action:
        print(json.dumps({"ok": False, "error": "Missing 'action' field"}))
        sys.exit(1)

    result = handle_action(action, payload)
    print(json.dumps(result))