from __future__ import annotations

from dataclasses import dataclass, field
from typing import List, Dict, Optional, Any
from enum import Enum


class Severity(Enum):
    INFO = "info"
    LOW = "low"
    MEDIUM = "medium"
    HIGH = "high"
    CRITICAL = "critical"

    @property
    def rank(self) -> int:
        return {"info": 0, "low": 1, "medium": 2, "high": 3, "critical": 4}[self.value]


class FindingType(Enum):
    RECON = "recon"
    SCAN = "scan"
    VULN = "vulnerability"
    MISCONFIG = "misconfiguration"
    SECRET = "secret"
    INFO = "information"


@dataclass
class Evidence:
    request: str = ""
    response: str = ""
    extra: Dict[str, Any] = field(default_factory=dict)


@dataclass
class Target:
    host: str = ""
    port: int = 80
    protocol: str = "http"
    metadata: Dict[str, Any] = field(default_factory=dict)
    kind: str = "url"
    url: str = ""

    def __post_init__(self):
        if self.url and not self.host:
            from urllib.parse import urlparse
            p = urlparse(self.url)
            self.host = p.hostname or ""
            self.port = p.port or (443 if p.scheme == "https" else 80)
            self.protocol = p.scheme
        if not self.url and self.host:
            self.url = f"{self.protocol}://{self.host}:{self.port}"

@dataclass
class Finding:
    id: str
    type: FindingType
    severity: Severity
    title: str
    description: str
    target: Target
    evidence: Dict[str, Any] = field(default_factory=dict)
    remediation: Optional[str] = None
    references: List[str] = field(default_factory=list)

@dataclass
class ScanResult:
    target: Target
    findings: List[Finding] = field(default_factory=list)
    errors: List[str] = field(default_factory=list)
    duration_seconds: float = 0.0

@dataclass
class ScopeRule:
    pattern: str
    include: bool = True
    description: str = ""

@dataclass
class Scope:
    rules: List[ScopeRule] = field(default_factory=list)

    def matches(self, target: Target) -> bool:
        for rule in self.rules:
            if rule.pattern in target.host:
                return rule.include
        return False
