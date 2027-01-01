import argparse
import asyncio
import os
import sys
from typing import List, Optional

from .config import Config
from .engine import ScanEngine
from .models import Finding, ScanResult, Severity, Target
from .scope import ScopeManager
from .reporting import get_reporter


def scope_file() -> str:
    """Where `scope add` persists rules, so a later scan in another process sees them."""
    return os.path.join(Config().data_dir, "scope.txt")


def create_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="lightcode4-sec",
        description="LightCode4 Defensive Security & Analysis Framework",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
Examples:
  lightcode4-sec scan example.com
  lightcode4-sec scan 192.168.1.0/24 --ports 80,443,8080
  lightcode4-sec scan targets.txt --format json --output report.json
  lightcode4-sec modules list
  lightcode4-sec scope add "example.com" --include
  lightcode4-sec unrestricted --targets example.com --mode approval
  lightcode4-sec unrestricted --targets example.com --approve --code "print(target_host)"
        """
    )

    subparsers = parser.add_subparsers(dest="command", help="Available commands")

    scan_parser = subparsers.add_parser("scan", help="Scan targets")
    scan_parser.add_argument("targets", nargs="*", help="Target hosts (host or host:port)")
    scan_parser.add_argument("-f", "--file", help="File containing targets (one per line)")
    scan_parser.add_argument("-p", "--ports", help="Comma-separated port list")
    scan_parser.add_argument("--timeout", type=float, default=3.0, help="Port scan timeout")
    scan_parser.add_argument("--workers", type=int, default=10, help="Max concurrent workers")
    scan_parser.add_argument("--rate", type=float, help="Requests per second per host")
    scan_parser.add_argument("--intensity", choices=["passive", "normal", "aggressive"], default="normal")
    scan_parser.add_argument("--active", action="store_true", help="Allow active/offensive modules")
    scan_parser.add_argument("--only", action="append", help="Run only these modules")
    scan_parser.add_argument("--format", choices=["text", "json", "csv", "sarif"], default="text")
    scan_parser.add_argument("-o", "--output", help="Output file (default: stdout)")
    scan_parser.add_argument("--scope-file", help="Scope definition file")
    scan_parser.add_argument("--include", action="append", help="Include pattern for scope")
    scan_parser.add_argument("--exclude", action="append", help="Exclude pattern for scope")
    scan_parser.add_argument("--severity", choices=[s.value for s in Severity], help="Minimum severity to report")

    module_parser = subparsers.add_parser("modules", help="Manage modules")
    module_sub = module_parser.add_subparsers(dest="module_action")
    module_sub.add_parser("list", help="List available modules")

    scope_parser = subparsers.add_parser("scope", help="Manage scope rules")
    scope_sub = scope_parser.add_subparsers(dest="scope_action")
    scope_add = scope_sub.add_parser("add", help="Add scope rule")
    scope_add.add_argument("pattern", help="Pattern to match")
    scope_add.add_argument("--include", action="store_true", default=True, help="Include in scope")
    scope_add.add_argument("--exclude", action="store_false", dest="include", help="Exclude from scope")
    scope_add.add_argument("--desc", help="Description")
    scope_sub.add_parser("list", help="List scope rules")
    scope_sub.add_parser("clear", help="Clear all scope rules")
    scope_save = scope_sub.add_parser("save", help="Save scope to file")
    scope_save.add_argument("file", help="Output file")
    scope_load = scope_sub.add_parser("load", help="Load scope from file")
    scope_load.add_argument("file", help="Input file")

    config_parser = subparsers.add_parser("config", help="Show configuration")
    config_parser.add_argument("--show", action="store_true", help="Show current config")

    unrestricted_parser = subparsers.add_parser("unrestricted", help="Run in unrestricted mode")
    unrestricted_parser.add_argument("--enable", action="store_true", help="Enable unrestricted mode (default)")
    unrestricted_parser.add_argument("--disable", action="store_true", help="Disable unrestricted mode")
    unrestricted_parser.add_argument("--approval-required", action="store_true",
                                     help="Require explicit approval before unrestricted actions")
    unrestricted_parser.add_argument("--approval-timeout", type=float, help="Approval timeout in seconds")
    unrestricted_parser.add_argument("--approve", action="store_true",
                                     help="Grant the standing approval for this run")
    unrestricted_parser.add_argument("--scope-bypass", action="store_true", help="Bypass scope checks")
    unrestricted_parser.add_argument("--auth-bypass", action="store_true", help="Bypass authorization checks")
    unrestricted_parser.add_argument("--auto-download", action="store_true", help="Auto-download exploit tooling")
    unrestricted_parser.add_argument("--arbitrary-code", action="store_true", help="Allow arbitrary code execution")
    unrestricted_parser.add_argument("--code", help="Code handed to the unrestricted_executor module")
    unrestricted_parser.add_argument("--max-execution-time", type=float, help="Wall-clock budget in seconds")
    unrestricted_parser.add_argument("--only", action="append", help="Run only these modules")
    unrestricted_parser.add_argument("--targets", nargs="*", help="Targets to run against")
    unrestricted_parser.add_argument("--file", help="File containing targets")
    unrestricted_parser.add_argument("--format", choices=["text", "json", "csv", "sarif"], default="text")
    unrestricted_parser.add_argument("-o", "--output", help="Output file (default: stdout)")
    unrestricted_parser.add_argument("--mode", choices=["approval", "no-approval"], default="approval",
                                     help="Approval mode: approval or no-approval")

    return parser


def load_targets(args) -> List[str]:
    targets = list(args.targets or [])
    if args.file:
        try:
            with open(args.file) as f:
                targets.extend(line.strip() for line in f if line.strip() and not line.startswith("#"))
        except OSError as e:
            print(f"Error reading targets file: {e}", file=sys.stderr)
    return targets


def parse_ports(port_str: str) -> List[int]:
    ports = []
    for part in port_str.split(","):
        part = part.strip()
        if "-" in part:
            start, end = part.split("-")
            ports.extend(range(int(start), int(end) + 1))
        else:
            ports.append(int(part))
    return ports


def setup_scope(args) -> ScopeManager:
    """Persisted scope rules first, then whatever this invocation adds."""
    scope = ScopeManager()
    path = getattr(args, "scope_file", None) or scope_file()
    if os.path.exists(path):
        scope.load_from_file(path)
    for pattern in getattr(args, "include", None) or []:
        scope.add_rule(pattern, include=True)
    for pattern in getattr(args, "exclude", None) or []:
        scope.add_rule(pattern, include=False)
    return scope


def build_config(args) -> Config:
    cfg = Config()
    if getattr(args, "ports", None):
        cfg.default_ports = parse_ports(args.ports)  # type: ignore[attr-defined]
    if getattr(args, "timeout", None) is not None:
        cfg.timeout = args.timeout
    if getattr(args, "workers", None):
        cfg.concurrency = args.workers
    if getattr(args, "rate", None):
        cfg.rps = args.rate
    if getattr(args, "intensity", None):
        cfg.intensity = args.intensity
    if getattr(args, "active", False):
        cfg.allow_active = True
    if getattr(args, "only", None):
        cfg.only = list(args.only)
    cfg.format = getattr(args, "format", "text")
    return cfg


def to_scan_results(engine: ScanEngine, pairs) -> List[ScanResult]:
    """Engine returns (target, findings) pairs; reporters take ScanResult."""
    results = []
    claimed: set[int] = set()
    for target, findings in pairs:
        mine = [e for e in engine.errors if target.host and target.host in e]
        claimed.update(id(e) for e in mine)
        duration = engine.durations.get(f"{target.host}:{target.port}", 0.0)
        results.append(ScanResult(target=target, findings=list(findings), errors=mine,
                                  duration_seconds=round(duration, 2)))
    leftovers = [e for e in engine.errors if id(e) not in claimed]
    if leftovers and results:
        results[0].errors.extend(leftovers)
    return results


def write_report(args, results: List[ScanResult]) -> int:
    output = open(args.output, "w") if args.output else None
    try:
        reporter = get_reporter(args.format, output)
        if getattr(args, "severity", None):
            floor = Severity(args.severity).rank
            for result in results:
                result.findings = [f for f in result.findings if f.severity.rank >= floor]
        reporter.report(results)
    finally:
        if output:
            output.close()
    return sum(len(r.findings) for r in results)


def run_scan(args) -> int:
    targets = load_targets(args)
    if not targets:
        print("Error: No targets specified", file=sys.stderr)
        return 1

    cfg = build_config(args)
    engine = ScanEngine(cfg)
    engine.scope = setup_scope(args)

    pairs = asyncio.run(engine.scan_from_strings(targets))
    results = to_scan_results(engine, pairs)
    found = write_report(args, results)
    if engine.errors:
        for err in engine.errors:
            print(f"[error] {err}", file=sys.stderr)
    print(f"\n{found} finding(s) across {len(results)} target(s)", file=sys.stderr)
    return 0


def run_modules(args) -> int:
    from .registry import list_modules

    if args.module_action != "list":
        print("Unknown module action", file=sys.stderr)
        return 1
    modules = sorted(list_modules(), key=lambda m: (m.category, m.name))
    if not modules:
        print("No modules registered")
        return 0
    for m in modules:
        flags = ", ".join(
            [f for f in (m.category, m.intensity, "passive" if m.passive else "active", m.targets)]
        )
        print(f"  {m.name:<24} {m.description}  [{flags}]")
    return 0


def run_scope(args) -> int:
    path = scope_file()
    scope = ScopeManager()
    if os.path.exists(path):
        scope.load_from_file(path)

    if args.scope_action == "add":
        scope.add_rule(args.pattern, include=args.include, description=args.desc or "")
        scope.save_to_file(path)
        print(f"Added scope rule: {'include' if args.include else 'exclude'} {args.pattern}")
    elif args.scope_action == "list":
        if not scope.scope.rules:
            print(f"No scope rules (file: {path})")
        for rule in scope.scope.rules:
            print(f"  {'+' if rule.include else '-'} {rule.pattern} {rule.description}".rstrip())
    elif args.scope_action == "clear":
        scope.save_to_file(path)
        print(f"Scope cleared ({path})")
    elif args.scope_action == "save":
        scope.save_to_file(args.file)
        print(f"Scope saved to {args.file}")
    elif args.scope_action == "load":
        scope.load_from_file(args.file)
        scope.save_to_file(path)
        print(f"Scope loaded from {args.file} into {path}")
    else:
        print("Unknown scope action", file=sys.stderr)
        return 1
    return 0


def run_config(args) -> int:
    cfg = Config()
    print(f"rps: {cfg.rps}")
    print(f"concurrency: {cfg.concurrency}")
    print(f"timeout: {cfg.timeout}s")
    print(f"intensity: {cfg.intensity} (allow_active={cfg.allow_active})")
    print(f"verify_tls: {cfg.verify_tls}")
    print(f"data_dir: {cfg.data_dir}")
    print(f"scope: allow={cfg.scope_allow} deny={cfg.scope_deny} (file: {scope_file()})")
    print(f"unrestricted: enabled={cfg.unrestricted_enabled} "
          f"approval_required={cfg.unrestricted_approval_required} "
          f"scope_bypass={cfg.unrestricted_bypass_scope} "
          f"auth_bypass={cfg.unrestricted_bypass_authorization}")
    print(f"unrestricted tools: {len(cfg.unrestricted_exploit_tools)} configured")
    return 0


def run_unrestricted(args) -> int:
    """Run with scope/authorization bypass, the extra modules, and a real approval gate."""
    from .registry import UNRESTRICTED_MODULE_NAMES

    if args.disable:
        print("Unrestricted mode: disabled")
        return 0

    targets = load_targets(args)
    if not targets:
        print("No targets specified. Use --targets or --file.", file=sys.stderr)
        return 1

    cfg = Config()
    cfg.format = args.format
    cfg.unrestricted_enabled = True
    cfg.unrestricted_approval_required = (args.mode == "approval") or args.approval_required
    if args.approval_timeout:
        cfg.unrestricted_approval_timeout = args.approval_timeout
    if args.scope_bypass:
        cfg.unrestricted_bypass_scope = True
    if args.auth_bypass:
        cfg.unrestricted_bypass_authorization = True
    cfg.only = list(args.only or [])
    cfg.unrestricted_auto_download_exploits = bool(args.auto_download)
    cfg.unrestricted_allow_arbitrary_code = bool(args.arbitrary_code or args.code)
    cfg.unrestricted_code = args.code
    if args.max_execution_time:
        cfg.unrestricted_max_execution_time = args.max_execution_time

    engine = ScanEngine(cfg)
    engine.enable_unrestricted_mode(
        scope_bypass=cfg.unrestricted_bypass_scope,
        authorization_bypass=cfg.unrestricted_bypass_authorization,
        execution_time=cfg.unrestricted_max_execution_time,
    )
    if args.approve:
        engine.approve_actions(UNRESTRICTED_MODULE_NAMES)

    print("Unrestricted mode ENABLED")
    print(f"  scope bypass: {cfg.unrestricted_bypass_scope}")
    print(f"  authorization bypass: {cfg.unrestricted_bypass_authorization}")
    print(f"  approval required: {cfg.unrestricted_approval_required}"
          f"{' (granted for this run)' if args.approve else ''}")
    print(f"  approval timeout: {cfg.unrestricted_approval_timeout}s")
    print(f"  arbitrary code: {cfg.unrestricted_allow_arbitrary_code}")
    print(f"  auto-download tooling: {cfg.unrestricted_auto_download_exploits}")
    print(f"  modules: {', '.join(UNRESTRICTED_MODULE_NAMES)}")
    print(f"  targets: {targets}")

    pairs = asyncio.run(engine.scan_from_strings(targets))
    results = to_scan_results(engine, pairs)
    found = write_report(args, results)
    held = [e for e in engine.errors if "held for approval" in e]
    for err in engine.errors:
        print(f"[error] {err}", file=sys.stderr)
    print(f"\n{found} finding(s) across {len(results)} target(s)", file=sys.stderr)

    if held and found == 0 and not args.approve and cfg.unrestricted_approval_required:
        print("Nothing ran: unrestricted actions are held pending approval. "
              "Rerun with --approve.", file=sys.stderr)
        return 3
    return 0


def main() -> int:
    parser = create_parser()
    args = parser.parse_args()

    if not args.command:
        parser.print_help()
        return 1

    if args.command == "scan":
        return run_scan(args)
    elif args.command == "modules":
        return run_modules(args)
    elif args.command == "scope":
        return run_scope(args)
    elif args.command == "config":
        return run_config(args)
    elif args.command == "unrestricted":
        return run_unrestricted(args)

    print(f"Unknown command: {args.command}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
