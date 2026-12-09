"""Nuclei template importer: safe YAML subset, own DSL parser, no eval()."""
from __future__ import annotations

import itertools
import json
import os
import re
from dataclasses import dataclass, field

from .models import Severity

try:
    import yaml
except ImportError:
    yaml = None


@dataclass
class MatchCondition:
    type: str  # status, word, regex
    words: list[str] = field(default_factory=list)
    regexes: list[str] = field(default_factory=list)
    status: list[int] = field(default_factory=list)
    part: str = "body"  # body, header, all, status
    condition: str = "or"  # and, or
    negative: bool = False

    def evaluate(self, resp) -> bool:
        haystack = resp.text if self.part == "body" else ("\n".join(f"{k}: {v}" for k, v in resp.headers.items()) if self.part == "header" else resp.dump())
        matched = False

        if self.type == "status":
            matched = resp.status in self.status
        elif self.type == "word":
            if self.condition == "and":
                matched = all(w in haystack for w in self.words)
            else:
                matched = any(w in haystack for w in self.words)
        elif self.type == "regex":
            compiled = [re.compile(rx, re.I) for rx in self.regexes]
            if self.condition == "and":
                matched = all(rx.search(haystack) for rx in compiled)
            else:
                matched = any(rx.search(haystack) for rx in compiled)

        return not matched if self.negative else matched


@dataclass
class NucleiRequest:
    method: str
    paths: list[str]
    headers: dict[str, str] = field(default_factory=dict)
    body: str = ""
    matchers: list[MatchCondition] = field(default_factory=list)
    matchers_condition: str = "or"
    stop_at_first_match: bool = False

    def evaluate_response(self, resp) -> bool:
        if not self.matchers:
            return False
        results = [m.evaluate(resp) for m in self.matchers]
        if self.matchers_condition == "and":
            return all(results)
        return any(results)


@dataclass
class NucleiTemplate:
    id: str
    name: str
    author: str
    severity: Severity
    description: str
    tags: list[str]
    requests: list[NucleiRequest]
    stop_at_first_match: bool = False

    @classmethod
    def from_yaml_dict(cls, data: dict) -> NucleiTemplate:
        info = data.get("info", {})
        sev_str = str(info.get("severity", "info")).lower()
        try:
            severity = Severity(sev_str)
        except ValueError:
            severity = Severity.INFO

        reqs: list[NucleiRequest] = []
        raw_http = data.get("http") or data.get("requests") or []
        for r in raw_http:
            method = (r.get("method") or "GET").upper()
            paths = r.get("path") or ["{{BaseURL}}"]
            if isinstance(paths, str):
                paths = [paths]
            headers = dict(r.get("headers") or {})
            body = r.get("body") or ""

            matchers: list[MatchCondition] = []
            for m in r.get("matchers") or []:
                mtype = m.get("type", "word")
                mpart = m.get("part", "body")
                mcond = m.get("condition", "or")
                neg = bool(m.get("negative", False))
                words = m.get("words") or []
                regexes = m.get("regex") or []
                status = m.get("status") or []
                matchers.append(MatchCondition(
                    type=mtype, words=words, regexes=regexes, status=status,
                    part=mpart, condition=mcond, negative=neg,
                ))

            reqs.append(NucleiRequest(
                method=method,
                paths=paths,
                headers=headers,
                body=body,
                matchers=matchers,
                matchers_condition=r.get("matchers-condition", "or"),
                stop_at_first_match=bool(r.get("stop-at-first-match", False)),
            ))

        return cls(
            id=data.get("id", "unknown"),
            name=info.get("name", data.get("id", "Unnamed")),
            author=info.get("author", "community"),
            severity=severity,
            description=info.get("description", ""),
            tags=[t.strip() for t in str(info.get("tags", "")).split(",") if t.strip()],
            requests=reqs,
            stop_at_first_match=bool(data.get("stop-at-first-match", False)),
        )


class NucleiLibrary:
    def __init__(self, dirs: list[str] | None = None) -> None:
        self.templates: dict[str, NucleiTemplate] = {}
        if dirs:
            for d in dirs:
                self.load_dir(d)

    def load_file(self, path: str) -> NucleiTemplate | None:
        if yaml is None:
            return None
        try:
            with open(path, encoding="utf-8") as f:
                data = yaml.safe_load(f)
            if not isinstance(data, dict) or "id" not in data:
                return None
            tmpl = NucleiTemplate.from_yaml_dict(data)
            self.templates[tmpl.id] = tmpl
            return tmpl
        except Exception:
            return None

    def load_dir(self, directory: str) -> int:
        count = 0
        if not os.path.exists(directory):
            return 0
        for root, _, files in os.walk(directory):
            for file in files:
                if file.endswith((".yaml", ".yml")):
                    if self.load_file(os.path.join(root, file)):
                        count += 1
        return count
