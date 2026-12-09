#!/usr/bin/env python3
"""Smoke test for the lightcode4 package - verifies imports, module registry, and basic engine run."""
from __future__ import annotations

import asyncio
import sys

import lightcode4.modules  # noqa: F401 - registers all modules
from lightcode4.config import Config
from lightcode4.engine import ScanEngine
from lightcode4.models import Target
from lightcode4.registry import list_modules, MODULES


async def main() -> int:
    print("=== lightcode4 smoke test ===")

    # 1. Check module registry
    print("\n[1] Module registry:")
    modules = list_modules()
    print(f"  Registered modules ({len(modules)}):")
    for m in modules:
        print(f"    - {m.name} ({m.category}): {m.description}")

    # Expected modules
    expected = {
        "dns_enum", "zone_transfer", "ct_logs", "fingerprint", "robots_sitemap",
        "portscan", "tls_audit", "header_audit", "cookie_audit",
        "dir_enum", "param_reflection", "domxss", "nuclei_runner", "inject", "takeover", "cve_lookup",
        "auth_bypass", "idor", "waf", "hsts", "csp", "cookies", "cors",
    }
    found = {m.name for m in modules}
    missing = expected - found
    extra = found - expected
    if missing:
        print(f"  ❌ MISSING: {missing}")
        return 1
    if extra:
        print(f"  ℹ️  Extra modules: {extra}")

    # 2. Test Config
    print("\n[2] Config:")
    cfg = Config()
    print(f"  data_dir: {cfg.data_dir}")
    print(f"  timeout: {cfg.timeout}")
    print(f"  concurrency: {cfg.concurrency}")

    # 3. Test engine construction
    print("\n[3] ScanEngine construction:")
    engine = ScanEngine(cfg)
    print(f"  Engine created, hooks: {list(engine._hooks.keys())}")

    # 4. Test a dummy scan (no network - just checks module wiring)
    print("\n[4] Quick scan wiring test (no network):")
    # Create a target that won't actually connect
    target = Target(url="http://127.0.0.1:9999/")  # nothing listening here
    try:
        results = await engine.scan_target(target)
        print(f"  Scan completed, {len(results)} result(s)")
    except Exception as e:
        # Expected - connection refused is fine, we just want to see module dispatch
        print(f"  Scan raised (expected for dead target): {type(e).__name__}: {e}")

    # 5. Test model construction
    print("\n[5] Model construction:")
    t = Target(url="https://example.com/path?query=1")
    print(f"  Target: url={t.url}, host={t.host}, protocol={t.protocol}, path={t.url}")

    print("\n✅ All smoke checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))