import { register as registerSharing } from "./sharing.ts";
import { register as registerObservability } from "./observability.ts";
import { register as registerTeamHardening } from "./team.ts";
import { register as registerUpdates } from "./updates.ts";
import { register as registerProviderErrors } from "./provider-errors.ts";
import { register as registerSessionMeta } from "./session-meta.ts";
import { register as registerLanding } from "./landing.ts";
import { register as registerCrossChat } from "./cross-chat.ts";
import { register as registerDeepseekV4 } from "./deepseek-v4.ts";
import { register as registerComputerUse } from "./computer-use.ts";
import { register as registerCursorOverlay } from "./cursor-overlay.ts";
import { register as registerMultimodalPipeline } from "./multimodal-pipeline.ts";
import { register as registerDec2026Features } from "./dec2026-features.ts";
import { register as registerResidentModels } from "./resident-models.ts";
import { register as registerGgufMetadata } from "./gguf-metadata.ts";
import { register as registerGpuRuntime } from "./gpu-runtime.ts";
import { register as registerAppleSilicon } from "./apple-silicon.ts";
import { register as registerSkillRetrieval } from "./skill-retrieval.ts";
import { register as registerLocalOpenAIShim } from "./local-openai-shim.ts";
import { register as registerToolchain } from "./toolchain.ts";
import { register as registerSecurityRuntime } from "./security-runtime.ts";
import { register as registerSecurityBridge } from "./security-bridge.ts";
import { register as registerBreakGlass } from "./break-glass.ts";
import { register as registerLinuxSandbox } from "./linux-sandbox.ts";
import { register as registerMacosSandbox } from "./macos-sandbox.ts";
import { register as registerAutonomy } from "./autonomy.ts";
import { register as registerAutonomyRoutes } from "./autonomy-routes.ts";
import { register as registerCommandApprovals } from "./command-approvals.ts";
import { register as registerFilesystemPolicy } from "./filesystem-policy.ts";
import { register as registerEgressPolicy } from "./egress-policy.ts";
import { register as registerPythonAgentAudit } from "./python-agent-audit.ts";
import { register as registerModules } from "./modules.ts";
import { register as registerLuParity } from "./lu-parity.ts";
import { register as registerEntryParity } from "./entry-parity.ts";
import { register as registerToolFloor } from "./tool-floor.ts";
import { register as registerToolLiveness } from "./tool-liveness.ts";
import { register as registerSubagentPermissions } from "./subagent-permissions.ts";
import { register as registerApprovalConsumption } from "./approval-consumption.ts";
import { register as registerProcessEgress } from "./process-egress.ts";
import { register as registerMcpEgress } from "./mcp-egress.ts";
import { register as registerDashboardGovernance } from "./dashboard-governance.ts";
import { register as registerGatewayAuth } from "./gateway-auth.ts";
import { register as registerRemoteAgentAuth } from "./remote-agent-auth.ts";
import { register as registerMediaGraph } from "./media-graph.ts";
import { register as registerComputerControlGuard } from "./computer-control-guard.ts";
import { register as registerQr } from "./qr.ts";
import { register as registerModelRecommend } from "./model-recommend.ts";
import { register as registerPersonas } from "./personas.ts";
import { register as registerMediaEdit } from "./media-edit.ts";
import { register as registerCharacters } from "./characters.ts";
import { register as registerPromptPack } from "./prompt-pack.ts";
import { register as registerMediaLanes } from "./media-lanes.ts";
import { register as registerMediaScene } from "./media-scene.ts";
import type { TestHarness } from "../../src/testing/harness.ts";

/**
 * Unit suites that have been carved out of the legacy `tests/run.ts` monolith.
 *
 * Each module exports `register(th)` and owns its imports, so a new suite is a new
 * file plus one line here — no edits to a 7k-line file, no merge conflicts.
 * `tests/run.ts` still holds the pre-2024 body of tests; migrate a `describe` block
 * out of it whenever you touch that area.
 */
export function registerUnitSuites(th: TestHarness): void {
  registerSharing(th);
  registerObservability(th);
  registerTeamHardening(th);
  registerUpdates(th);
  registerProviderErrors(th);
  registerSessionMeta(th);
  registerLanding(th);
  registerCrossChat(th);
  registerDeepseekV4(th);
  registerComputerUse(th);
  registerCursorOverlay(th);
  registerMultimodalPipeline(th);
  registerDec2026Features(th);
  registerResidentModels(th);
  registerGgufMetadata(th);
  registerGpuRuntime(th);
  registerAppleSilicon(th);
  registerSkillRetrieval(th);
  registerLocalOpenAIShim(th);
  registerToolchain(th);
  registerSecurityRuntime(th);
  registerSecurityBridge(th);
  registerBreakGlass(th);
  registerLinuxSandbox(th);
  registerMacosSandbox(th);
  registerAutonomy(th);
  registerAutonomyRoutes(th);
  registerCommandApprovals(th);
  registerFilesystemPolicy(th);
  registerEgressPolicy(th);
  registerLuParity(th);
  registerEntryParity(th);
  registerToolFloor(th);
  registerToolLiveness(th);
  registerSubagentPermissions(th);
  registerApprovalConsumption(th);
  registerProcessEgress(th);
  registerMcpEgress(th);
  registerDashboardGovernance(th);
  registerPythonAgentAudit(th);
  registerModules(th);
  registerGatewayAuth(th);
  registerRemoteAgentAuth(th);
  registerMediaGraph(th);
  registerComputerControlGuard(th);
  registerQr(th);
  registerModelRecommend(th);
  registerPersonas(th);
  registerMediaEdit(th);
  registerCharacters(th);
  registerPromptPack(th);
  registerMediaLanes(th);
  registerMediaScene(th);
}
