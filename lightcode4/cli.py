import argparse
import asyncio
import sys
import os
from typing import List, Optional

from .config import Config, DEFAULT_CONFIG
from .engine import ScanEngine
from .models import Target, Severity, FindingType
from .scope import ScopeManager
from .ratelimit import RateLimiter, RateLimitConfig
from .reporting import get_reporter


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
        """
    )

    subparsers = parser.add_subparsers(dest="command", help="Available commands")

    # Scan command
    scan_parser = subparsers.add_parser("scan", help="Scan targets")
    scan_parser.add_argument("targets", nargs="*", help="Target hosts (host or host:port)")
    scan_parser.add_argument("-f", "--file", help="File containing targets (one per line)")
    scan_parser.add_argument("-p", "--ports", help="Comma-separated port list")
    scan_parser.add_argument("--timeout", type=float, default=3.0, help="Port scan timeout")
    scan_parser.add_argument("--workers", type=int, default=10, help="Max concurrent workers")
    scan_parser.add_argument("--rate", type=float, help="Requests per second per host")
    scan_parser.add_argument("--format", choices=["text", "json", "csv", "sarif"], default="text")
    scan_parser.add_argument("-o", "--output", help="Output file (default: stdout)")
    scan_parser.add_argument("--scope-file", help="Scope definition file")
    scan_parser.add_argument("--include", action="append", help="Include pattern for scope")
    scan_parser.add_argument("--exclude", action="append", help="Exclude pattern for scope")
    scan_parser.add_argument("--severity", choices=[s.value for s in Severity], help="Minimum severity to report")

    # Module command
    module_parser = subparsers.add_parser("modules", help="Manage modules")
    module_sub = module_parser.add_subparsers(dest="module_action")
    module_sub.add_parser("list", help="List available modules")

    # Scope command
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

    # Config command
    config_parser = subparsers.add_parser("config", help="Show configuration")
    config_parser.add_argument("--show", action="store_true", help="Show current config")

    # Unrestricted mode command
    unrestricted_parser = subparsers.add_parser("unrestricted", help="Enable unrestricted mode")
    unrestricted_parser.add_argument("--enable", action="store_true", help="Enable unrestricted mode")
    unrestricted_parser.add_argument("--disable", action="store_true", help="Disable unrestricted mode")
    unrestricted_parser.add_argument("--approval-required", action="store_true", help="Require approval for actions")
    unrestricted_parser.add_argument("--approval-timeout", type=float, help="Approval timeout in seconds")
    unrestricted_parser.add_argument("--scope-bypass", action="store_true", help="Bypass scope checks")
    unrestricted_parser.add_argument("--auth-bypass", action="store_true", help="Bypass authorization checks")
    unrestricted_parser.add_argument("--auto-download", action="store_true", help="Auto-download exploit tooling")
    unrestricted_parser.add_argument("--arbitrary-code", action="store_true", help="Allow arbitrary code execution")
    unrestricted_parser.add_argument("--targets", nargs="*", help="Targets to attack")
    unrestricted_parser.add_argument("--file", help="File containing targets")
    unrestricted_parser.add_argument("--mode", choices=["approval", "no-approval"], default="no-approval", help="Approval mode: approval or no-approval")

    return parser

def load_targets(args) -> List[str]:
    targets = list(args.targets)
    if args.file:
        with open(args.file, 'r') as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith('#'):
                    targets.append(line)
    return targets

def parse_ports(port_str: str) -> List[int]:
    ports = []
    for part in port_str.split(','):
        part = part.strip()
        if '-' in part:
            start, end = part.split('-')
            ports.extend(range(int(start), int(end) + 1))
        else:
            ports.append(int(part))
    return ports

def setup_scope(args) -> ScopeManager:
    scope = ScopeManager()
    if args.scope_file:
        scope.load_from_file(args.scope_file)
    if args.include:
        for pattern in args.include:
            scope.add_rule(pattern, include=True)
    if args.exclude:
        for pattern in args.exclude:
            scope.add_rule(pattern, include=False)
    return scope

def setup_rate_limiter(args) -> Optional[RateLimiter]:
    if args.rate:
        config = RateLimitConfig(requests_per_second=args.rate)
        return RateLimiter(config)
    return None

def run_scan(args) -> int:
    targets = load_targets(args)
    if not targets:
        print("Error: No targets specified", file=sys.stderr)
        return 1

    scope = setup_scope(args)
    rate_limiter = setup_rate_limiter(args)

    ports = parse_ports(args.ports) if args.ports else None

    engine_config = EngineConfig(
        max_workers=args.workers,
        port_scan_timeout=args.timeout,
        default_ports=ports or None,
        rate_limit=rate_limiter,
        scope_manager=scope,
    )
    engine = ScanEngine(engine_config)

    output = open(args.output, 'w') if args.output else sys.stdout
    reporter = get_reporter(args.format, output)

    try:
        results = engine.scan_from_strings(targets)
        if args.severity:
            min_severity = Severity(args.severity)
            severity_order = {Severity.INFO: 0, Severity.LOW: 1, Severity.MEDIUM: 2, Severity.HIGH: 3, Severity.CRITICAL: 4}
            for result in results:
                result.findings = [f for f in result.findings
                                 if severity_order[f.severity] >= severity_order[min_severity]]
        reporter.report(results)
    finally:
        if args.output:
            output.close()

    return 0

def run_modules(args) -> int:
    if args.module_action == "list":
        modules = DEFAULT_REGISTRY.list_modules()
        if not modules:
            print("No modules registered")
        else:
            for m in modules:
                print(f"  {m['name']}: {m['description']} (v{m['version']})")
        return 0
    print("Unknown module action", file=sys.stderr)
    return 1

def run_scope(args) -> int:
    scope = ScopeManager()
    if args.scope_action == "add":
        scope.add_rule(args.pattern, include=args.include, description=args.desc or "")
        print(f"Added scope rule: {'include' if args.include else 'exclude'} {args.pattern}")
    elif args.scope_action == "list":
        for rule in scope.scope.rules:
            print(f"  {'+' if rule.include else '-'} {rule.pattern} {rule.description}")
    elif args.scope_action == "clear":
        scope = ScopeManager()
        print("Scope cleared")
    elif args.scope_action == "save":
        scope.save_to_file(args.file)
        print(f"Scope saved to {args.file}")
    elif args.scope_action == "load":
        scope.load_from_file(args.file)
        print(f"Scope loaded from {args.file}")
    else:
        print("Unknown scope action", file=sys.stderr)
        return 1
    return 0

def run_config(args) -> int:
    config = load_config()
    print(f"Workspace: {config.workspace_dir}")
    print(f"Max depth: {config.max_depth}")
    print(f"Timeout: {config.timeout_seconds}s")
    print(f"Logging: {config.enable_logging} ({config.log_level})")
    return 0


def run_unrestricted(args) -> int:
    """Handle unrestricted mode CLI command."""
    from .config import Config, DEFAULT_CONFIG
    from .engine import ScanEngine
    from .agent import Agent
    from .agent.authorization import AuthorizationManager
    from .agent.executor import CodeExecutor
    from .exploit_tooling import ExploitToolingManager
    from .models import Target
    from .reporting import get_reporter
    
    cfg = DEFAULT_CONFIG
    
    # Parse unrestricted flags
    cfg.unrestricted_enabled = args.enable
    cfg.unrestricted_approval_required = args.approval_required
    cfg.unrestricted_approval_timeout = args.approval_timeout if args.approval_timeout else cfg.unrestricted_approval_timeout
    cfg.unrestricted_bypass_scope = args.scope_bypass
    cfg.unrestricted_bypass_authorization = args.auth_bypass
    cfg.unrestricted_auto_download_exploits = args.auto_download
    cfg.unrestricted_allow_arbitrary_code = args.arbitrary_code
    
    # Handle --mode flag for approval/no-approval switch
    if args.mode == "approval":
        cfg.unrestricted_approval_required = True
    elif args.mode == "no-approval":
        cfg.unrestricted_approval_required = False
    
    # Parse targets
    targets = args.targets if args.targets else []
    if args.file:
        try:
            with open(args.file) as f:
                targets.extend(line.strip() for line in f if line.strip())
        except Exception as e:
            print(f"Error reading targets file: {e}", file=sys.stderr)
    
    if not targets:
        print("No targets specified. Use --targets or --file.", file=sys.stderr)
        return 1
    
    # Initialize components
    engine = ScanEngine(cfg)
    agent = Agent(cfg)
    auth_mgr = AuthorizationManager(
        approval_required=cfg.unrestricted_approval_required,
        approval_timeout=cfg.unrestricted_approval_timeout,
        cfg=cfg,
    )
    executor = CodeExecutor(cfg)
    exploit_mgr = ExploitToolingManager(cfg)
    
    # Enable unrestricted mode
    engine.enable_unrestricted_mode(
        scope_bypass=cfg.unrestricted_bypass_scope,
        authorization_bypass=cfg.unrestricted_bypass_authorization,
    )
    
    # Set up agent with unrestricted components
    agent.authorization = auth_mgr
    agent.executor = executor
    agent.set_exploit_tools(cfg.unrestricted_exploit_tools)
    agent.set_exploit_repos(cfg.unrestricted_exploit_repos)
    
    # Auto-download exploit tooling
    if cfg.unrestricted_auto_download_exploits:
        print("Auto-downloading exploit tooling...")
        asyncio.run(exploit_mgr.download_all_tools())
    
    # Enable unrestricted mode on agent
    agent.enable_unrestricted()
    
    print(f"Unrestricted mode ENABLED")
    print(f"  Scope bypass: {cfg.unrestricted_bypass_scope}")
    print(f"  Authorization bypass: {cfg.unrestricted_bypass_authorization}")
    print(f"  Arbitrary code execution: {cfg.unrestricted_allow_arbitrary_code}")
    print(f"  Approval required: {cfg.unrestricted_approval_required}")
    print(f"  Approval timeout: {cfg.unrestricted_approval_timeout}s")
    print(f"  Targets: {targets}")
    print(f"  Exploit tools: {cfg.unrestricted_exploit_tools}")
    print(f"  Exploit repos: {cfg.unrestricted_exploit_repos}")
    
    # Run unrestricted scan
    print("\nStarting unrestricted scan...")
    try:
        results = asyncio.run(engine.scan_from_strings(targets))
        findings = []
        for target, target_findings in results:
            findings.extend(target_findings)
        
        print(f"\nScan complete. Found {len(findings)} findings.")
        
        # Report findings
        from .reporting import get_reporter
        reporter = get_reporter(cfg.format)
        reporter.report(findings)
        
        return 0
    except Exception as e:
        print(f"Error during unrestricted scan: {e}", file=sys.stderr)
        return 1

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
