import {
  AgentHarness,
  LocalProviders,
  PermissionPresets,
} from "../src/index.ts";

/**
 * Examples of running AgentHarness with locally downloaded models.
 *
 * 1) Ollama:
 *    OLLAMA_MODEL=qwen2.5-coder:7b bun run examples/local-model.ts
 *
 * 2) Direct .gguf file (auto-launches llama-server):
 *    GGUF_PATH=~/models/qwen2.5-coder-7b-q4_k_m.gguf bun run examples/local-model.ts
 *
 * 3) LM Studio / llama-server / MLX:
 *    Use LocalProviders.lmStudio(), LocalProviders.llamaCppServer(), or LocalProviders.mlx()
 */
const ggufPath = process.env.GGUF_PATH;

const provider = ggufPath
  ? LocalProviders.gguf({
      modelPath: ggufPath,
      contextSize: 8192,
      gpuLayers: 99,
      // Set promptToolCalling: true if your GGUF model doesn't support native Jinja tool calls
      promptToolCalling: false,
    })
  : LocalProviders.ollama({
      defaultModel: process.env.OLLAMA_MODEL ?? "qwen2.5-coder:7b",
    });

try {
  const harness = new AgentHarness({
    provider,
    workspaceDir: process.cwd(),
    permissions: PermissionPresets.readOnly(),
  });

  const result = await harness.run("List the files in this project and summarize what it does.");
  console.log(result.output);
} finally {
  if ("close" in provider && typeof provider.close === "function") {
    provider.close();
  }
}
