from __future__ import annotations

import hashlib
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

    @classmethod
    def from_rank(cls, rank: int) -> "Severity":
        """Inverse of `rank`; unknown ranks clamp to INFO rather than raising."""
        for member in cls:
            if member.rank == rank:
                return member
        return cls.INFO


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
    """One reported issue.

    Built the way modules build it: module/title/severity/target/description plus
    optional evidence, remediation, tags, cwe, confidence and cvss. ``target`` may
    be a URL string or a Target; it is normalised in ``__post_init__``. ``id`` and
    ``type`` are derived so every producer gets them for free, and both can still
    be passed explicitly.
    """

    module: str = "unknown"
    title: str = ""
    severity: Severity = Severity.INFO
    target: Target | str = ""
    description: str = ""
    evidence: Evidence | Dict[str, Any] | None = None
    remediation: str = ""
    references: List[str] = field(default_factory=list)
    tags: List[str] = field(default_factory=list)
    cwe: str = ""
    confidence: str = ""
    cvss: Optional[float] = None
    type: FindingType = FindingType.VULN
    id: str = ""

    def __post_init__(self) -> None:
        if isinstance(self.target, str):
            self.target = Target(url=self.target) if self.target else Target()
        if not self.references and self.cwe:
            self.references = [f"https://cwe.mitre.org/data/definitions/{self.cwe.split('-')[-1]}.html"]
        if not self.id:
            seed = f"{self.module}|{self.title}|{self.target.url}|{self.severity.value}"
            self.id = hashlib.sha1(seed.encode("utf-8")).hexdigest()[:12]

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
