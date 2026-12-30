import { strict as assert } from "node:assert";
import os from "node:os";
import path from "node:path";
import { mkdtemp } from "node:fs/promises";
import {
  buildSupervisedEngineConfig,
  VramCalibrationStore,
  buildResumableHeaders,
  verifyBufferSha256,
  buildSidecarLaunchEnv,
} from "../../src/agent/supervision-economy.ts";
import { AgentLoopGuard } from "../../src/agent/loop-guard.ts";

const tmp = await mkdtemp(path.join(os.tmpdir(), "lc-sup-"));

// 1. Per-launch engine auth + disk KV-slots
const eng = buildSupervisedEngineConfig({ dataDir: tmp, modelPath: "/models/qwen.gguf", mmprojPath: "/models/mmproj.gguf" });
assert.equal(eng.port, 8127);
assert.equal(eng.embeddingsPort, 8128);
assert.ok(eng.apiKey.startsWith("lc_eng_"));
assert.ok(eng.args.includes("--slot-save-path"));
assert.ok(eng.args.includes("--mmproj"));
assert.ok(eng.args.includes("--api-key"));

// 2. VRAM calibration + unload-before-render handoff
const vram = new VramCalibrationStore(tmp);
const rec = await vram.recordModel("qwen3-8b", 5200);
assert.equal(rec.models["qwen3-8b"]?.measuredMb, 5200);
assert.equal(vram.shouldUnloadBeforeRender(4000, 7000, 5200), true);
assert.equal(vram.shouldUnloadBeforeRender(9000, 7000, 5200), false);

// 3. Resumable pinned downloads + SHA-256 verification
assert.deepEqual(buildResumableHeaders(0), {});
assert.deepEqual(buildResumableHeaders(4096), { Range: "bytes=4096-" });
const hello = new TextEncoder().encode("hello");
assert.equal(verifyBufferSha256(hello, "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"), true);
assert.equal(verifyBufferSha256(hello, "0000"), false);

// 4. Token-gated sidecar launch env
const sc = buildSidecarLaunchEnv("voice");
assert.equal(sc.bindHost, "127.0.0.1");
assert.equal(sc.exitOnStdinClose, true);
assert.ok(sc.token.startsWith("lc_sc_"));

// 5. Loop Guard (FR-C19)
const lg = new AgentLoopGuard({ maxRepeats: 3, maxAnnouncementTurns: 2 });
assert.equal(lg.recordToolCall("grep_search", { q: "foo" }).ok, true);
assert.equal(lg.recordToolCall("grep_search", { q: "foo" }).ok, true);
assert.equal(lg.recordToolCall("grep_search", { q: "foo" }).ok, false);
assert.equal(lg.recordAnnouncementOnlyTurn().ok, true);
assert.equal(lg.recordAnnouncementOnlyTurn().ok, true);
assert.equal(lg.recordAnnouncementOnlyTurn().ok, false);

console.log("supervision-economy unit tests passed");
