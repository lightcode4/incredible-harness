"""Tests for the session layer, the Nuclei importer, and DOM-XSS wiring."""
from __future__ import annotations

import asyncio
import json
import threading
from http.server import HTTPServer, BaseHTTPRequestHandler

import pytest

from lightcode4.config import Config
from lightcode4.engine import ScanEngine
from lightcode4.models import Target
from lightcode4.nuclei import NucleiLibrary
from lightcode4.session import SessionConfig, SessionManager


class TestHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/login":
            self.send_response(200)
            self.send_header("Set-Cookie", "session_id=secret123; Path=/")
            self.end_headers()
            self.wfile.write(b"OK")
        elif self.path == "/dom":
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.end_headers()
            self.wfile.write(b"<script>const p = new URLSearchParams(location.search); document.body.innerHTML = p.get('param');</script>")
        elif self.path == "/secret":
            cookie = self.headers.get("Cookie", "")
            if "session_id=secret123" in cookie:
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"FLAG{secret_admin}")
            else:
                self.send_response(401)
                self.end_headers()
                self.wfile.write(b"Unauthorized")
        else:
            self.send_response(404)
            self.end_headers()

    def do_POST(self):
        if self.path == "/api/login":
            self.send_response(200)
            self.send_header("Set-Cookie", "auth_token=token_xyz; Path=/")
            self.end_headers()
            self.wfile.write(json.dumps({"status": "ok"}).encode())
        else:
            self.send_response(404)
            self.end_headers()

    def log_message(self, format, *args):
        pass


@pytest.fixture(scope="module")
def test_server():
    server = HTTPServer(("127.0.0.1", 0), TestHandler)
    port = server.server_port
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{port}"
    server.shutdown()


@pytest.mark.asyncio
async def test_session_manager(test_server):
    cfg = SessionConfig(
        enabled=True,
        kind="form",
        login_url=f"{test_server}/api/login",
        username="admin",
        password="password",
    )
    mgr = SessionManager(cfg)
    assert mgr.is_active is True

    cfg_basic = SessionConfig(enabled=True, kind="basic", username="foo", password="bar")
    mgr_basic = SessionManager(cfg_basic)
    assert "Authorization" in mgr_basic.headers
    assert mgr_basic.headers["Authorization"].startswith("Basic ")


@pytest.mark.asyncio
async def test_nuclei_importer(tmp_path):
    yaml_content = """
id: test-exposed-git
info:
  name: Exposed .git/config
  author: lightcode4
  severity: high
  tags: config,git
http:
  - method: GET
    path:
      - "{{BaseURL}}/.git/config"
    matchers:
      - type: word
        words:
          - "[core]"
        part: body
"""
    f = tmp_path / "test.yaml"
    f.write_text(yaml_content, encoding="utf-8")

    lib = NucleiLibrary([str(tmp_path)])
    assert "test-exposed-git" in lib.templates
    tmpl = lib.templates["test-exposed-git"]
    assert tmpl.name == "Exposed .git/config"
    assert tmpl.severity.value == "high"
    assert len(tmpl.requests) == 1
    assert tmpl.requests[0].matchers[0].words == ["[core]"]


@pytest.mark.asyncio
async def test_engine_execution(test_server):
    config = Config()
    engine = ScanEngine(config)
    results = await engine.scan_from_strings([f"{test_server}/secret"])
    assert len(results) > 0
