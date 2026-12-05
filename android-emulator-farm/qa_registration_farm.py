#!/usr/bin/env python3
"""
Android Emulator Farm — Registration Flow QA Runner
---------------------------------------------------
Drives a farm of Android emulators via Appium (UiAutomator2) to run the app's
registration flow against a list of synthetic JSON user profiles.

Highlights
----------
* Profile-driven: loads test identities from profiles.json (payloads).
* Emulator lifecycle: boots, waits for sys.boot_completed, installs the APK.
* Parallel workers: one thread per emulator port.
* Clear pass/fail verdicts per profile + a JSON report written to disk.
* Element interaction via WebDriverWait + UiAutomator2 locators.

Requirements
------------
    pip install appium-python-client selenium
    # plus an Appium server on APPIUM_PORT, and Android SDK tools on PATH.

Run
---
    python3 qa_registration_farm.py --profiles profiles.json --apk /opt/harness/apk/target.apk
"""

import argparse
import json
import os
import random
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

# --------------------------------------------------------------------------
# Imports (guard so `--help` / static inspection still works without Appium)
# --------------------------------------------------------------------------
try:
    from appium import webdriver
    from appium.options.android import UiAutomator2Options
    from selenium.webdriver.common.by import By
    from selenium.webdriver.support.ui import WebDriverWait
    from selenium.webdriver.support import expected_conditions as EC
except ImportError:  # pragma: no cover
    webdriver = None

# --------------------------------------------------------------------------
# Configuration (override via CLI args)
# --------------------------------------------------------------------------
DEFAULT_EMULATOR_PORTS = [5554, 5556, 5558]
DEFAULT_APPIUM_PORT = 4723
DEFAULT_APK_PATH = "/opt/harness/apk/target.apk"
DEFAULT_PACKAGE = "com.target.app"
BOOT_TIMEOUT_S = 180
ELEMENT_TIMEOUT_S = 15
POLL_INTERVAL_S = 5

# Bundle id of the test APK's launcher activity (adjust per app).
DEFAULT_ACTIVITY = ".MainActivity"

# --------------------------------------------------------------------------
# Element locators for the registration screen (adjust to your app).
# Keys map 1:1 to the JSON profile fields produced by `make_payload()`.
# --------------------------------------------------------------------------
LOCATORS = {
    "first_name": (By.ID, f"{DEFAULT_PACKAGE}:id/first_name_input"),
    "last_name":  (By.ID, f"{DEFAULT_PACKAGE}:id/last_name_input"),
    "email":      (By.ID, f"{DEFAULT_PACKAGE}:id/email_input"),
    "password":   (By.ID, f"{DEFAULT_PACKAGE}:id/password_input"),
    "submit":     (By.ID, f"{DEFAULT_PACKAGE}:id/register_button"),
}

FIRST_NAMES = ["James", "Michael", "Robert", "John"]
LAST_NAMES = ["Smith", "Johnson", "Williams", "Brown"]
EMAIL_DOMAINS = ["gmail.com", "yahoo.com", "outlook.com"]


# --------------------------------------------------------------------------
# Payload generation
# --------------------------------------------------------------------------
def make_payload(rng: random.Random) -> dict:
    """Produce one synthetic identity used as the registration payload."""
    first = rng.choice(FIRST_NAMES)
    last = rng.choice(LAST_NAMES)
    return {
        "first_name": first,
        "last_name": last,
        "email": (
            f"{first.lower()}.{last.lower()}"
            f"{rng.randint(100, 999)}@{rng.choice(EMAIL_DOMAINS)}"
        ),
        "password": f"Pass!{rng.randint(1000, 9999)}",
    }


def load_profiles(path: str, rng: random.Random) -> list[dict]:
    """Load profiles from JSON, or synthesize N if the file is absent."""
    if path and os.path.exists(path):
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, list) else data.get("profiles", [])
    count = int(path) if path and path.isdigit() else 3
    return [make_payload(rng) for _ in range(count)]


# --------------------------------------------------------------------------
# Emulator lifecycle helpers
# --------------------------------------------------------------------------
def adb(udid: str, *args) -> str:
    """Run an adb command against a specific emulator and return stdout."""
    proc = subprocess.run(
        ["adb", "-s", udid, *args],
        capture_output=True,
        text=True,
        timeout=120,
    )
    return proc.stdout.strip()


