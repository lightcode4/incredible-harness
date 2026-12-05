#!/usr/bin/env python3
"""
Metasploit Assistant — RPC connector for msfrpc daemon. Lists modules,
executes aux/exploit modules, manages sessions, and parses results.

Called by the TypeScript bridge via `python3 scripts/cyber/metasploit_assist.py`.
Accepts JSON on stdin, returns JSON on stdout.

Requires: msfrpc running (msfrpcd -U user -P pass -a 127.0.0.1)
Optional: msgpack library for binary RPC, falls back to HTTP-REST
"""
import json
import sys
import os
import re
from datetime import datetime
from typing import Any

# ── Constants ──────────────────────────────────────────────────────

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 55553
DEFAULT_USER = "msf"
DEFAULT_PASS = "msf"

MODULE_TYPES = ["exploit", "auxiliary", "post", "payload", "encoder", "nop"]

TIMEOUT = 30


# ── Helpers ────────────────────────────────────────────────────────

def now_iso() -> str:
    return datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ")


def msfrpc_request(
    method: str,
    params: list[Any] | None = None,
    host: str = DEFAULT_HOST,
    port: int = DEFAULT_PORT,
    user: str = DEFAULT_USER,
    pwd: str = DEFAULT_PASS,
) -> dict:
    """Send a JSON-RPC call to msfrpc using HTTP."""
    import urllib.request
    import urllib.error

    token = f"{user}:{pwd}"

    body = json.dumps({
        "method": method,
        "params": params or [],
        "jsonrpc": "2.0",
        "id": 1,
    }).encode()

    url = f"http://{host}:{port}/api/"
    req = urllib.request.Request(
        url,
        data=body,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {token}",
        },
        method="POST",
    )

    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            data = json.loads(resp.read().decode())
        return data
    except Exception as e:
        return {"error": str(e), "result": None}


def test_connection(
    host: str = DEFAULT_HOST,
    port: int = DEFAULT_PORT,
    user: str = DEFAULT_USER,
    pwd: str = DEFAULT_PASS,
) -> dict:
    """Test connection to msfrpc daemon."""
    result = msfrpc_request("auth.login", [user, pwd], host, port, user, pwd)
    if result.get("result") is True:
        return {"ok": True, "message": "Connected to msfrpc"}
    elif result.get("result") is False:
        return {"ok": False, "message": "Authentication failed"}
    elif "error" in result:
        return {"ok": False, "message": f"Connection failed: {result['error']}"}
    return {"ok": False, "message": "Unknown response"}


def list_modules(
    module_type: str = "",
    host: str = DEFAULT_HOST,
    port: int = DEFAULT_PORT,
    user: str = DEFAULT_USER,
    pwd: str = DEFAULT_PASS,
    search: str = "",
) -> list[dict]:
    """List available Metasploit modules."""
    # Authenticate
    auth = msfrpc_request("auth.login", [user, pwd], host, port, user, pwd)
    if auth.get("result") is not True:
        return [{"error": "Authentication failed"}]

    modules: list[dict] = []

    if module_type and module_type not in MODULE_TYPES:
        module_type = ""

    types_to_check = [module_type] if module_type else MODULE_TYPES

    for mt in types_to_check:
        result = msfrpc_request(f"module.{mt}", host=host, port=port, user=user, pwd=pwd)
        mods = result.get("result", [])
        if isinstance(mods, list):
            for mod in mods:
                mod_name = mod if isinstance(mod, str) else mod.get("name", "")
                if search and search.lower() not in mod_name.lower():
                    continue
                modules.append({
                    "type": mt,
                    "name": mod_name,
                })

    return modules


def get_module_info(
    module_name: str,
    host: str = DEFAULT_HOST,
    port: int = DEFAULT_PORT,
    user: str = DEFAULT_USER,
    pwd: str = DEFAULT_PASS,
) -> dict:
    """Get detailed info about a specific module."""
    auth = msfrpc_request("auth.login", [user, pwd], host, port, user, pwd)
    if auth.get("result") is not True:
        return {"error": "Authentication failed"}

    info = msfrpc_request("module.info", [module_name], host, port, user, pwd)
    options = msfrpc_request("module.options", [module_name], host, port, user, pwd)

    return {
        "info": info.get("result", {}),
        "options": options.get("result", {}),
    }


