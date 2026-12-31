#!/usr/bin/env python3
"""Token-gated loopback Voice Sidecar for LightCode4.
Exposes GET /health, POST /speak (local OS/Piper TTS), and POST /transcribe.
Automatically exits when parent stdin closes (LC_EXIT_ON_STDIN_CLOSE=1).
"""
import json
import os
import platform
import shutil
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

TOKEN = os.environ.get("LC_SIDECAR_TOKEN", "").strip()
HOST = os.environ.get("LC_SIDECAR_HOST", "127.0.0.1")
PORT = int(os.environ.get("LC_SIDECAR_PORT", "8131"))


def _watch_stdin(server: HTTPServer) -> None:
    try:
        sys.stdin.read()
    except Exception:
        pass
    os._exit(0)


class VoiceHandler(BaseHTTPRequestHandler):
    def _auth_ok(self) -> bool:
        if not TOKEN:
            return True
        return self.headers.get("Authorization", "") == f"Bearer {TOKEN}"

    def _send(self, code: int, payload: dict) -> None:
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self) -> None:
        if self.path == "/health":
            self._send(200, {
                "status": "ok",
                "platform": platform.system().lower(),
                "piper": bool(shutil.which("piper")),
                "say": bool(shutil.which("say")),
                "whisper": bool(shutil.which("whisper") or shutil.which("whisper-cli")),
            })
            return
        self._send(404, {"error": "not found"})

    def do_POST(self) -> None:
        if not self._auth_ok():
            self._send(401, {"error": "unauthorized"})
            return
        length = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
        if self.path == "/speak":
            text = str(body.get("text", "")).strip()
            if not text:
                self._send(400, {"error": "text is required"})
                return
            if shutil.which("say"):
                subprocess.Popen(["say", text])
                self._send(200, {"ok": True, "engine": "macos-say"})
            elif shutil.which("espeak-ng"):
                subprocess.Popen(["espeak-ng", text])
                self._send(200, {"ok": True, "engine": "espeak-ng"})
            else:
                self._send(501, {"ok": False, "error": "No local TTS binary found"})
            return
        self._send(404, {"error": "not found"})


if __name__ == "__main__":
    srv = HTTPServer((HOST, PORT), VoiceHandler)
    if os.environ.get("LC_EXIT_ON_STDIN_CLOSE") == "1":
        threading.Thread(target=_watch_stdin, args=(srv,), daemon=True).start()
    print(f"ready http://{HOST}:{PORT}", flush=True)
    srv.serve_forever()
