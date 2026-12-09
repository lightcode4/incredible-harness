"""Runtime configuration, built from CLI flags with safe defaults."""
from __future__ import annotations

import os
from dataclasses import dataclass, field

from .session import SessionConfig as AuthConfig

INTENSITY = {"passive": 0, "normal": 1, "aggressive": 2}


@dataclass
class Config:
    rps: float = 8.0
    concurrency: int = 8
    timeout: float = 12.0
    retries: int = 1
    verify_tls: bool = False
    proxy: str | None = None
    user_agent: str = "LightCode4/0.4 (+security-assessment)"
    intensity: str = "normal"
    allow_active: bool = False
    max_params: int = 25
    max_depth: int = 2
    follow_redirects: bool = False
    callback_url: str | None = None
    public_only: bool = True
    scope_allow: list[str] = field(default_factory=list)
    scope_deny: list[str] = field(default_factory=list)
    nvd_api_key: str | None = field(default_factory=lambda: os.environ.get("NVD_API_KEY"))
    data_dir: str = field(default_factory=lambda: os.path.join(os.path.dirname(__file__), "data"))
    auth: AuthConfig | None = None
    storage_state: str | None = None
    nuclei_templates: list = field(default_factory=list)
    only: list[str] = field(default_factory=list)

    @property
    def intensity_level(self) -> int:
        return INTENSITY.get(self.intensity, 1)

    def wordlist(self, name: str) -> list[str]:
        path = os.path.join(self.data_dir, name)
        if not os.path.exists(path):
            return []
        with open(path, encoding="utf-8") as fh:
            return [ln.strip() for ln in fh if ln.strip() and not ln.startswith("#")]


DEFAULT_CONFIG = Config()