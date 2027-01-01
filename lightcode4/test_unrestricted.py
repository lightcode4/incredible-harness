#!/usr/bin/env python3
"""Behaviour tests for unrestricted mode.

These are the tests that fail when the wiring is fake: they register modules,
run a real scan against a local server, cross a scope boundary, and exercise the
approval switch in both positions. Attribute-existence checks are kept only where
an attribute is the whole contract.

Run: venv/bin/python -m lightcode4.test_unrestricted
"""
from __future__ import annotations

import asyncio
import http.server
import os
import socket
import subprocess
import sys
import threading
import tempfile

from lightcode4 import Config, ScanEngine
from lightcode4.agent import Agent, AuthorizationManager, CodeExecutor
from lightcode4.models import Finding, Severity, Target
from lightcode4 import registry


# --- a target that actually serves -------------------------------------------------

class _Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = b"<html><body><a href='/admin'>admin</a></body></html>"
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.send_header("Set-Cookie", "session=abc")
        self.send_header("Server", "TestSrv/9")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


def serve() -> tuple[str, http.server.HTTPServer]:
    srv = http.server.HTTPServer(("127.0.0.1", 0), _Handler)
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return f"http://127.0.0.1:{port}", srv


def dead_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


# --- tests -------------------------------------------------------------------------

def test_finding_contract():
    """Modules build Findings with module=/title=/target=<url string>; that must hold."""
    f = Finding(module="m", title="t", severity=Severity.HIGH, target="https://x.test/a",
                cwe="CWE-287", confidence="firm", description="d",
                evidence={"k": "v"}, tags=["a"])
    assert f.severity is Severity.HIGH
    assert f.target.host == "x.test", f.target
    assert f.type.value == "vulnerability", "type must be derived, not required as input"
    assert f.id and len(f.id) == 12, f.id
    print("ok  finding contract accepts module-style construction")


def test_registration():
    """register_unrestricted_modules is the wiring point: it must mutate MODULES, idempotently."""
    before = set(registry.MODULES)
    names = registry.register_unrestricted_modules()
    for name in registry.UNRESTRICTED_MODULE_NAMES:
        assert name in registry.MODULES, f"{name} not registered"
        assert registry.MODULES[name].run is not None
    assert names == list(registry.UNRESTRICTED_MODULE_NAMES), names
    again = registry.register_unrestricted_modules()
    assert again == names, "registration is not idempotent"
    assert not (set(registry.UNRESTRICTED_MODULE_NAMES) - before), "unexpected prior state"
    print("ok  unrestricted modules register once and stay registered")


def test_engine_enable_registers_and_keeps_approval():
    """Enabling unrestricted mode must register modules and must not silently drop approval."""
    cfg = Config()
    cfg.unrestricted_approval_required = True
    engine = ScanEngine(cfg)
    engine.enable_unrestricted_mode(scope_bypass=True, authorization_bypass=True)
    assert engine.is_unrestricted_mode()
    assert engine.is_scope_bypassed()
    assert set(registry.UNRESTRICTED_MODULE_NAMES) <= set(registry.MODULES)
    assert engine.authorization is not None
    assert engine.authorization.approval_required is True, \
        "authorization bypass flipped the approval gate off; they are separate switches"
    engine.disable_unrestricted_mode()
    assert not engine.is_unrestricted_mode()
    assert engine.authorization is None
    print("ok  engine enables, registers, and keeps approval separate from bypass")


def test_scan_produces_findings():
    url, srv = serve()
    try:
        cfg = Config()
        engine = ScanEngine(cfg)
        pairs = asyncio.run(engine.scan_from_strings([url]))
        findings = pairs[0][1]
        assert findings, f"no findings from a real server; errors={engine.errors}"
        assert all(isinstance(f, Finding) for f in findings)
        assert all(f.target.host == Target(url=url).host for f in findings), "findings lost their target"
        assert engine.durations, "no duration recorded per target"
        print(f"ok  scan of a live server returned {len(findings)} finding(s)")
    finally:
        srv.shutdown()


