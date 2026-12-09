import re
from typing import List, Optional
from .models import Scope, ScopeRule, Target

class ScopeManager:
    def __init__(self, scope: Optional[Scope] = None):
        self.scope = scope or Scope()
        self._compiled_patterns: List[tuple] = []
        self._compile_rules()

    def _compile_rules(self):
        self._compiled_patterns = []
        for rule in self.scope.rules:
            try:
                pattern = re.compile(rule.pattern)
                self._compiled_patterns.append((pattern, rule.include))
            except re.error:
                continue

    def add_rule(self, pattern: str, include: bool = True, description: str = ""):
        rule = ScopeRule(pattern=pattern, include=include, description=description)
        self.scope.rules.append(rule)
        try:
            compiled = re.compile(pattern)
            self._compiled_patterns.append((compiled, include))
        except re.error:
            pass

    def remove_rule(self, pattern: str):
        self.scope.rules = [r for r in self.scope.rules if r.pattern != pattern]
        self._compiled_patterns = [(p, i) for p, i in self._compiled_patterns if p.pattern != pattern]

    def is_in_scope(self, target: Target) -> bool:
        host = target.host
        for pattern, include in self._compiled_patterns:
            if pattern.search(host):
                return include
        return True if not self._compiled_patterns else False

    def filter_targets(self, targets: List[Target]) -> List[Target]:
        return [t for t in targets if self.is_in_scope(t)]

    def load_from_file(self, path: str):
        with open(path, 'r') as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith('#'):
                    continue
                parts = line.split(' ', 1)
                pattern = parts[0]
                include = not pattern.startswith('!')
                if pattern.startswith('!'):
                    pattern = pattern[1:]
                desc = parts[1] if len(parts) > 1 else ""
                self.add_rule(pattern, include, desc)

    def save_to_file(self, path: str):
        with open(path, 'w') as f:
            for rule in self.scope.rules:
                prefix = "" if rule.include else "!"
                f.write(f"{prefix}{rule.pattern}")
                if rule.description:
                    f.write(f" {rule.description}")
                f.write("\n")

DEFAULT_SCOPE = ScopeManager()
