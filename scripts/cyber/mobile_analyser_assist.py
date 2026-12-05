#!/usr/bin/env python3
"""Mobile app analysis — APK/IPA manifest & permission inspector.

L4 Cyber Security Lab — Python Assisted Tools
"""
import json, sys, os, zipfile, plistlib, re
from datetime import datetime, timezone
from xml.etree import ElementTree as ET

def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

def analyze_apk(apk_path: str) -> dict:
    """Extract AndroidManifest.xml and analyze an APK."""
    if not os.path.isfile(apk_path):
        return {"ok": False, "error": f"File not found: {apk_path}"}
    result = {"app_name": "", "package": "", "version": "", "permissions": [], "activities": [], "services": [], "receivers": [], "urls": [], "dangerous_perms": []}
    DANGEROUS_PERMISSIONS = [
        "CAMERA", "RECORD_AUDIO", "ACCESS_FINE_LOCATION", "ACCESS_COARSE_LOCATION",
        "READ_CONTACTS", "READ_SMS", "SEND_SMS", "CALL_PHONE", "READ_CALL_LOG",
        "READ_EXTERNAL_STORAGE", "WRITE_EXTERNAL_STORAGE", "GET_ACCOUNTS",
        "USE_BIOMETRIC", "BIND_ACCESSIBILITY_SERVICE", "SYSTEM_ALERT_WINDOW",
        "REQUEST_INSTALL_PACKAGES", "MANAGE_EXTERNAL_STORAGE",
    ]
    try:
        with zipfile.ZipFile(apk_path, "r") as z:
            # List all files
            all_files = z.namelist()
            result["file_count"] = len(all_files)

            # Try to find AndroidManifest.xml (it's AXML binary, not plain XML)
            # We'll look for the binary and extract strings
            if "AndroidManifest.xml" in all_files:
                raw = z.read("AndroidManifest.xml")
                # Extract readable strings from the binary XML
                strings = re.findall(rb'[\x20-\x7E]{4,}', raw)
                text_strings = [s.decode("ascii", errors="replace") for s in strings]

                for s in text_strings:
                    if s.startswith("android.permission."):
                        perm_name = s.replace("android.permission.", "")
                        result["permissions"].append(perm_name)
                        if any(dp in perm_name.upper() for dp in DANGEROUS_PERMISSIONS):
                            result["dangerous_perms"].append(perm_name)

                # Extract package name
                for s in text_strings:
                    if "package=" in s and not result["package"]:
                        result["package"] = s.split("=")[-1].strip('"').strip("'")

            # Look for classes.dex
            result["has_dex"] = "classes.dex" in all_files

            # Check for common libraries
            result["libraries"] = []
            for lib_sig in ["react", "flutter", "xamarin", "cordova", "unity3d", "firebase"]:
                for f in all_files:
                    if lib_sig in f.lower():
                        result["libraries"].append(lib_sig)
                        break

            # Extract URLs from strings
            url_pattern = rb'https?://[A-Za-z0-9./_%?=&;-]+'
            for fname in all_files:
                if any(fname.endswith(ext) for ext in [".xml", ".json", ".txt"]):
                    try:
                        content = z.read(fname)
                        urls = re.findall(url_pattern, content)
                        for u in urls:
                            decoded = u.decode("ascii", errors="replace")
                            if decoded not in result["urls"]:
                                result["urls"].append(decoded)
                    except Exception:
                        pass

    except zipfile.BadZipFile:
        return {"ok": False, "error": "Not a valid APK/zip file"}
    except Exception as e:
        return {"ok": False, "error": str(e)}

    result["dangerous_count"] = len(result["dangerous_perms"])
    result["total_permissions"] = len(result["permissions"])
    return result

def analyze_ipa(ipa_path: str) -> dict:
    """Extract Info.plist and analyze an IPA."""
    if not os.path.isfile(ipa_path):
        return {"ok": False, "error": f"File not found: {ipa_path}"}
    result = {"app_name": "", "bundle_id": "", "version": "", "min_os": "", "permissions": [], "url_schemes": [], "frameworks": [], "has_bitcode": False}
    try:
        with zipfile.ZipFile(ipa_path, "r") as z:
            all_files = z.namelist()
            result["file_count"] = len(all_files)

            # Find Info.plist
            plist_path = None
            for f in all_files:
                if f.endswith("Info.plist"):
                    plist_path = f
                    break

            if plist_path:
                data = z.read(plist_path)
                try:
                    plist = plistlib.loads(data)
                    result["app_name"] = plist.get("CFBundleDisplayName", plist.get("CFBundleName", ""))
                    result["bundle_id"] = plist.get("CFBundleIdentifier", "")
                    result["version"] = plist.get("CFBundleVersion", plist.get("CFBundleShortVersionString", ""))
                    result["min_os"] = plist.get("MinimumOSVersion", "")
                    result["permissions"] = [k for k in plist if "UsageDescription" in k]
                    result["url_schemes"] = [s for k in plist for s in plist.get(k, []) if isinstance(k, str) and "URL" in k]
                except Exception:
                    pass

            # Check for frameworks
            result["frameworks"] = [f.split("/")[-2] for f in all_files if ".framework/" in f or ".dylib" in f]
            result["frameworks"] = list(set(result["frameworks"]))

    except zipfile.BadZipFile:
        return {"ok": False, "error": "Not a valid IPA/zip file"}
    except Exception as e:
        return {"ok": False, "error": str(e)}
    return result

def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "Usage: mobile_analyser_assist.py <action> [args]"}, indent=2)); sys.exit(1)
    action = sys.argv[1]
    try: extra = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    except: extra = {}
    if action == "apk-info":
        path = extra.get("path", "")
        if not path: print(json.dumps({"ok": False, "error": "path required"})); return
        print(json.dumps({"ok": True, "action": "apk-info", **analyze_apk(path), "ts": now_iso()}, indent=2))
    elif action == "ipa-info":
        path = extra.get("path", "")
        if not path: print(json.dumps({"ok": False, "error": "path required"})); return
        print(json.dumps({"ok": True, "action": "ipa-info", **analyze_ipa(path), "ts": now_iso()}, indent=2))
    elif action == "manifest-info":
        path = extra.get("path", "")
        if not path: print(json.dumps({"ok": False, "error": "path required"})); return
        if path.endswith(".apk"):
            print(json.dumps({"ok": True, "action": "manifest-info", "format": "apk", **analyze_apk(path)}, indent=2))
        elif path.endswith(".ipa"):
            print(json.dumps({"ok": True, "action": "manifest-info", "format": "ipa", **analyze_ipa(path)}, indent=2))
        else:
            print(json.dumps({"ok": False, "error": "Unknown format. Use .apk or .ipa"}))
    else:
        print(json.dumps({"ok": False, "error": f"Unknown action: {action}"}, indent=2))

if __name__ == "__main__":
    main()