def start_emulator(port: int, avd_name: str | None = None) -> subprocess.Popen:
    avd = avd_name or f"Emulator_{port}"
    return subprocess.Popen(
        [
            "emulator",
            "-avd", avd,
            "-port", str(port),
            "-no-snapshot-load",
            "-no-audio",
            "-no-boot-anim",
            "-no-window",          # headless: fine for pure UI automation
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


def wait_for_boot(port: int, timeout: int = BOOT_TIMEOUT_S) -> bool:
    udid = f"emulator-{port}"
    start = time.time()
    while time.time() - start < timeout:
        out = adb(udid, "shell", "getprop", "sys.boot_completed")
        if out == "1":
            # Also wait for the package manager to be ready.
            if "error" not in adb(udid, "shell", "pm", "path", "android"):
                return True
        time.sleep(POLL_INTERVAL_S)
    return False


def install_app(port: int, apk: str) -> bool:
    udid = f"emulator-{port}"
    proc = subprocess.run(
        ["adb", "-s", udid, "install", "-r", apk],
        capture_output=True,
        text=True,
        timeout=300,
    )
    return "Success" in proc.stdout


def kill_emulator(port: int) -> None:
    udid = f"emulator-{port}"
    subprocess.run(["adb", "-s", udid, "emu", "kill"], capture_output=True, timeout=30)


# --------------------------------------------------------------------------
# Appium driver + element interaction
# --------------------------------------------------------------------------
def _build_options(udid: str, apk: str, package: str, activity: str):
    opts = UiAutomator2Options()
    opts.platform_name = "Android"
    opts.device_name = udid
    opts.udid = udid
    opts.app = apk
    opts.app_package = package
    opts.app_activity = activity
    opts.automation_name = "UiAutomator2"
    opts.no_reset = True
    opts.new_command_timeout = 180
    return opts


def _fill_field(driver, by, selector, value: str) -> None:
    wait = WebDriverWait(driver, ELEMENT_TIMEOUT_S)
    el = wait.until(EC.presence_of_element_located((by, selector)))
    el.clear()
    el.send_keys(value)


def run_registration(driver, payload: dict) -> None:
    """Drive the registration flow: fill every field from the payload, submit."""
    for field, (by, selector) in LOCATORS.items():
        if field == "submit":
            continue
        _fill_field(driver, by, selector, payload[field])

    # Submit and wait for navigation away from the registration screen.
    wait = WebDriverWait(driver, ELEMENT_TIMEOUT_S)
    submit = wait.until(EC.element_to_be_clickable(LOCATORS["submit"]))
    submit.click()

    # Generic success probe: the app id token disappears once we leave
    # the form (adjust to your app's post-registration screen marker).
    wait.until(EC.invisibility_of_element_located(LOCATORS["submit"]))
    time.sleep(2)


# --------------------------------------------------------------------------
# Per-emulator worker
# --------------------------------------------------------------------------
def worker(port: int, args, payload: dict, results: list, lock: threading.Lock):
    verdict = {"port": port, "payload": payload, "status": "skipped", "error": None}

    if not webdriver:
        verdict["error"] = "Appium client not installed (pip install appium-python-client)"
    else:
        udid = f"emulator-{port}"
        try:
            start_emulator(port)
            if not wait_for_boot(port, args.boot_timeout):
                raise TimeoutError(f"emulator {port} failed to boot")

            if not install_app(port, args.apk):
                raise RuntimeError(f"APK install failed on {port}")

            options = _build_options(udid, args.apk, args.package, args.activity)
            driver = webdriver.Remote(f"http://localhost:{args.appium_port}", options=options)
            try:
                run_registration(driver, payload)
                verdict["status"] = "passed"
            finally:
                driver.quit()
        except Exception as exc:  # pragma: no cover - failure path
            verdict["status"] = "failed"
            verdict["error"] = f"{type(exc).__name__}: {exc}"
        finally:
            kill_emulator(port)

    with lock:
        results.append(verdict)
    print(f"[{udid}] {verdict['status']}: {payload['email']}"
          + (f"  ({verdict['error']})" if verdict["error"] else ""))


# --------------------------------------------------------------------------
# Entry point
# --------------------------------------------------------------------------
def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--profiles", default=None,
                        help="JSON file of profiles, an int for synthetic N, or omit for 3.")
    parser.add_argument("--apk", default=DEFAULT_APK_PATH)
    parser.add_argument("--package", default=DEFAULT_PACKAGE)
    parser.add_argument("--activity", default=DEFAULT_ACTIVITY)
    parser.add_argument("--appium-port", type=int, default=DEFAULT_APPIUM_PORT)
    parser.add_argument("--ports", type=int, nargs="+", default=DEFAULT_EMULATOR_PORTS)
    parser.add_argument("--boot-timeout", type=int, default=BOOT_TIMEOUT_S)
    parser.add_argument("--seed", type=int, default=None)
    parser.add_argument("--report", default="qa_registration_report.json")
    args = parser.parse_args(argv)

    rng = random.Random(args.seed)
    profiles = load_profiles(args.profiles, rng)

    results: list[dict] = []
    lock = threading.Lock()

    print(f"Spinning up {len(profiles)} registration run(s) across {len(args.ports)} emulator(s)...")
    with ThreadPoolExecutor(max_workers=len(args.ports)) as pool:
        for i, payload in enumerate(profiles):
            port = args.ports[i % len(args.ports)]
            pool.submit(worker, port, args, payload, results, lock)

    # Report
    passed = sum(1 for r in results if r["status"] == "passed")
    failed = sum(1 for r in results if r["status"] == "failed")
    summary = {
        "total": len(results),
        "passed": passed,
        "failed": failed,
        "runs": results,
    }
    with open(args.report, "w", encoding="utf-8") as fh:
        json.dump(summary, fh, indent=2)
    print(f"\nDone: {passed}/{len(results)} passed, {failed} failed -> {args.report}")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())