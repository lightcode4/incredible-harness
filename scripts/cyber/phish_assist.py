#!/usr/bin/env python3
"""
Phishing Assistant — Heavy lifting for GoPhish campaign management,
template rendering, target list generation, and tracking analytics.

Called by the TypeScript bridge via `python3 scripts/cyber/phish_assist.py`.
Accepts JSON on stdin, returns JSON on stdout.
"""
import json
import sys
import re
import csv
import io
import random
import string
from typing import Any


DEFAULT_PHISHING_TEMPLATES = [
    {
        "id": "password_reset",
        "name": "Password Reset",
        "subject": "Important: Your password expires in 24 hours",
        "html": """<html><body style="font-family: Arial, sans-serif;">
<h2>Account Security Notice</h2>
<p>Dear {first_name},</p>
<p>Your account password will expire in <strong>24 hours</strong>.</p>
<p style="background:#f5f5f5;padding:15px;text-align:center;">
  <a href="{tracking_url}" style="background:#1a73e8;color:white;padding:12px 24px;text-decoration:none;border-radius:4px;">
    Reset Password Now
  </a>
</p>
<p>Thank you,<br>IT Security Team</p>
</body></html>""",
        "redirect_url": "https://login-update.company.com",
    },
    {
        "id": "invoice",
        "name": "Invoice Overdue",
        "subject": "Invoice #INV-{random:4digits} — Payment Overdue",
        "html": """<html><body style="font-family: Arial, sans-serif;">
<h2>Invoice Payment Overdue</h2>
<p>Dear {first_name} {last_name},</p>
<p>This is a reminder that invoice <strong>#INV-{random:4digits}</strong> is now past due.</p>
<table style="border-collapse:collapse;width:100%;">
<tr style="background:#f0f0f0;"><td>Amount Due</td><td><strong>$249.99</strong></td></tr>
<tr><td>Due Date</td><td>{date:overdue}</td></tr>
</table>
<p style="text-align:center;">
  <a href="{tracking_url}" style="background:#dc3545;color:white;padding:12px 24px;text-decoration:none;border-radius:4px;">
    View & Pay Invoice
  </a>
</p>
</body></html>""",
        "redirect_url": "https://accounting-portal.company.com",
    },
    {
        "id": "shared_doc",
        "name": "Shared Document",
        "subject": "{first_name} shared a document with you",
        "html": """<html><body style="font-family: Arial, sans-serif;">
<h2>Document Shared With You</h2>
<p>{first_name} {last_name} has shared a document with you:</p>
<p style="background:#e8f0fe;padding:15px;">
  <strong>Quarterly_Review_{random:4digits}.pdf</strong> (2.4 MB)
</p>
<p style="text-align:center;">
  <a href="{tracking_url}" style="background:#1877f2;color:white;padding:12px 24px;text-decoration:none;border-radius:4px;">
    Open Document
  </a>
</p>
</body></html>""",
        "redirect_url": "https://docs-share.company.com",
    },
    {
        "id": "security_alert",
        "name": "Security Alert",
        "subject": "⚠ Suspicious sign-in attempt detected",
        "html": """<html><body style="font-family: Arial, sans-serif;">
<h2 style="color:#cc0000;">Security Alert</h2>
<p>Dear {first_name},</p>
<p>We detected a sign-in attempt from an unrecognized device:</p>
<table style="border-collapse:collapse;">
<tr><td>Location:</td><td>{ip_city}, {ip_country}</td></tr>
<tr><td>Device:</td><td>Chrome on Windows</td></tr>
<tr><td>Time:</td><td>{date:today} at 3:24 AM</td></tr>
</table>
<p>If this was not you, please secure your account immediately:</p>
<p style="text-align:center;">
  <a href="{tracking_url}" style="background:#cc0000;color:white;padding:12px 24px;text-decoration:none;border-radius:4px;">
    Secure My Account
  </a>
</p>
</body></html>""",
        "redirect_url": "https://account-security.company.com",
    },
    {
        "id": "fedex_delivery",
        "name": "Package Delivery",
        "subject": "Your package is pending delivery — customs fee required",
        "html": """<html><body style="font-family: Arial, sans-serif;">
<h2>Delivery Status: ON HOLD</h2>
<p>Dear Customer,</p>
<p>Your package (tracking #{random:4digits}-{random:4digits}) is being held at the local sorting facility pending payment of a <strong>$3.99 customs processing fee</strong>.</p>
<p style="text-align:center;">
  <a href="{tracking_url}" style="background:#ff6600;color:white;padding:12px 24px;text-decoration:none;border-radius:4px;">
    Pay Fee & Release Package
  </a>
</p>
<p style="color:#666;font-size:12px;">Expected delivery: {date:future}</p>
</body></html>""",
        "redirect_url": "https://tracking-update.fedex-express.com",
    },
]


def merge_csv_targets(csv_content: str) -> list[dict]:
    """Parse CSV content into target rows."""
    targets = []
    reader = csv.DictReader(io.StringIO(csv_content))
    for row in reader:
        targets.append(row)
    return targets


