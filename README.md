<div align="center">
  <img src="docs/lightcode4-logo.png" alt="LightCode⁴" width="112" height="112" />

  <h1>LightCode⁴</h1>

  <p><strong>Local-first AI Coding Harness, Multi-Model Telemetry Hub, and Cyber Security Workbench. Cloud + offline GGUF in one standalone desktop app and CLI.</strong></p>

  <p>
    <a href="https://github.com/lightcode4/incredible-harness/releases">
      <img src="https://img.shields.io/badge/release-v2026.12.28%20Prism%20%C2%B7%20532nm-dfbd69?style=flat-square&labelColor=15120d" alt="Release v2026.12.28 Prism 532nm" />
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

## What's New in `v2026.12.28` (Prism · 532nm)

- **Claude-Style Isolated Chat vs. Code Realms, Global Chats & "Continue in Code →"**: Chat and Code maintain separate tab strips, immutable session modes, and separate search/boot state. Personal Chats persist globally in `~/.lightcode4/chats/` across repository switches while Code sessions stay repo-scoped, with a 1-click **Continue in Code →** handoff that forks a Chat transcript into a fresh Code session without mutating the original Chat.
- **Sticky "Review All Edited Files" Dock, Per-Hunk Diff Revert & Git Worktree Merge**: Review every modified file right above the composer with file tabs, `← / →` switching, inline per-hunk **Keep / Revert**, and atomic **Keep All / Revert All**. Isolate any Code tab in its own **Git Worktree** (`Worktree` pill) with an inline **Review Diff**, conflict-safe **Merge to Main**, and **Discard** bar.
- **Pre-Bundled Strata MoE Engine, Live `/metrics` Telemetry & Startup Log Console**: Official MIT-licensed **Strata v0.1.90** (`Niko1221/Strata`, plus native Apple Silicon Metal engines on macOS) is SHA-256 verified and pre-bundled inside desktop installers. Features 1-click **Use Pre-Bundled Strata**, instant dry-run launch plans, live SSE download/startup console logs, nested `/metrics` telemetry (Apple Silicon GPU load, VRAM, NVMe streaming MB/s, expert cache, live `tok/s` + KV reuse chip in the composer), and the 5-tab **Live Engine Monitor** (`1–5` views, `Space` freeze, `r` refresh).
- **Desktop Push-to-Talk Voice Mode (`⌥Space`)**: Hold `Option+Space` for live Web Audio metered dictation with an expandable Voice HUD, optional auto-send, and auto-read assistant replies with instant **Stop Speaking**.
- **Heavy-Model `llama.cpp` Auto-Tuning, Multiplayer Sync & Cyber Security Workbench**: Automatic MoE CPU expert offloading (`--n-cpu-moe`), safe `--mlock` guards, Prompt Lookup (`--lookup-cache-dynamic`), **Will It Fit?** badges, word-by-word live team SSE streaming + AES-256-GCM encrypted notes/files + 1-click **Public Link** (`cloudflared`) + offline **Git Sync**, and the 23-module Cyber Security Workbench.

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
