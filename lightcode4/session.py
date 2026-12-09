"""Authenticated session state: cookies, headers, login flows, CSRF, persistence."""
from __future__ import annotations

import asyncio
import base64
import json
from dataclasses import dataclass, field
from urllib.parse import urlparse

import httpx


@dataclass
class SessionConfig:
    enabled: bool = False
    kind: str = "custom"  # "custom", "basic", "bearer", "cookie", "form"
    login_url: str = ""
    user_field: str = "username"
    pass_field: str = "password"
    username: str = ""
    password: str = ""
    token: str = ""
    headers: dict[str, str] = field(default_factory=dict)
    cookies: dict[str, str] = field(default_factory=dict)
    auto_relogin: bool = True
    csrf_header: str = "X-CSRF-Token"
    csrf_param: str = "csrf_token"
    save_path: str = ""
    load_path: str = ""

    @classmethod
    def from_dict(cls, data: dict) -> SessionConfig:
        if not data:
            return cls()
        return cls(
            enabled=data.get("enabled", True),
            kind=data.get("kind", "custom"),
            login_url=data.get("login_url", ""),
            user_field=data.get("user_field", "username"),
            pass_field=data.get("pass_field", "password"),
            username=data.get("username", ""),
            password=data.get("password", ""),
            token=data.get("token", ""),
            headers=dict(data.get("headers", {})),
            cookies=dict(data.get("cookies", {})),
            auto_relogin=data.get("auto_relogin", True),
            csrf_header=data.get("csrf_header", "X-CSRF-Token"),
            csrf_param=data.get("csrf_param", "csrf_token"),
            save_path=data.get("save_path", ""),
            load_path=data.get("load_path", ""),
        )


class SessionManager:
    def __init__(self, cfg: SessionConfig) -> None:
        self.cfg = cfg
        self.headers: dict[str, str] = dict(cfg.headers)
        self.jar = httpx.Cookies()
        for k, v in cfg.cookies.items():
            self.jar.set(k, v)
        self.csrf_token: str = ""

        if cfg.kind == "basic" and cfg.username:
            tok = base64.b64encode(f"{cfg.username}:{cfg.password}".encode()).decode()
            self.headers["Authorization"] = f"Basic {tok}"
        elif cfg.kind == "bearer" and cfg.token:
            self.headers["Authorization"] = f"Bearer {cfg.token}"

        if cfg.load_path:
            self.load(cfg.load_path)

    @property
    def is_active(self) -> bool:
        return self.cfg.enabled or bool(self.headers) or len(self.jar) > 0

    @property
    def can_relogin(self) -> bool:
        return bool(self.cfg.auto_relogin and self.cfg.login_url and self.cfg.username)

    def observe(self, status: int, cookies: httpx.Cookies, headers: httpx.Headers) -> None:
        for name, value in cookies.items():
            self.jar.set(name, value)
            if "csrf" in name.lower() or "xsrf" in name.lower():
                self.csrf_token = value

        for hk in ("x-csrf-token", "x-xsrf-token", "csrf-token"):
            if hk in headers:
                self.csrf_token = headers[hk]

    def csrf_headers(self) -> dict[str, str]:
        if self.csrf_token:
            return {self.cfg.csrf_header: self.csrf_token}
        return {}

    def csrf_body(self, data: dict | None) -> dict | None:
        if not self.csrf_token or data is None:
            return data
        out = dict(data)
        out.setdefault(self.cfg.csrf_param, self.csrf_token)
        return out

    async def prepare(self, net) -> dict[str, str]:
        if self.cfg.kind == "form" and self.can_relogin and len(self.jar) == 0:
            await self.login(net)
        return dict(self.headers)

    async def login(self, net) -> bool:
        if not self.cfg.login_url:
            return False
        payload = {
            self.cfg.user_field: self.cfg.username,
            self.cfg.pass_field: self.cfg.password,
        }
        resp = await net.post(self.cfg.login_url, data=payload, auth=False)
        if resp.status in (200, 201, 302, 303):
            if self.cfg.save_path:
                self.save(self.cfg.save_path)
            return True
        return False

    def save(self, path: str) -> None:
        data = {
            "headers": self.headers,
            "cookies": {k: v for k, v in self.jar.items()},
            "csrf_token": self.csrf_token,
        }
        with open(path, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)

    def load(self, path: str) -> None:
        try:
            with open(path, encoding="utf-8") as f:
                data = json.load(f)
            self.headers.update(data.get("headers", {}))
            for k, v in data.get("cookies", {}).items():
                self.jar.set(k, v)
            self.csrf_token = data.get("csrf_token", "")
        except FileNotFoundError:
            pass
