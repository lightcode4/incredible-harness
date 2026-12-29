# Run Decepticon's red-team agents on local models

[Decepticon](https://github.com/BitterSecurity/Decepticon) is an autonomous
Red Team agent framework. Every one of its 16 kill-chain agents routes LLM
calls through a LiteLLM proxy, and it ships a first-class `llamacpp/` provider
for a local llama.cpp server. This guide points that provider at **LightCode⁴'s
tuned local runtime** so the whole lab runs on your own 4090 / Apple Silicon —
no per-token cloud cost, fully offline.

## Why go through LightCode⁴ instead of a bare `llama-server`

Decepticon's docs tell you to run `llama-server -m model.gguf --port 8080`.
`harness serve-local` is a **drop-in replacement for that single line** and adds
two things that matter for an agent workload:

1. **Hardware-tuned launch.** Full GPU offload planning (Metal / CUDA), flash
   attention, KV-cache quantization, continuous batching with slot pinning, and
   context sizing from the GGUF header — the same runtime validated at ~73 tok/s
   on an M1 Pro (≈3× CPU) and high throughput on a 4090.
2. **A tool-call safety net.** Agent runs live or die on tool calls. `llama-server
   --jinja` only emits native OpenAI `tool_calls` when the model produces the
   exact template format; smaller or quantized GGUFs frequently emit the call as
   a ```json fence or a `<tool_call>` blob in plain text instead — and then the
   agent calls nothing and the run fails **silently** (Decepticon's own vLLM
   notes warn about this exact trap). `serve-local` fronts the model with a shim
   that passes native `tool_calls` straight through and rescues text-formatted
   calls into proper OpenAI `tool_calls`. Decepticon sees structured tool calls
   regardless of model strength.

Everything else — the `llamacpp/` route, LiteLLM, profiles — is unchanged.

## Prerequisites

- LightCode⁴ checked out, with a tool-capable GGUF downloaded (`harness pull …`).
- Decepticon installed and running via its Docker Compose stack.
- A **function-calling-capable** model. Use a 7B+ for reliable agentic tool use —
  `qwen2.5-coder-7b-instruct-q4_k_m` (Decepticon's own recommendation) on the
  4090 is the production target. A 1.5B is fine for smoke-testing the plumbing
  but is too weak to drive the kill chain.

## Step 1 — serve the model from LightCode⁴

On the machine with the GPU and the GGUF:

```bash
# Apple Silicon / same host as Docker Desktop:
bun run src/cli.ts serve-local --model-path ~/models/qwen2.5-coder-7b-instruct-q4_k_m.gguf --port 8080
```

It launches the tuned `llama-server`, starts the normalizing shim on `:8080`,
and prints the exact Decepticon `.env` lines to paste. Leave it running.

- **4090 on a different box than Decepticon**, or Docker on Linux (no
  `host.docker.internal` by default): bind to all interfaces and point Decepticon
  at that host's IP:

  ```bash
  bun run src/cli.ts serve-local --model-path /models/qwen2.5-coder-7b-instruct-q4_k_m.gguf --port 8080 --host 0.0.0.0
  ```

  This exposes the endpoint on your LAN — only do it on a trusted network (the
  lab's isolated management network is the right place).

## Step 2 — point Decepticon at it

In Decepticon's `.env` (the `serve-local` output gives you these verbatim):

```
DECEPTICON_AUTH_PRIORITY=llamacpp_local
LLAMACPP_API_BASE=http://host.docker.internal:8080/v1   # or http://<gpu-host-ip>:8080/v1
LLAMACPP_MODEL=qwen2.5-coder-7b-instruct-q4_k_m          # label; must match the route id
LLAMACPP_API_KEY=llama-cpp                               # sentinel; the shim ignores it
```

Decepticon auto-selects llama.cpp when only `LLAMACPP_API_BASE`/`LLAMACPP_MODEL`
are set, and routes every agent to `llamacpp/<LLAMACPP_MODEL>`. The default
`eco` profile collapses to the one loaded GGUF across all tiers (llama-server
serves one model at a time). Restart Decepticon's stack so LiteLLM re-reads the
env.

## Step 3 — verify an agent turn

Run any short Decepticon engagement and confirm the agents **call tools** (not
just emit prose). A quick LiteLLM-level smoke test from the Decepticon host:

```bash
curl -s http://localhost:8080/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"qwen2.5-coder-7b-instruct-q4_k_m",
       "messages":[{"role":"user","content":"Scan 10.0.0.5 for open services. Use the run_cmd tool."}],
       "tools":[{"type":"function","function":{"name":"run_cmd","description":"Run a shell command","parameters":{"type":"object","properties":{"cmd":{"type":"string"}},"required":["cmd"]}}}],
       "tool_choice":"auto"}' | python3 -m json.tool
```

A healthy response has `choices[0].message.tool_calls[0].function.name == "run_cmd"`
with a JSON-string `arguments` — whether the model emitted native tool calls or
the shim rescued them.

## Notes

- **One model at a time.** Like Ollama, a single `llama-server` serves one GGUF,
  so all Decepticon tiers (HIGH/MID/LOW) use the same model. To mix a strong
  local model with cloud fallbacks, set `DECEPTICON_AUTH_PRIORITY` accordingly
  and add provider keys — the `llamacpp_local` priority keeps local first.
- **Model quality drives results.** The safety net guarantees tool calls are
  *structured*; it can't make a weak model choose the *right* tool. For real
  engagements use the 7B+ on the 4090.
- **This changes no Decepticon code.** It's a runtime + `.env` wiring; the
  `llamacpp/` provider and LiteLLM machinery are used exactly as shipped.
```