def execute_module(
    module_name: str,
    options: dict[str, Any],
    action: str = "run",
    host: str = DEFAULT_HOST,
    port: int = DEFAULT_PORT,
    user: str = DEFAULT_USER,
    pwd: str = DEFAULT_PASS,
) -> dict:
    """Execute a Metasploit module with given options."""
    auth = msfrpc_request("auth.login", [user, pwd], host, port, user, pwd)
    if auth.get("result") is not True:
        return {"ok": False, "error": "Authentication failed"}

    # Set options
    for key, val in options.items():
        set_result = msfrpc_request("module.set", [module_name, key, val], host, port, user, pwd)
        if set_result.get("result") is not True:
            return {"ok": False, "error": f"Failed to set option {key}={val}: {set_result}"}

    # Execute
    exec_result = msfrpc_request(f"module.{action}", [module_name], host, port, user, pwd)

    # Get output
    job_id = exec_result.get("result")
    if isinstance(job_id, int) and job_id > 0:
        output = msfrpc_request("job.info", [job_id], host, port, user, pwd)
        return {
            "ok": True,
            "job_id": job_id,
            "result": exec_result.get("result"),
            "output": output.get("result", {}),
        }

    return {
        "ok": exec_result.get("result") is not None,
        "result": exec_result.get("result"),
        "error": exec_result.get("error", ""),
    }


def manage_session(
    session_id: str,
    action: str = "list",
    command: str = "",
    host: str = DEFAULT_HOST,
    port: int = DEFAULT_PORT,
    user: str = DEFAULT_USER,
    pwd: str = DEFAULT_PASS,
) -> dict:
    """List, interact with, or close Metasploit sessions."""
    auth = msfrpc_request("auth.login", [user, pwd], host, port, user, pwd)
    if auth.get("result") is not True:
        return {"ok": False, "error": "Authentication failed"}

    if action == "list":
        result = msfrpc_request("session.list", host=host, port=port, user=user, pwd=pwd)
        sessions = []
        if isinstance(result.get("result"), dict):
            for sid, sinfo in result["result"].items():
                sessions.append({
                    "id": sid,
                    "type": sinfo.get("type", "unknown"),
                    "target": sinfo.get("target_host", ""),
                    "port": sinfo.get("target_port", 0),
                    "platform": sinfo.get("platform", ""),
                    "via": sinfo.get("via_exploit", ""),
                    "username": sinfo.get("username", ""),
                    "opened_at": sinfo.get("opened_at", ""),
                })
        return {"ok": True, "sessions": sessions, "count": len(sessions)}

    elif action == "interact" and command:
        result = msfrpc_request("session.meterpreter_write", [session_id, command + "\n"], host, port, user, pwd)
        return {"ok": result.get("result") is not None, "result": result.get("result")}

    elif action == "stop":
        result = msfrpc_request("session.stop", [session_id], host, port, user, pwd)
        return {"ok": result.get("result") is True, "result": result.get("result")}

    elif action == "shell":
        result = msfrpc_request("session.meterpreter_write", [session_id, "shell\n"], host, port, user, pwd)
        return {"ok": result.get("result") is not None, "result": result.get("result")}

    return {"ok": False, "error": f"Unknown session action: {action}"}


# ── Action Router ──────────────────────────────────────────────────

def handle_action(action: str, data: dict) -> dict:
    host = data.get("host", DEFAULT_HOST)
    port = int(data.get("port", DEFAULT_PORT))
    user = data.get("user", DEFAULT_USER)
    pwd = data.get("pass", DEFAULT_PASS)

    if action == "test":
        return {"ok": True, "data": test_connection(host, port, user, pwd)}

    elif action == "list_modules":
        mtype = data.get("module_type", "")
        search = data.get("search", "")
        modules = list_modules(mtype, host, port, user, pwd, search)
        return {"ok": True, "data": modules, "count": len(modules)}

    elif action == "module_info":
        module_name = data.get("module_name", "")
        if not module_name:
            return {"ok": False, "error": "Missing 'module_name'"}
        return {"ok": True, "data": get_module_info(module_name, host, port, user, pwd)}

    elif action == "execute":
        module_name = data.get("module_name", "")
        options = data.get("options", {})
        exec_action = data.get("exec_action", "run")
        if not module_name:
            return {"ok": False, "error": "Missing 'module_name'"}
        return {"ok": True, "data": execute_module(module_name, options, exec_action, host, port, user, pwd)}

    elif action == "session":
        session_id = data.get("session_id", "")
        sess_action = data.get("session_action", "list")
        command = data.get("command", "")
        return {"ok": True, "data": manage_session(session_id, sess_action, command, host, port, user, pwd)}

    elif action == "search":
        query = data.get("query", "")
        if not query:
            return {"ok": False, "error": "Missing 'query'"}
        modules = list_modules("", host, port, user, pwd, query)
        return {"ok": True, "data": modules, "count": len(modules)}

    else:
        return {"ok": False, "error": f"Unknown action: {action}"}


if __name__ == "__main__":
    raw = sys.stdin.read()
    try:
        payload = json.loads(raw) if raw.strip() else {}
    except json.JSONDecodeError as e:
        print(json.dumps({"ok": False, "error": f"Invalid JSON input: {e}"}))
        sys.exit(1)

    action = payload.get("action", "")
    if not action:
        print(json.dumps({"ok": False, "error": "Missing 'action' field"}))
        sys.exit(1)

    result = handle_action(action, payload)
    print(json.dumps(result))