#!/usr/bin/env python3
"""
Android Emulator Farm — QA Registration Flow Tester
====================================================
Spins up multiple AVDs in parallel, feeds each one a fake user profile from
profiles.json, and drives the app's registration flow through Appium.

Requirements:
    pip install Appium-Python-Client selenium
    adb + emulator on PATH
    Appium server running on localhost:4723

Usage:
    python3 emulator_farm.py                 # use profiles.json, 3 emulators
    python3 emulator_farm.py --profiles p.json --ports 5554,5556,5558
    python3 emulator_farm.py --generate-profiles 10   # write fresh fake profiles
"""

import argparse
import json
import os
import random
import subprocess
import sys
import threading
import time
from dataclasses import dataclass, field, asdict
from typing import Dict, List, Optional

from appium import webdriver
from appium.options.android import UiAutomator2Options
from selenium.webdriver.common.by import By
from selenium.webdriver.support.ui import WebDriverWait
from selenium.webdriver.support import expected_conditions as EC

# ---------------------------------------------------------------------------
# Config
# ---------------------------------------------------------------------------
DEFAULT_APPIUM_PORT = 4723
DEFAULT_APK_PATH = "/opt/harness/apk/target.apk"
DEFAULT_PACKAGE = "com.target.app"
DEFAULT_ACTIVITY = ".MainActivity"
DEFAULT_PORTS = [5554, 5556, 5558]

# Element locators for the registration screen. These are the only values you
# must adjust to match your actual app's resource-id / xpath layout.
LOCATORS = {
    "first_name": ('id', "com.target.app:id/et_first_name"),
    "last_name":  ('id', "com.target.app:id/et_last_name"),
    "email":      ('id', "com.target.app:id/et_email"),
    "password":   ('id', "com.target.app:id/et_password"),
    "phone":      ('id', "com.target.app:id/et_phone"),
    "country":    ('id', "com.target.app:id/spinner_country"),
    "submit":     ('id', "com.target.app:id/btn_register"),
    "success":    ('xpath', "//android.widget.TextView[@text='Registration Successful']"),
}

FIRST_NAMES = ["James", "Michael", "Robert", "John", "Sarah", "Emma"]
LAST_NAMES = ["Smith", "Johnson", "Williams", "Brown", "Davis", "Wilson"]
EMAIL_DOMAINS = ["gmail.com", "yahoo.com", "outlook.com"]


# ---------------------------------------------------------------------------
# Data model
# ---------------------------------------------------------------------------
@dataclass
class TestResult:
    profile_id: str
    device: str
    status: str = "pending"          # pending | running | pass | fail | skip
    error: Optional[str] = None
    duration: float = 0.0
    steps: List[Dict] = field(default_factory=list)

    def to_dict(self) -> Dict:
        return asdict(self)


def generate_fake_profile(device: str) -> Dict:
    first = random.choice(FIRST_NAMES)
    last = random.choice(LAST_NAMES)
    return {
        "id": f"profile_{random.randint(1000, 9999)}",
        "first": first,
        "last": last,
        "email": f"{first.lower()}.{last.lower()}{random.randint(100, 999)}@{random.choice(EMAIL_DOMAINS)}",
        "password": f"Pass!{random.randint(1000, 9999)}",
        "phone": f"555{random.randint(1000, 9999)}",
        "country": random.choice(["US", "CA", "UK", "AU", "NZ"]),
        "device": device,
    }


