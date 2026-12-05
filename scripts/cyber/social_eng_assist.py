#!/usr/bin/env python3
"""Social Engineering Toolkit — phishing templates, pretexts, and awareness scoring.

L4 Cyber Security Lab — Python Assisted Tools
"""
import json, sys
from datetime import datetime, timezone

def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

PRETEXT_TEMPLATES = {
    "it_support": {
        "name": "IT Support Urgent Update",
        "scenario": "Calling as internal IT support about a critical security patch that requires immediate action.",
        "target_emotions": ["urgency", "authority", "helpfulness"],
        "script": "Hi {target_name}, this is {attacker_name} from IT Security. We've detected unusual activity on your account and need to deploy an emergency patch. I need you to run a quick command on your machine to apply the fix. I'll stay on the line with you.",
    },
    "hr_benefits": {
        "name": "HR Benefits Update",
        "scenario": "Pretending to be HR with an important benefits or payroll update that requires login credentials.",
        "target_emotions": ["curiosity", "financial_concern"],
        "script": "Hello {target_name}, this is {attacker_name} from Human Resources. We're updating our benefits portal and need you to verify your account to avoid disruption to your payroll. Please click the link I'll send to your email and log in.",
    },
    "vendor_finance": {
        "name": "Vendor / Finance Impersonation",
        "scenario": "Impersonating a known vendor or finance department requesting an urgent invoice payment.",
        "target_emotions": ["obligation", "urgency", "professionalism"],
        "script": "Hi {target_name}, {attacker_name} from {company_name} accounting. We have an outstanding invoice #{invoice_id} that needs processing by end of day to avoid a late fee. Can you authorize the payment?",
    },
    "ceo_fraud": {
        "name": "CEO / Executive Fraud",
        "scenario": "Impersonating a C-level executive requesting an urgent wire transfer or credential sharing.",
        "target_emotions": ["authority", "urgency", "fear"],
        "script": "{target_name}, it's {attacker_name} (CEO). I'm in a meeting and need you to process an urgent wire transfer to {vendor_name}. Amount: ${amount}. I'll send the details via email. Don't discuss this with anyone — it's confidential.",
    },
    "tech_support_vishing": {
        "name": "Tech Support Vishing",
        "scenario": "Calling as Microsoft/Apple/Google support about a virus on their computer.",
        "target_emotions": ["fear", "trust_in_authority"],
        "script": "This is {attacker_name} from {company_name} Security. We've detected malware on your computer sending data to an external server. I need you to open the Event Viewer and read me the latest error codes so I can help remove the threat.",
    },
    "linkedin_recruiter": {
        "name": "LinkedIn Recruiter Lure",
        "scenario": "Pretending to be a recruiter with an attractive job offer to get personal information.",
        "target_emotions": ["curiosity", "career_ambition", "flattery"],
        "script": "Hi {target_name}, I'm {attacker_name}, a recruiter at {company_name}. I came across your profile and was impressed by your experience. We have an exciting role that pays ${salary}K. Can you send me your updated resume and contact details?",
    },
}

PHISHING_PATTERNS = [
    {"name": "Fake Login Page", "indicators": ["login", "verify", "account", "secure", "signin"], "risk": "high"},
    {"name": "Invoice Scam", "indicators": ["invoice", "payment", "overdue", "receipt", "billing"], "risk": "high"},
    {"name": "Package Delivery", "indicators": ["fedex", "ups", "dhl", "tracking", "shipment", "delivery"], "risk": "medium"},
    {"name": "Security Alert", "indicators": ["suspicious", "unusual", "login attempt", "security alert", "breach"], "risk": "high"},
    {"name": "Account Verification", "indicators": ["verify your account", "confirm identity", "reactivate"], "risk": "medium"},
    {"name": "Giveaway / Prize", "indicators": ["won", "prize", "lottery", "gift card", "free"], "risk": "medium"},
    {"name": "Tax / Refund", "indicators": ["tax refund", "irs", "hmrc", "tax return"], "risk": "medium"},
    {"name": "Urgent Action Required", "indicators": ["action required", "immediate", "expires", "deadline"], "risk": "high"},
]

