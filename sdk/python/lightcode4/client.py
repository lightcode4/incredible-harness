from __future__ import annotations

import json
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, Iterator, List, Optional


class LightCodeError(RuntimeError):
    """Raised when a LightCode4 API endpoint returns an HTTP or application error."""

    def __init__(self, message: str, status: int = 0, payload: Any = None) -> None:
        super().__init__(message)
        self.status = status
        self.payload = payload


class LightCodeClient:
    """
    Zero-dependency Python client for a running LightCode4 instance.

    Connects to LightCode4's Mission Control, Chat (SSE), Artifacts & Inline Review,
    Autonomous Browser Verification, Hugging Face Hub, and Defensive Security APIs.
    """

    def __init__(
        self,
        base_url: str = "http://127.0.0.1:4310",
        timeout: float = 60.0,
        headers: Optional[Dict[str, str]] = None,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self.default_headers = dict(headers or {})

    def _request_json(
        self,
        method: str,
        path: str,
        body: Optional[Dict[str, Any]] = None,
        params: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        url = f"{self.base_url}{path}"
        if params:
            clean = {k: str(v) for k, v in params.items() if v is not None}
            if clean:
                url = f"{url}?{urllib.parse.urlencode(clean)}"
        req_headers = {"Accept": "application/json", **self.default_headers}
        data: Optional[bytes] = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            req_headers["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                raw = resp.read().decode("utf-8")
                return json.loads(raw) if raw.strip() else {}
        except urllib.error.HTTPError as exc:
            raw_err = exc.read().decode("utf-8", errors="replace")
            try:
                parsed = json.loads(raw_err)
                msg = parsed.get("error") or raw_err
            except Exception:
                parsed = raw_err
                msg = raw_err or f"HTTP {exc.code}"
            raise LightCodeError(f"{method} {path} failed ({exc.code}): {msg}", exc.code, parsed) from exc
        except urllib.error.URLError as exc:
            raise LightCodeError(f"Could not connect to LightCode4 at {self.base_url}: {exc.reason}") from exc

    # ── Chat (SSE Streaming & Sync) ───────────────────────────────────────────

    def stream_chat(
        self,
        prompt: str,
        *,
        provider: str = "mock",
        model: str = "",
        model_path: str = "",
        workspace_mode: str = "chat",
        session_id: Optional[str] = None,
        approval_mode: str = "readonly",
    ) -> Iterator[Dict[str, Any]]:
        """Stream parsed SSE event dicts from POST /api/chat."""
        payload: Dict[str, Any] = {
            "prompt": prompt,
            "provider": "gguf" if model_path else provider,
            "model": "" if model_path else model,
            "modelPath": model_path,
            "promptTools": bool(model_path),
            "workspaceMode": workspace_mode,
            "approvalMode": approval_mode,
        }
        if session_id:
            payload["sessionId"] = session_id
        data = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(
            f"{self.base_url}/api/chat",
            data=data,
            headers={"Content-Type": "application/json", "Accept": "text/event-stream", **self.default_headers},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                for raw_line in resp:
                    line = raw_line.decode("utf-8", errors="replace").strip()
                    if not line.startswith("data: "):
                        continue
                    try:
                        yield json.loads(line[6:])
                    except json.JSONDecodeError:
                        continue
        except urllib.error.HTTPError as exc:
            raise LightCodeError(f"POST /api/chat failed ({exc.code})", exc.code) from exc
        except urllib.error.URLError as exc:
            raise LightCodeError(f"Could not connect to LightCode4 at {self.base_url}: {exc.reason}") from exc

    def chat(
        self,
        prompt: str,
        *,
        provider: str = "mock",
        model: str = "",
        model_path: str = "",
        workspace_mode: str = "chat",
        session_id: Optional[str] = None,
        approval_mode: str = "readonly",
    ) -> str:
        """Send a chat prompt and return the assembled assistant reply text."""
        chunks: List[str] = []
        for ev in self.stream_chat(
            prompt,
            provider=provider,
            model=model,
            model_path=model_path,
            workspace_mode=workspace_mode,
            session_id=session_id,
            approval_mode=approval_mode,
        ):
            if ev.get("type") == "text_delta":
                chunks.append(str(ev.get("text", "")))
            elif ev.get("type") == "error":
                raise LightCodeError(str(ev.get("error", "Chat error")))
        return "".join(chunks).strip()

    # ── Mission Control (Async Multi-Agent & Multi-Workspace) ─────────────────

    def list_missions(self) -> Dict[str, Any]:
        return self._request_json("GET", "/api/missions")

    def launch_mission(
        self,
        goal: str,
        *,
        role: str = "custom",
        name: Optional[str] = None,
        workspace_dir: Optional[str] = None,
        worktree: bool = False,
        provider: Optional[str] = None,
        model: Optional[str] = None,
        model_path: Optional[str] = None,
        autonomy: str = "smart",
        max_turns: Optional[int] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {"goal": goal, "role": role, "autonomy": autonomy, "worktree": worktree}
        if name:
            body["name"] = name
        if workspace_dir:
            body["workspaceDir"] = workspace_dir
        if provider is not None:
            body["provider"] = provider
        if model is not None:
            body["model"] = model
        if model_path is not None:
            body["modelPath"] = model_path
        if max_turns is not None:
            body["maxTurns"] = max_turns
        res = self._request_json("POST", "/api/missions", body)
        if not res.get("ok"):
            raise LightCodeError(str(res.get("error", "Failed to launch mission")), payload=res)
        return res["mission"]

    def launch_squad(
        self,
        goal: str,
        *,
        roles: Optional[List[str]] = None,
        workspace_dir: Optional[str] = None,
        autonomy: str = "smart",
        provider: Optional[str] = None,
        model: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        body: Dict[str, Any] = {"goal": goal, "autonomy": autonomy}
        if roles:
            body["roles"] = roles
        if workspace_dir:
            body["workspaceDir"] = workspace_dir
        if provider is not None:
            body["provider"] = provider
        if model is not None:
            body["model"] = model
        res = self._request_json("POST", "/api/missions/squad", body)
        if not res.get("ok"):
            raise LightCodeError(str(res.get("error", "Failed to launch squad")), payload=res)
        return list(res.get("missions", []))

    def pause_mission(self, mission_id: str) -> Dict[str, Any]:
        return self._request_json("POST", f"/api/missions/{urllib.parse.quote(mission_id, safe='')}/pause")["mission"]

    def resume_mission(self, mission_id: str) -> Dict[str, Any]:
        return self._request_json("POST", f"/api/missions/{urllib.parse.quote(mission_id, safe='')}/resume")["mission"]

    def stop_mission(self, mission_id: str) -> Dict[str, Any]:
        return self._request_json("POST", f"/api/missions/{urllib.parse.quote(mission_id, safe='')}/stop")["mission"]

    def guide_mission(self, mission_id: str, note: str) -> Dict[str, Any]:
        return self._request_json(
            "POST",
            f"/api/missions/{urllib.parse.quote(mission_id, safe='')}/guidance",
            {"note": note},
        )["mission"]

    def delete_mission(self, mission_id: str) -> bool:
        res = self._request_json("DELETE", f"/api/missions/{urllib.parse.quote(mission_id, safe='')}")
        return bool(res.get("ok"))

    def wait_for_mission(
        self,
        mission_id: str,
        *,
        timeout: float = 60.0,
        poll_interval: float = 0.25,
    ) -> Dict[str, Any]:
        deadline = time.monotonic() + timeout
        terminal = {"completed", "failed", "stopped"}
        while time.monotonic() < deadline:
            data = self.list_missions()
            for m in data.get("missions", []):
                if m.get("id") == mission_id:
                    if m.get("status") in terminal:
                        return m
                    break
            time.sleep(poll_interval)
        raise LightCodeError(f"Timed out waiting for mission {mission_id} after {timeout}s")

    def set_role_model(
        self,
        role: str,
        *,
        provider: str,
        model: str = "",
        model_path: str = "",
        autonomy: str = "smart",
    ) -> Dict[str, Any]:
        return self._request_json(
            "POST",
            "/api/missions/roles",
            {"role": role, "provider": provider, "model": model, "modelPath": model_path, "autonomy": autonomy},
        )["roles"]

    # ── Artifacts & Inline Review Feedback ────────────────────────────────────

    def list_artifacts(self) -> List[Dict[str, Any]]:
        return list(self._request_json("GET", "/api/artifacts").get("artifacts", []))

    def create_artifact(
        self,
        title: str,
        kind: str,
        content: str,
        *,
        folder: Optional[str] = None,
        pinned: bool = False,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {"title": title, "kind": kind, "content": content, "pinned": pinned}
        if folder:
            body["folder"] = folder
        return self._request_json("POST", "/api/artifacts", body)["artifact"]

    def delete_artifact(self, artifact_id: str) -> bool:
        res = self._request_json("DELETE", f"/api/artifacts/{urllib.parse.quote(artifact_id, safe='')}")
        return bool(res.get("ok"))

    def comment_artifact(
        self,
        artifact_id: str,
        text: str,
        *,
        anchor: Optional[str] = None,
        author: str = "Python SDK",
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {"author": author, "text": text}
        if anchor:
            body["anchor"] = anchor
        return self._request_json(
            "POST",
            f"/api/artifacts/{urllib.parse.quote(artifact_id, safe='')}/comments",
            body,
        )["comment"]

    def resolve_comment(self, artifact_id: str, comment_id: str, resolved: bool = True) -> Dict[str, Any]:
        return self._request_json(
            "POST",
            f"/api/artifacts/{urllib.parse.quote(artifact_id, safe='')}/resolve-comment",
            {"commentId": comment_id, "resolved": resolved},
        )["comment"]

    def dispatch_artifact_feedback(
        self,
        artifact_id: str,
        *,
        target: str = "mission",
        role: str = "frontend",
        autonomy: str = "smart",
        provider: Optional[str] = None,
        model: Optional[str] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {"target": target, "role": role, "autonomy": autonomy}
        if provider is not None:
            body["provider"] = provider
        if model is not None:
            body["model"] = model
        return self._request_json(
            "POST",
            f"/api/artifacts/{urllib.parse.quote(artifact_id, safe='')}/feedback",
            body,
        )

    # ── Browser Verification, Models & Security ───────────────────────────────

    def verify_browser(
        self,
        *,
        url: Optional[str] = None,
        steps: Optional[List[Dict[str, Any]]] = None,
        record: bool = False,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {"record": record}
        if url:
            body["url"] = url
        if steps:
            body["steps"] = steps
        return self._request_json("POST", "/api/browser/verify", body)

    def browser_diagnostics(self) -> Dict[str, Any]:
        return self._request_json("GET", "/api/browser/diagnostics")

    def list_models(self) -> Dict[str, Any]:
        return self._request_json("GET", "/api/models")

    def search_huggingface(self, query: str = "", *, sort: str = "downloads", limit: int = 12) -> Dict[str, Any]:
        return self._request_json("GET", "/api/models/hf/search", params={"q": query, "sort": sort, "limit": limit})

    def list_huggingface_files(self, repo: str) -> Dict[str, Any]:
        return self._request_json("GET", "/api/models/hf/files", params={"repo": repo})

    def security_audit(self) -> Dict[str, Any]:
        return self._request_json("GET", "/api/security/audit")

    def security_scanners(self) -> List[Dict[str, Any]]:
        return list(self._request_json("GET", "/api/security/scanners").get("scanners", []))
