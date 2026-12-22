<div align="center">
  <img src="docs/lightcode4-logo.png" alt="LightCode⁴" width="112" height="112" />

  <h1>LightCode⁴</h1>

  <p><strong>Local-first AI Coding Harness, Multi-Model Telemetry Hub, and Cyber Security Workbench. Cloud + offline GGUF in one standalone desktop app and CLI.</strong></p>

  <p>
    <a href="https://github.com/lightcode4/incredible-harness/releases">
      <img src="https://img.shields.io/badge/release-v2026.12.22%20Prism%20%C2%B7%20532nm-dfbd69?style=flat-square&labelColor=15120d" alt="Release v2026.12.22 Prism 532nm" />
    </a>
    <a href="https://lightcode4.github.io/incredible-harness/">
      <img src="https://img.shields.io/badge/website-live-34d399?style=flat-square&labelColor=15120d" alt="Website" />
    </a>
    <img src="https://img.shields.io/badge/platforms-macOS%20%7C%20Windows%20%7C%20Linux-c2b292?style=flat-square&labelColor=15120d" alt="Platforms" />
    <img src="https://img.shields.io/badge/runtime-Bun%20%7C%20Node%2022%2B-8b6c35?style=flat-square&labelColor=15120d" alt="Runtime" />
    <img src="https://img.shields.io/badge/license-MIT-7bc47f?style=flat-square&labelColor=15120d" alt="License" />
  </p>

  <img src="docs/assets/jpg/models.jpg" alt="LightCode⁴ Models and Live Telemetry Hub" width="960" />
</div>

---

## Why LightCode⁴?

Most AI coding tools lock you into one cloud vendor, struggle with large local models, or split your security, eval, and media workflows across separate apps. **LightCode⁴** pairs a **dual-runtime TypeScript agent engine** (`Bun` + `Node.js 22+` + compiled standalone binary) with an **Atelier Obsidian & Brushed Brass** desktop studio that runs across **every major cloud API** and **offline local engines** (`GGUF`, `llama.cpp`, `Ollama`, `LM Studio`, `vLLM`, `MLX`).

## What's New in `v2026.12.22` (Prism · 532nm)

- **Strata-Grade Live Engine Monitor & Pre-Bundled Strata MoE Engine**: Real-time hardware & inference instrument console in **Models** (`1–5` views, `Space` freeze, `r` refresh) with 48-segment state bar (`Idle / Reading / Generating / Queued / Error`), 2×4 live telemetry cards (Speed tok/s, GPU load, Unified GPU Pool/VRAM, Thermal, Power, Memory Bus, CPU cores/P-cores, Disk I/O), Context & RAM segmented bars, and a live `Recent requests` ledger with KV cache `REUSED` counts. Official MIT-licensed **Strata v0.1.90** (`Niko1221/Strata`, plus Apple Silicon Metal engines on macOS) is SHA-256 verified and pre-bundled right inside desktop installers.
- **Heavy-Model `llama.cpp` Auto-Tuning & "Will It Fit?" Badges**: Automatic MoE CPU expert offloading (`--n-cpu-moe`), safe RAM headroom `--mlock` guards, Prompt Lookup coding speedup (`--lookup-cache-dynamic`), KV Cache in RAM (`--no-kv-offload`), 128K context option, auto-pair companion draft GGUFs, and hardware-aware **Will It Fit?** badges on Hugging Face Hub & Heavy MoE curated packs (`Qwen4-35B-A3B`, `Qwen3-30B-A3B`, `Qwen3.8-Flash-Next`, `Meta Muse-Glimmer 30B`).
- **Multiplayer Live Streaming Sync, Zero-Setup Public Tunnels & Offline Git Team Sync**: Word-by-word live AI streaming sync for teammates over `/api/team/events`, 1-click **Public Link** via cross-platform auto-installed `cloudflared`, AES-256-GCM encrypted Shared Notes & Files, in-chat GitHub collaborator lookup, and 1-click **Git Sync** (commits encrypted team state while guaranteeing `.harness/team.key` stays gitignored).
- **Split-Pane Git Diff Workbench & Per-File Staging**: Resizable diff workbench with `Stage All`, `Unstage All`, and inline per-file `Stage`, `Unstage`, and themed-confirm `Discard`, plus drag-resizable/fullscreen right drawer, Studio Code Blocks, unified global toast stack, and fast idle-hydrated boot with automated UI syntax & tag balance build checks.
- **Native Multimodal Pipeline, Frontier Models & Cyber Security Workbench**: Full Atelier Obsidian × Prism UI (dark + warm parchment light mode), Antigravity-style background work stream, cross-platform live mic, 8× parallel resumable model downloader, and full 23-module Cyber Security Workbench.

