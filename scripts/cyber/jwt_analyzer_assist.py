#!/usr/bin/env python3
"""JWT Security Analyzer — decode, audit, and weak-secret test JSON Web Tokens.

L4 Cyber Security Lab — Python Assisted Tools

Offline analysis only (no network). Pure standard library.

Actions (argv[1]):
  decode   {token}                        -> header + payload + claim audit
  analyze  {token}                        -> security findings (alg:none, weak
                                             alg, missing/!long exp, HS secret, ...)
  crack    {token, wordlist?|secrets?}    -> HMAC (HS256/384/512) weak-secret test
                                             against a wordlist (authorized use)
"""

import json, sys, os, hmac, hashlib, base64, time
from datetime import datetime, timezone


def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def b64url_decode(seg: str) -> bytes:
    """Decode a base64url segment, tolerating missing padding."""
    pad = "=" * (-len(seg) % 4)
    return base64.urlsafe_b64decode(seg + pad)


def split_token(token: str):
    parts = token.strip().split(".")
    if len(parts) != 3:
        return None, "A JWT must have 3 dot-separated parts (header.payload.signature)."
    return parts, None


def parse_token(token: str):
    parts, err = split_token(token)
    if err:
        return None, err
    try:
        header = json.loads(b64url_decode(parts[0]))
        payload = json.loads(b64url_decode(parts[1]))
    except Exception as e:  # noqa: BLE001
        return None, f"Could not base64url-decode/JSON-parse token: {e}"
    return {"header": header, "payload": payload, "parts": parts}, None


def audit_claims(payload: dict) -> list:
    """Time/standard-claim audit of the payload."""
    out = []
    now = int(time.time())
    exp = payload.get("exp")
    nbf = payload.get("nbf")
    iat = payload.get("iat")
    if exp is None:
        out.append({"claim": "exp", "severity": "high", "note": "No expiry — token never expires."})
    else:
        if isinstance(exp, (int, float)):
            if exp < now:
                out.append({"claim": "exp", "severity": "info", "note": f"Expired at {datetime.fromtimestamp(exp, timezone.utc).isoformat()}."})
            elif iat and isinstance(iat, (int, float)) and (exp - iat) > 86400:
                out.append({"claim": "exp", "severity": "medium", "note": f"Long-lived token: TTL ~{int((exp - iat) / 3600)}h."})
    if nbf and isinstance(nbf, (int, float)) and nbf > now:
        out.append({"claim": "nbf", "severity": "info", "note": "Not yet valid (nbf in the future)."})
    for sensitive in ("admin", "is_admin", "role", "roles", "scope", "scopes", "groups", "superuser"):
        if sensitive in payload:
            out.append({"claim": sensitive, "severity": "info", "note": f"Authorization-bearing claim present: {sensitive}={payload[sensitive]!r} — a cracked/forged token could escalate."})
    return out


def analyze(token: str) -> dict:
    parsed, err = parse_token(token)
    if err:
        return {"error": err}
    header, payload = parsed["header"], parsed["payload"]
    alg = str(header.get("alg", "")).strip()
    findings = []

    if alg.lower() == "none" or alg == "":
        findings.append({"id": "alg-none", "severity": "critical",
                         "note": "alg=none — signature not verified. If the server honors it, tokens can be forged at will."})
    if alg.upper().startswith("HS"):
        findings.append({"id": "alg-symmetric", "severity": "medium",
                         "note": f"{alg} is a symmetric HMAC — if the shared secret is weak it can be brute-forced offline (try the 'crack' action)."})
    if alg.upper().startswith(("RS", "ES", "PS")) and "jku" in header:
        findings.append({"id": "jku-present", "severity": "high",
                         "note": "jku header present — if the verifier fetches keys from this URL without allowlisting, it enables key-confusion/SSRF forgery."})
    if "kid" in header:
        kid = str(header.get("kid", ""))
        if any(c in kid for c in "'\"/\\;") or ".." in kid:
            findings.append({"id": "kid-injection", "severity": "high",
                             "note": f"kid looks injectable ({kid!r}) — test for path traversal / SQLi in key lookup."})
    if not header.get("typ"):
        findings.append({"id": "typ-missing", "severity": "info", "note": "No typ header (minor; enables some confusion attacks)."})

    claims = audit_claims(payload)
    sev_rank = {"critical": 4, "high": 3, "medium": 2, "low": 1, "info": 0}
    worst = max([sev_rank.get(f["severity"], 0) for f in findings] + [0])
    return {
        "alg": alg,
        "header": header,
        "payload": payload,
        "findings": findings,
        "claim_audit": claims,
        "overall_severity": {v: k for k, v in sev_rank.items()}[worst],
        "crackable": alg.upper().startswith("HS"),
    }