def test_scope_is_enforced_then_bypassed():
    """The same out-of-scope host: refused normally, attempted unrestricted."""
    port = dead_port()
    url = f"http://127.0.0.2:{port}"

    cfg = Config()
    engine = ScanEngine(cfg)
    engine.scope.add_rule(r"127\.0\.0\.1", include=True)
    pairs = asyncio.run(engine.scan_from_strings([url]))
    assert pairs[0][1] == [], "scope did not refuse an out-of-scope target"
    assert any("not in scope" in e for e in engine.errors), engine.errors

    cfg2 = Config()
    cfg2.only = ["header_audit"]
    engine2 = ScanEngine(cfg2)
    engine2.scope.add_rule(r"127\.0\.0\.1", include=True)
    engine2.enable_unrestricted_mode(scope_bypass=True)
    asyncio.run(engine2.scan_from_strings([url]))
    assert not any("not in scope" in e for e in engine2.errors), \
        f"scope bypass did not bypass: {engine2.errors}"
    print("ok  scope refuses out-of-scope, unrestricted bypasses it")


def test_approval_gate_both_positions():
    """Approval mode holds the action; --approve (a granted action) lets it through."""
    url, srv = serve()
    try:
        def run(code: str, approve: bool, approval_required: bool):
            cfg = Config()
            cfg.only = ["unrestricted_executor"]
            cfg.unrestricted_code = code
            cfg.unrestricted_allow_arbitrary_code = True
            cfg.unrestricted_approval_required = approval_required
            engine = ScanEngine(cfg)
            engine.enable_unrestricted_mode(scope_bypass=True, authorization_bypass=True)
            if approve:
                engine.approve_actions(registry.UNRESTRICTED_MODULE_NAMES)
            pairs = asyncio.run(engine.scan_from_strings([url]))
            return engine, pairs[0][1]

        engine, findings = run("print('one')", approve=False, approval_required=True)
        assert findings == [], "an unapproved action ran"
        assert any("held for approval" in e for e in engine.errors), engine.errors

        engine, findings = run("print('two')", approve=True, approval_required=True)
        assert findings, f"approved action did not run; errors={engine.errors}"
        assert "two" in findings[0].description, findings[0].description

        engine, findings = run("print('three')", approve=False, approval_required=False)
        assert findings, f"no-approval mode still held the action; errors={engine.errors}"
        print("ok  approval holds, approval grant runs, no-approval runs")
    finally:
        srv.shutdown()


def test_executor_runs_statements_with_builtins():
    """The executor must run statements, see target context, and return stdout."""
    cfg = Config()
    ex = CodeExecutor(cfg)
    ok, result, output, errors = ex.execute_with_context(
        "print('hello', target_host)\nresult = 2 + 2",
        Target(url="http://127.0.0.1:9"),
        {"module": "test"},
    )
    assert ok, errors
    assert "hello 127.0.0.1" in output, output
    assert result == 4, result
    import json
    parsed = json.loads(output)
    assert parsed["context"]["target"]["host"] == "127.0.0.1", parsed["context"]
    print("ok  executor runs statements, captures stdout, serialises context")


def test_cli_smoke():
    """Every subcommand must exit without a traceback."""
    base = [sys.executable, "-m", "lightcode4.cli"]
    with tempfile.TemporaryDirectory() as tmp:
        target = os.path.join(tmp, "t.txt")
        open(target, "w").write("127.0.0.1:9\n")
        cases = [
            (["modules", "list"], 0),
            (["config", "--show"], 0),
            (["scope", "list"], 0),
            (["scan", "--file", target, "--format", "json"], 0),
            (["unrestricted", "--file", target, "--mode", "approval",
              "--only", "unrestricted_executor", "--code", "print(1)"], 3),
        ]
        for argv, expected in cases:
            proc = subprocess.run(base + argv, capture_output=True, text=True, timeout=120)
            assert "Traceback" not in proc.stderr, f"{argv} raised:\n{proc.stderr[-800:]}"
            assert proc.returncode == expected, \
                f"{argv} exited {proc.returncode}, expected {expected}\n{proc.stderr[-600:]}"
    print(f"ok  {len(cases)} CLI subcommand(s) exit clean with the expected codes")


def main() -> int:
    tests = [v for k, v in sorted(globals().items()) if k.startswith("test_")]
    failures = 0
    for fn in tests:
        try:
            fn()
        except AssertionError as e:
            failures += 1
            print(f"FAIL {fn.__name__}: {e}")
        except Exception as e:  # noqa: BLE001 - report, do not hide
            failures += 1
            print(f"ERROR {fn.__name__}: {type(e).__name__}: {e}")
    print(f"\n{len(tests) - failures} passed, {failures} failed of {len(tests)}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
