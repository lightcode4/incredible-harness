import json
import csv
import logging
import sys
from typing import List, Dict, Any, Optional, TextIO
from datetime import datetime
from dataclasses import asdict

from .models import Finding, ScanResult, Severity, FindingType, Target

logger = logging.getLogger(__name__)

def finding_to_dict(finding: Finding) -> Dict[str, Any]:
    """Convert a Finding to a dictionary."""
    d = asdict(finding)
    d['type'] = finding.type.value
    d['severity'] = finding.severity.value
    d['target'] = asdict(finding.target)
    return d

def scan_result_to_dict(result: ScanResult) -> Dict[str, Any]:
    """Convert a ScanResult to a dictionary."""
    return {
        "target": asdict(result.target),
        "findings": [finding_to_dict(f) for f in result.findings],
        "errors": result.errors,
        "duration_seconds": result.duration_seconds,
    }

class Reporter:
    """Base reporter class."""

    def __init__(self, output: Optional[TextIO] = None):
        self.output = output

    def write(self, content: str):
        if self.output:
            self.output.write(content)
        else:
            print(content)

    def report(self, results: List[ScanResult]):
        raise NotImplementedError

class JSONReporter(Reporter):
    """JSON format reporter."""

    def report(self, results: List[ScanResult]):
        data = {
            "generated_at": datetime.utcnow().isoformat() + "Z",
            "total_targets": len(results),
            "total_findings": sum(len(r.findings) for r in results),
            "results": [scan_result_to_dict(r) for r in results],
        }
        self.write(json.dumps(data, indent=2))

class CSVReporter(Reporter):
    """CSV format reporter."""

    def report(self, results: List[ScanResult]):
        writer = csv.writer(self.output or sys.stdout)
        writer.writerow([
            "target_host", "target_port", "target_protocol",
            "finding_id", "finding_type", "severity", "title",
            "description", "remediation", "references"
        ])
        for result in results:
            target = result.target
            for finding in result.findings:
                writer.writerow([
                    target.host, target.port, target.protocol,
                    finding.id, finding.type.value, finding.severity.value,
                    finding.title, finding.description,
                    finding.remediation or "",
                    "; ".join(finding.references),
                ])

class TextReporter(Reporter):
    """Human-readable text reporter."""

    SEVERITY_COLORS = {
        Severity.CRITICAL: "\033[91m",  # Red
        Severity.HIGH: "\033[93m",      # Yellow
        Severity.MEDIUM: "\033[94m",    # Blue
        Severity.LOW: "\033[92m",       # Green
        Severity.INFO: "\033[96m",      # Cyan
    }
    RESET = "\033[0m"

    def report(self, results: List[ScanResult]):
        total_findings = sum(len(r.findings) for r in results)
        self.write(f"\n=== Scan Report ===")
        self.write(f"Targets scanned: {len(results)}")
        self.write(f"Total findings: {total_findings}")
        self.write(f"Generated: {datetime.utcnow().isoformat()}Z")
        self.write("=" * 40 + "\n")

        for result in results:
            self.write(f"\nTarget: {result.target.host}:{result.target.port} ({result.target.protocol})")
            self.write(f"Duration: {result.duration_seconds:.2f}s")
            self.write(f"Findings: {len(result.findings)}")
            if result.errors:
                self.write(f"Errors: {', '.join(result.errors)}")

            for finding in result.findings:
                color = self.SEVERITY_COLORS.get(finding.severity, "")
                self.write(f"  [{color}{finding.severity.value.upper()}{self.RESET}] "
                          f"{finding.title} ({finding.type.value})")
                self.write(f"      {finding.description}")
                if finding.remediation:
                    self.write(f"      Remediation: {finding.remediation}")

        self.write("\n=== End Report ===\n")

class SARIFReporter(Reporter):
    """SARIF format reporter for IDE integration."""

    def report(self, results: List[ScanResult]):
        sarif = {
            "version": "2.1.0",
            "$schema": "https://json.schemastore.org/sarif-2.1.0.json",
            "runs": [{
                "tool": {
                    "driver": {
                        "name": "LightCode4",
                        "version": "1.0.0",
                        "informationUri": "https://github.com/lightcode4/lightcode4",
                    }
                },
                "results": [],
            }]
        }

        for result in results:
            for finding in result.findings:
                level = self._severity_to_sarif(finding.severity)
                sarif["runs"][0]["results"].append({
                    "ruleId": finding.id,
                    "level": level,
                    "message": {"text": finding.description},
                    "locations": [{
                        "physicalLocation": {
                            "artifactLocation": {
                                "uri": f"{result.target.protocol}://{result.target.host}:{result.target.port}",
                            }
                        }
                    }],
                    "properties": {
                        "type": finding.type.value,
                        "remediation": finding.remediation,
                        "references": finding.references,
                    }
                })

        self.write(json.dumps(sarif, indent=2))

    def _severity_to_sarif(self, severity: Severity) -> str:
        mapping = {
            Severity.CRITICAL: "error",
            Severity.HIGH: "error",
            Severity.MEDIUM: "warning",
            Severity.LOW: "note",
            Severity.INFO: "note",
        }
        return mapping.get(severity, "note")

def get_reporter(format: str, output: Optional[TextIO] = None) -> Reporter:
    """Get a reporter instance by format name."""
    reporters = {
        "json": JSONReporter,
        "csv": CSVReporter,
        "text": TextReporter,
        "sarif": SARIFReporter,
    }
    reporter_class = reporters.get(format.lower())
    if not reporter_class:
        raise ValueError(f"Unknown report format: {format}")
    return reporter_class(output)