def _sign(signing_input: bytes, secret: bytes, alg: str) -> bytes:
    digest = {"HS256": hashlib.sha256, "HS384": hashlib.sha384, "HS512": hashlib.sha512}[alg]
    return hmac.new(secret, signing_input, digest).digest()


def crack(token: str, secrets: list, wordlist_path: str = "") -> dict:
    """Offline weak-secret test for HS256/384/512 tokens against a candidate list."""
    parsed, err = parse_token(token)
    if err:
        return {"error": err}
    alg = str(parsed["header"].get("alg", "")).upper()
    if alg not in ("HS256", "HS384", "HS512"):
        return {"error": f"crack only supports HMAC tokens (HS256/384/512); token alg is {alg or 'none'}."}
    parts = parsed["parts"]
    signing_input = f"{parts[0]}.{parts[1]}".encode()
    try:
        want = b64url_decode(parts[2])
    except Exception as e:  # noqa: BLE001
        return {"error": f"Could not decode signature: {e}"}

    candidates = list(secrets or [])
    if wordlist_path:
        if not os.path.exists(wordlist_path):
            return {"error": f"Wordlist not found: {wordlist_path}"}
        with open(wordlist_path, errors="replace") as f:
            for line in f:
                w = line.rstrip("\n")
                if w:
                    candidates.append(w)
    if not candidates:
        return {"error": "No candidate secrets — provide 'secrets' (list) or 'wordlist' (path)."}

    tried = 0
    for cand in candidates:
        tried += 1
        if hmac.compare_digest(_sign(signing_input, cand.encode(), alg), want):
            return {"cracked": True, "secret": cand, "alg": alg, "tried": tried,
                    "note": "Weak signing secret recovered — rotate it and increase entropy."}
    return {"cracked": False, "alg": alg, "tried": tried,
            "note": "No candidate matched. The secret is not in the supplied list (this does not prove it is strong)."}


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "action required"}, indent=2))
        sys.exit(1)
    action = sys.argv[1]
    try:
        extra = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    except (json.JSONDecodeError, IndexError):
        extra = {}

    token = extra.get("token", "")

    if action in ("decode", "analyze"):
        if not token:
            print(json.dumps({"ok": False, "error": "token required"}, indent=2))
            return
        if action == "decode":
            parsed, err = parse_token(token)
            if err:
                print(json.dumps({"ok": False, "error": err}, indent=2))
                return
            r = {"header": parsed["header"], "payload": parsed["payload"], "claim_audit": audit_claims(parsed["payload"])}
        else:
            r = analyze(token)
            if "error" in r:
                print(json.dumps({"ok": False, "error": r["error"]}, indent=2))
                return
        print(json.dumps({"ok": True, "action": action, "result": r, "ts": now_iso()}, indent=2))

    elif action == "crack":
        if not token:
            print(json.dumps({"ok": False, "error": "token required"}, indent=2))
            return
        r = crack(token, extra.get("secrets", []), extra.get("wordlist", ""))
        if "error" in r:
            print(json.dumps({"ok": False, "error": r["error"]}, indent=2))
            return
        print(json.dumps({"ok": True, "action": "crack", "result": r, "ts": now_iso()}, indent=2))

    else:
        print(json.dumps({"ok": False, "error": f"Unknown action: {action}"}, indent=2))


if __name__ == "__main__":
    main()