## Core Capabilities

- **Unified Cloud & Local Model Hub**: Connect Anthropic, OpenAI, OpenRouter, Google Gemini, DeepSeek, Groq, xAI, Mistral, Together, Fireworks, or any custom OpenAI-compatible endpoint alongside local GGUF / Ollama / LM Studio / MLX models, with **Green (Native Vision)** and **Purple (Text-only)** indicators and a 1-click **Vision** filter.
- **8× Parallel Resumable Model Downloader**: Download multiple Hugging Face GGUF models concurrently with 8× HTTP Range streams, byte-exact Pause & Resume surviving restarts, custom internal/external save directories, and a top-bar Orbital Progress Ring + Downloads Drawer.
- **Universal All-File & Whole-Folder Attachments**: Drag, paste, or pick any file format (`.py`, code, PDFs, Office docs, archives, audio/video, binaries, images) or entire folders directly into chat.
- **Built-In Cyber Security Workbench**: Fail-closed Scope Gate, 7-Question Triage Gate, workspace defensive review map, 24-class OWASP/CWE taxonomy, git deep-secret scan, SCA/licenses, STRIDE surface mapping, LLM guardrails, Local REA, live `GET/POST /api/security/scan`, and the 23-module Python `lightcode4/` security engine.
- **Eval Runner & Benchmark Matrix**: Run multi-trial workspace evals, grade side effects, compare models side by side, and export HTML benchmark reports.

<div align="center">
  <img src="docs/assets/jpg/security.jpg" alt="LightCode⁴ Cyber Security Workbench" width="960" />
</div>

---

## Download

Grab the latest standalone desktop installer from **[GitHub Releases](https://github.com/lightcode4/incredible-harness/releases)** or the **[LightCode⁴ Landing Page](https://lightcode4.github.io/incredible-harness/)**:

| Platform | Distribution / Architecture | Package |
|---|---|---|
| **macOS** | Apple Silicon (`arm64`) | `LightCode4-*-arm64-electron.dmg` |
| **Windows** | Windows 10 / 11 (`x64`) | `LightCode4-Setup-*-x64.exe` |
| **Linux** | Universal (any distro, `x64`) | `LightCode4-*-x86_64.AppImage` |
| **Linux** | Debian / Ubuntu / Kali / Mint / Pop!_OS | `LightCode4-*-amd64.deb` |
| **Linux** | Fedora / RHEL / Rocky / openSUSE | `LightCode4-*-x86_64.rpm` |
| **Linux** | Arch / Manjaro / EndeavourOS | `LightCode4-*-x64.pacman` |
| **Linux** | Portable (Gentoo / NixOS / Alpine) | `LightCode4-*-x64.tar.gz` |

---

## Quick Start (CLI / From Source)

```bash
git clone https://github.com/lightcode4/incredible-harness.git
cd incredible-harness
bun install

# Launch the full web studio UI
bun run ui

# Interactive terminal chat
bun run chat

# Start ACP JSON-RPC 2.0 server over stdio
bun run src/cli.ts acp

# Run the full test suite (Bun or Node.js 22+)
bun run test
```

## Building Installers

Installer builds require **Bun** (`bun build --compile`); the test suite runs on either Bun or Node.js 22+.

```bash
# macOS: .app + .pkg + .dmg into release/
bun run scripts/build-installer.ts

# Windows: portable folder + NSIS installer into release/
bun run scripts/build-windows.ts

# Standalone engine binary
npm run build          # dist/harness
```

Every build path runs `scripts/embed-ui.mjs`, embedding `src/ui/dashboard.html` inside the compiled binary while still preferring an on-disk `dashboard.html` when present.

## Architecture

- `src/agent/`: Core agent loop, tools, checkpoints, multimodal media pipeline, SSH sessions, Remote Control, Swarm Board, Credential Proxy, CUA Consent, Project Trust, ACP stdio server, Creator Plugins, and cloud/local providers (`downloader.ts`, `openai.ts`, `anthropic.ts`, `gemini.ts`, `llamacpp-runtime.ts`).
- `src/ui/`: Embedded HTTP/SSE studio server (`server.ts`, `security-api.ts`) and standalone dashboard (`dashboard.html`).
- `desktop/`: Standalone Electron desktop shell and cross-platform packaging (`macOS`, `Windows`, `Linux`).
- `lightcode4/`: 23-module Python async security analysis and scanning framework.
- `tests/`: Dual-runtime TypeScript unit test suite and Python `pytest` suite.

## License

MIT © [LightCode4](https://github.com/lightcode4)
