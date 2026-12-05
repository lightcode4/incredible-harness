// End-to-end proof: run Cyber Labs against the local vulnerable target with NO
// scope allowlist configured, and print what the oracles actually confirmed.
import { runCyberLab } from "../src/agent/cyber-labs.ts";

const report = await runCyberLab("http://127.0.0.1:4789", ["scan", "exploit"], {
  lhost: "10.0.0.5",
  timeoutMs: 8000,
  timingThresholdMs: 4000,
  timingSamples: 1,
});

console.log("target:", report.target.raw, "| module time:", report.durationMs + "ms");
console.log("\n--- VERIFICATION ---");
for (const v of report.verification ?? []) {
  console.log(`${v.confirmed ? "CONFIRMED" : "not confirmed"} [${v.kind}] oracle=${v.oracle}`);
  console.log(`   ${v.verdict}`);
  if (v.probe.response.bodyPreview) {
    console.log(`   observed: ${v.probe.response.bodyPreview.slice(0, 120).replace(/\n/g, " ")}`);
  }
}

console.log("\n--- PAYLOADS EMITTED ---");
for (const p of report.exploit ?? []) {
  console.log(`* ${p.kind} (${p.severity}) confirmed=${p.confirmed === true}`);
  if (p.evidence) console.log(`   evidence: ${String(p.evidence).slice(0, 160).replace(/\n/g, " ")}`);
}

const confirmedCount = (report.verification ?? []).filter((v) => v.confirmed).length;
console.log(`\nSUMMARY: ${confirmedCount}/${(report.verification ?? []).length} confirmed, ${(report.exploit ?? []).length} payload kit(s)`);