def generate_target_list(domain: str, count: int = 10) -> list[dict]:
    """Generate synthetic realistic targets for testing."""
    first_names = ["James", "Sarah", "Michael", "Emma", "Robert", "Lisa", "David", "Maria", "John", "Anna",
                   "William", "Sophia", "Daniel", "Olivia", "Thomas", "Isabella", "Christopher", "Mia", "Joseph", "Charlotte"]
    last_names = ["Smith", "Johnson", "Williams", "Brown", "Jones", "Garcia", "Miller", "Davis", "Rodriguez", "Martinez",
                  "Henderson", "Thompson", "Anderson", "Taylor", "Moore", "Jackson", "Martin", "Lee", "Perez", "White"]
    departments = ["Engineering", "Marketing", "Sales", "Finance", "HR", "IT", "Legal", "Operations", "Support", "Product"]

    targets = []
    for i in range(count):
        fn = random.choice(first_names)
        ln = random.choice(last_names)
        username = f"{fn.lower()}.{ln.lower()}"
        targets.append({
            "first_name": fn,
            "last_name": ln,
            "email": f"{username}@{domain}",
            "position": random.choice(["Engineer", "Manager", "Director", "Analyst", "Coordinator", "Specialist"]),
            "department": random.choice(departments),
        })
    return targets


def render_template(template: dict, target: dict) -> str:
    """Render a phishing email template with target substitution."""
    html = template["html"]
    subject = template["subject"]

    # Basic substitutions
    html = html.replace("{first_name}", target.get("first_name", "User"))
    html = html.replace("{last_name}", target.get("last_name", ""))
    html = html.replace("{email}", target.get("email", "user@example.com"))
    html = html.replace("{department}", target.get("department", "General"))

    # Date placeholders
    from datetime import datetime, timedelta
    html = html.replace("{date:today}", datetime.now().strftime("%B %d, %Y"))
    html = html.replace("{date:overdue}", (datetime.now() - timedelta(days=14)).strftime("%B %d, %Y"))
    html = html.replace("{date:future}", (datetime.now() + timedelta(days=3)).strftime("%B %d, %Y"))

    # Random number placeholders
    html = re.sub(r"\{random:(\d+)digits\}", lambda m: ''.join(random.choices(string.digits, k=int(m.group(1)))), html)
    subject = re.sub(r"\{random:(\d+)digits\}", lambda m: ''.join(random.choices(string.digits, k=int(m.group(1)))), subject)

    # IP/city placeholders
    html = html.replace("{ip_city}", random.choice(["New York", "London", "Tokyo", "Berlin", "Sydney", "Toronto"]))
    html = html.replace("{ip_country}", random.choice(["United States", "UK", "Japan", "Germany", "Australia", "Canada"]))

    return json.dumps({"html": html, "subject": subject})


def analyze_campaign_metrics(events: list[dict]) -> dict:
    """Calculate engagement metrics from campaign events."""
    total = len(events)
    sent = sum(1 for e in events if e.get("status") == "sent")
    opened = sum(1 for e in events if e.get("opened"))
    clicked = sum(1 for e in events if e.get("clicked"))
    submitted = sum(1 for e in events if e.get("submitted_data"))

    return {
        "total_emails": total,
        "sent": sent,
        "sent_rate": round(sent / total * 100, 1) if total else 0,
        "opened": opened,
        "open_rate": round(opened / total * 100, 1) if total else 0,
        "clicked": clicked,
        "click_rate": round(clicked / total * 100, 1) if total else 0,
        "submitted_data": submitted,
        "submission_rate": round(submitted / total * 100, 1) if total else 0,
        "phish_success_probability": round(clicked / total * 100, 1) if total else 0,
    }


def main():
    input_data = json.load(sys.stdin)
    action = input_data.get("action", "generate_targets")

    result = {"ok": False, "error": None, "data": None}

    if action == "generate_targets":
        domain = input_data.get("domain", "example.com")
        count = input_data.get("count", 10)
        result["data"] = generate_target_list(domain, count)
        result["ok"] = True

    elif action == "render_template":
        template = input_data.get("template", DEFAULT_PHISHING_TEMPLATES[0])
        target = input_data.get("target", {})
        rendered = render_template(template, target)
        result["data"] = json.loads(rendered)
        result["ok"] = True

    elif action == "list_templates":
        result["data"] = DEFAULT_PHISHING_TEMPLATES
        result["ok"] = True

    elif action == "parse_csv":
        csv_content = input_data.get("csv", "")
        result["data"] = merge_csv_targets(csv_content)
        result["ok"] = True

    elif action == "analyze_metrics":
        events = input_data.get("events", [])
        result["data"] = analyze_campaign_metrics(events)
        result["ok"] = True

    else:
        result["error"] = f"Unknown action: {action}"

    json.dump(result, sys.stdout, indent=2)


if __name__ == "__main__":
    main()