def get_pretext(name: str) -> dict:
    """Get a pretext template by name."""
    if name in PRETEXT_TEMPLATES:
        return PRETEXT_TEMPLATES[name]
    return {"error": f"Unknown pretext: {name}. Available: {list(PRETEXT_TEMPLATES.keys())}"}

def list_pretexts() -> dict:
    return {"pretexts": list(PRETEXT_TEMPLATES.keys()), "count": len(PRETEXT_TEMPLATES)}

def render_pretext(name: str, **kwargs) -> dict:
    """Render a pretext template with variables filled in."""
    pretext = PRETEXT_TEMPLATES.get(name)
    if not pretext:
        return {"error": f"Unknown pretext: {name}"}
    script = pretext["script"].format(**kwargs)
    return {"pretext": name, "scenario": pretext["scenario"], "rendered_script": script}

def analyze_phishing_risk(text: str) -> dict:
    """Analyze text for phishing indicators."""
    text_lower = text.lower()
    findings = []
    risk_score = 0
    for pattern in PHISHING_PATTERNS:
        score = 0
        matched = []
        for ind in pattern["indicators"]:
            if ind.lower() in text_lower:
                score += 1
                matched.append(ind)
        if score > 0:
            weight = {"high": 3, "medium": 2, "low": 1}.get(pattern["risk"], 1)
            findings.append({
                "pattern": pattern["name"],
                "matched_indicators": matched,
                "match_count": score,
                "risk": pattern["risk"],
                "weight": weight,
            })
            risk_score += score * weight
    total_risk = min(risk_score / 10, 1.0)
    return {
        "text_preview": text[:100],
        "findings": findings,
        "finding_count": len(findings),
        "risk_score": round(risk_score, 1),
        "risk_level": "critical" if total_risk > 0.7 else ("high" if total_risk > 0.4 else "medium") if total_risk > 0.2 else "low",
        "risk_normalized": round(total_risk, 2),
    }

def phishing_scenarios() -> list[dict]:
    """Return phishing scenario templates."""
    return [
        {"name": "Credential Harvesting", "platforms": ["office365", "gmail", "dropbox", "linkedin", "github"]},
        {"name": "Malware Delivery", "vectors": ["macro doc", "pdf exploit", "link to drive-by", "fake update"]},
        {"name": "Business Email Compromise", "variants": ["CEO fraud", "invoice redirect", "vendor impersonation"]},
        {"name": "Account Takeover", "techniques": ["password reset", "MFA fatigue", "session cookie theft"]},
        {"name": "Smishing / SMS", "lures": ["package delivery", "bank alert", "covid test", "voting"]},
        {"name": "Vishing / Voice", "lures": ["tech support", "IRS", "bank fraud dept", "insurance"]},
    ]

def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "Usage: social_eng_assist.py <action> [args]"}, indent=2)); sys.exit(1)
    action = sys.argv[1]
    try: extra = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    except: extra = {}
    if action == "get-pretext":
        name = extra.get("name", "")
        if not name: print(json.dumps({"ok": False, "error": "name required"})); return
        print(json.dumps({"ok": True, "action": "get-pretext", "pretext": get_pretext(name), "ts": now_iso()}, indent=2))
    elif action == "render-pretext":
        name = extra.get("name", "")
        if not name: print(json.dumps({"ok": False, "error": "name required"})); return
        rendered = render_pretext(name, **{k: v for k, v in extra.items() if k not in ("name",)})
        print(json.dumps({"ok": True, "action": "render-pretext", **rendered, "ts": now_iso()}, indent=2))
    elif action == "analyze-phish":
        text = extra.get("text", "")
        if not text: print(json.dumps({"ok": False, "error": "text required"})); return
        print(json.dumps({"ok": True, "action": "analyze-phish", **analyze_phishing_risk(text), "ts": now_iso()}, indent=2))
    elif action == "list-pretexts":
        print(json.dumps({"ok": True, "action": "list-pretexts", **list_pretexts(), "ts": now_iso()}, indent=2))
    elif action == "scenarios":
        print(json.dumps({"ok": True, "action": "scenarios", "scenarios": phishing_scenarios(), "ts": now_iso()}, indent=2))
    else:
        print(json.dumps({"ok": False, "error": f"Unknown action: {action}"}, indent=2))

if __name__ == "__main__":
    main()