# ---------------------------------------------------------------------------
# Emulator lifecycle helpers
# ---------------------------------------------------------------------------
def start_emulator(port: int) -> None:
    avd_name = f"Emulator_{port}"
    print(f"[{port}] starting AVD '{avd_name}'")
    subprocess.Popen(
        ["emulator", "-avd", avd_name, "-port", str(port),
         "-no-snapshot-load", "-no-audio", "-no-boot-anim"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )


def wait_for_boot(port: int, timeout: int = 180) -> bool:
    udid = f"emulator-{port}"
    start = time.time()
    while time.time() - start < timeout:
        out = subprocess.run(
            ["adb", "-s", udid, "shell", "getprop", "sys.boot_completed"],
            capture_output=True, text=True,
        ).stdout.strip()
        if out == "1":
            print(f"[{port}] booted")
            return True
        time.sleep(5)
    print(f"[{port}] boot timeout")
    return False


def install_app(port: int, apk_path: str) -> bool:
    udid = f"emulator-{port}"
    r = subprocess.run(
        ["adb", "-s", udid, "install", "-r", apk_path],
        capture_output=True, text=True,
    )
    if "Success" in r.stdout or r.returncode == 0:
        print(f"[{port}] app installed")
        return True
    print(f"[{port}] install failed: {r.stderr.strip()}")
    return False


def kill_emulator(port: int) -> None:
    subprocess.run(["adb", "-s", f"emulator-{port}", "emu", "kill"],
                   capture_output=True)


# ---------------------------------------------------------------------------
# Appium driver helpers
# ---------------------------------------------------------------------------
def _locator(locator_key: str):
    kind, value = LOCATORS[locator_key]
    if kind == "id":
        return By.ID, value
    if kind == "xpath":
        return By.XPATH, value
    if kind == "accessibility_id":
        return By.ACCESSIBILITY_ID, value
    raise ValueError(f"unknown locator kind: {kind}")


def _tap_element(driver, wait, locator_key: str, value: str) -> None:
    """Find a field, clear it, type the value. Collects a step record."""
    by, sel = _locator(locator_key)
    el = wait.until(EC.element_to_be_clickable((by, sel)))
    el.click()
    el.clear()
    el.send_keys(value)


def _dump_ui_hierarchy(driver, profile_id: str) -> str:
    """Pull the current UI hierarchy XML to screenshots/ on failure."""
    try:
        os.makedirs("screenshots", exist_ok=True)
        xml = driver.page_source  # Appium gives full UI dump as XML
        path = f"screenshots/{profile_id}_ui.xml"
        with open(path, "w") as f:
            f.write(xml)
        return path
    except Exception:
        return ""


def _looks_like_duplicate_email(err_text: str) -> bool:
    """Heuristic: is this exception a 'email already in use' style failure?"""
    hints = ("already registered", "already exists", "email in use",
             "duplicate", "account exists", "already taken", "409",
             "exists with different")
    lower = err_text.lower()
    return any(h in lower for h in hints)


def _select_country(driver, wait, country: str) -> None:
    by, sel = _locator("country")
    el = wait.until(EC.element_to_be_clickable((by, sel)))
    el.click()
    # Spinner options are typically TextViews; adjust selector to your layout.
    option = wait.until(EC.element_to_be_clickable(
        (By.XPATH, f"//android.widget.TextView[@text='{country}']")))
    option.click()


# ---------------------------------------------------------------------------
# Core registration flow
# ---------------------------------------------------------------------------
def automate_registration(port: int, profile: Dict, appium_port: int,
                          apk_path: str, package: str, activity: str,
                          result: TestResult) -> None:
    udid = f"emulator-{port}"
    options = UiAutomator2Options()
    options.platform_name = "Android"
    options.device_name = udid
    options.udid = udid
    options.app = apk_path
    options.app_package = package
    options.app_activity = activity
    options.no_reset = True
    options.new_command_timeout = 120

    driver = None
    try:
        driver = webdriver.Remote(f"http://localhost:{appium_port}",
                                  options=options)
        wait = WebDriverWait(driver, 20)
        result.status = "running"

        # 1. Launch / land on registration screen
        if not driver.current_activity:
            driver.start_activity(package, activity)
        result.steps.append({"step": "launch", "status": "ok"})

        # 2. Fill form fields
        _tap_element(driver, wait, "first_name", profile["first"])
        result.steps.append({"step": "first_name", "status": "ok"})
        _tap_element(driver, wait, "last_name", profile["last"])
        result.steps.append({"step": "last_name", "status": "ok"})
        _tap_element(driver, wait, "email", profile["email"])
        result.steps.append({"step": "email", "status": "ok"})
        _tap_element(driver, wait, "password", profile["password"])
        result.steps.append({"step": "password", "status": "ok"})
        _tap_element(driver, wait, "phone", profile["phone"])
        result.steps.append({"step": "phone", "status": "ok"})
        _select_country(driver, wait, profile["country"])
        result.steps.append({"step": "country", "status": "ok"})

        # 3. Hide keyboard, submit
        driver.hide_keyboard()
        by, sel = _locator("submit")
        submit = wait.until(EC.element_to_be_clickable((by, sel)))
        submit.click()
        result.steps.append({"step": "submit", "status": "ok"})

        # 4. Assert success
        by, sel = _locator("success")
        wait.until(EC.presence_of_element_located((by, sel)))
        result.steps.append({"step": "assert_success", "status": "ok"})
        result.status = "pass"

    except Exception as e:
        # If the email already exists, retry once with a fresh identity.
        if _looks_like_duplicate_email(str(e)):
            print(f"[{port}] duplicate email for {profile['email']}, retrying "
                  f"with fresh identity")
            try:
                if driver:
                    driver.quit()
                fresh = generate_fake_profile(udid)
                fresh["id"] = profile["id"]  # keep same report id
                automate_registration(port, fresh, appium_port, apk_path,
                                      package, activity, result)
                return
            except Exception as e2:
                result.status = "fail"
                result.error = f"retry failed: {e2}"
                result.steps.append(
                    {"step": "error", "status": "fail", "msg": str(e2)})

        result.status = "fail"
        result.error = str(e)
        result.steps.append({"step": "error", "status": "fail", "msg": str(e)})
        # Grab a screenshot on failure for the QA report.
        try:
            if driver:
                os.makedirs("screenshots", exist_ok=True)
                driver.save_screenshot(
                    f"screenshots/{profile['id']}_{int(time.time())}.png")
                _dump_ui_hierarchy(driver, profile["id"])
        except Exception:
            pass
    finally:
        if driver:
            driver.quit()


# ---------------------------------------------------------------------------
# Worker
# ---------------------------------------------------------------------------
def worker(port: int, profile: Dict, appium_port: int, apk_path: str,
           package: str, activity: str, start_emulators: bool,
           results: List[TestResult]) -> None:
    result = TestResult(profile_id=profile["id"], device=f"emulator-{port}")
    results.append(result)
    t0 = time.time()

    try:
        if start_emulators:
            start_emulator(port)
            if not wait_for_boot(port):
                result.status = "skip"
                result.error = "boot timeout"
                return
        if not install_app(port, apk_path):
            result.status = "skip"
            result.error = "install failed"
            return

        automate_registration(port, profile, appium_port, apk_path,
                              package, activity, result)
    finally:
        result.duration = round(time.time() - t0, 2)
        if start_emulators:
            kill_emulator(port)


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
def write_profiles_file(count: int, ports: List[int], path: str) -> None:
    profiles = [generate_fake_profile(f"emulator-{ports[i % len(ports)]}")
                for i in range(count)]
    with open(path, "w") as f:
        json.dump(profiles, f, indent=2)
    print(f"wrote {count} profiles to {path}")


def main() -> None:
    ap = argparse.ArgumentParser(description="Android Emulator Farm QA tester")
    ap.add_argument("--profiles", default="profiles.json",
                    help="path to fake-profile JSON (default: profiles.json)")
    ap.add_argument("--ports", default=None,
                    help="comma-separated emulator ports "
                         "(default: %s)" % ",".join(map(str, DEFAULT_PORTS)))
    ap.add_argument("--appium-port", type=int, default=DEFAULT_APPIUM_PORT)
    ap.add_argument("--apk", default=DEFAULT_APK_PATH)
    ap.add_argument("--package", default=DEFAULT_PACKAGE)
    ap.add_argument("--activity", default=DEFAULT_ACTIVITY)
    ap.add_argument("--no-boot", action="store_true",
                    help="assume emulators are already running")
    ap.add_argument("--generate-profiles", type=int, default=0, metavar="N",
                    help="write N fresh fake profiles to --profiles and exit")
    args = ap.parse_args()

    ports = ([int(p) for p in args.ports.split(",")] if args.ports
             else DEFAULT_PORTS)

    if args.generate_profiles:
        write_profiles_file(args.generate_profiles, ports, args.profiles)
        return

    with open(args.profiles) as f:
        profiles = json.load(f)

    # Round-robin profiles across the emulator pool.
    threads = []
    results: List[TestResult] = []
    for i, profile in enumerate(profiles):
        port = ports[i % len(ports)]
        t = threading.Thread(
            target=worker,
            args=(port, profile, args.appium_port, args.apk,
                  args.package, args.activity, not args.no_boot, results),
            daemon=True,
        )
        threads.append(t)
        t.start()

    for t in threads:
        t.join()

    # Report
    print("\n=== QA FARM REPORT ===")
    passed = sum(1 for r in results if r.status == "pass")
    for r in results:
        mark = {"pass": "PASS", "fail": "FAIL", "skip": "SKIP",
                "running": "RUN", "pending": "WAIT"}[r.status]
        print(f"[{mark}] {r.profile_id} on {r.device} "
              f"({r.duration}s)" + (f" — {r.error}" if r.error else ""))
    print(f"\n{passed}/{len(results)} registrations passed")

    with open("qa_report.json", "w") as f:
        json.dump([r.to_dict() for r in results], f, indent=2)
    print("full results written to qa_report.json")


if __name__ == "__main__":
    main()