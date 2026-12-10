<div align="center">
  <img src="assets/lightcode4-logo.png" alt="LightCode⁴" width="112" height="112" />

  <h1>LightCode⁴</h1>

  <p><strong>Local-first AI Coding Harness, Multi-Model Hub &amp; Security Workbench — Cloud + Offline GGUF in one standalone desktop app &amp; CLI</strong></p>

  <p>
    <a href="https://github.com/lightcode4/incredible-harness/releases">
      <img src="https://img.shields.io/github/v/release/lightcode4/incredible-harness?include_prereleases&style=flat-square&color=e09145&label=release" alt="Release" />
    </a>
    <a href="https://lightcode4.github.io/incredible-harness/">
      <img src="https://img.shields.io/badge/website-live-34d399?style=flat-square" alt="Website" />
    </a>
    <img src="https://img.shields.io/badge/platforms-macOS%20%7C%20Windows%20%7C%20Linux-a78bfa?style=flat-square" alt="Platforms" />
    <img src="https://img.shields.io/badge/runtime-Bun%20%7C%20Node%2022%2B-38bdf8?style=flat-square" alt="Runtime" />
    <img src="https://img.shields.io/badge/license-MIT-22c55e?style=flat-square" alt="License" />
  </p>
</div>

---

## Why LightCode⁴?

Most AI coding tools lock you into a single cloud vendor, choke on large local models, or scatter your security, eval, and media workflows across ten different apps. **LightCode⁴** pairs a **dual-runtime TypeScript agent engine** (`Bun` + `Node.js` + standalone compiled binary) with a **calm, standalone Electron desktop UI** that works seamlessly with **every major cloud API** and **offline local models** (`GGUF`, `llama.cpp`, `Ollama`, `LM Studio`, `vLLM`, `MLX`).

## Key Features

- **Unified Cloud & Local Model Hub**: Connect Anthropic, OpenAI, OpenRouter, Google Gemini, DeepSeek, Groq, xAI, Mistral, Together, Fireworks, or any custom OpenAI-compatible endpoint alongside local GGUF / Ollama / LM Studio / MLX models — with instant **Green (Native Vision)** & **Purple (Text-only)** color indicators and a 1-click **Vision only** filter.
- **8× Parallel Resumable Model Downloader & Orbital Ring**: Download multiple Hugging Face GGUF models simultaneously with **8× parallel HTTP Range connections**, **byte-exact Pause & Resume** that survives app restarts, custom save folders (internal or external drives), and a sleek top-bar **Orbital Progress Ring** + **Downloads Drawer** (`All · Active · Paused · Downloaded`).
- **Autonomous Coding Agent & Plan Canvas**: Multi-step coding loop with auto-checkpoints & 1-click undo, parallel read-only tools, git worktree isolation, visual point-and-annotate **Plan Canvas**, compact scrollable queued-messages tray with **Send all ↑**, and **Multi-Agent Swarm** orchestration.
- **Universal All-File & Whole-Folder Attachments**: Drag-and-drop, paste, or pick *any* file extension (`.py`, code, PDFs, Office docs, archives, audio/video, binaries, images) or entire folders directly into chat — with inline zoomable image thumbnails and automatic `.harness/uploads/` staging.
- **Built-In Cyber Security Workbench & BugHunter Engine**: Fail-closed Scope Gate, 7-Question Triage Gate, `$0` Workspace Defensive Review Map, 24-class OWASP/CWE taxonomy, live `GET/POST /api/security/scan`, 23-module Python `lightcode4/` security engine, JWT analyzer, Environment Plane, and Local REA.
- **Built-In Media, Browser & Zero-Key Image Generation**: Bundled `ffmpeg`/`ffprobe`, headless Playwright browser automation, interactive HTML/SVG/Mermaid/KaTeX/OpenUI artifacts, and out-of-the-box `generate_image` (Auto cascade: OpenAI → Gemini → Hugging Face FLUX → Replicate → fal.ai → free zero-key Pollinations FLUX).
- **Eval Runner & Multi-Model Benchmark Matrix**: Run multi-trial workspace evals, grade side effects, compare models side-by-side, and export HTML benchmark reports.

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

# Launch the full Mission Control web UI
bun run ui

# Interactive terminal chat
bun run chat

# Run the full test suite (Bun & Node.js 22+)
bun run test
```

## Building Installers

Installer builds need **bun** (the engine is compiled with `bun build --compile`); the test suite runs on either bun or Node 22+.

```bash
# macOS: .app + .pkg + .dmg into release/
bun run scripts/build-installer.ts

# Windows: portable folder + NSIS installer into release/
bun run scripts/build-windows.ts

# Just the standalone engine (one self-contained file)
npm run build          # dist/harness
```

Every build path first runs `scripts/embed-ui.mjs`, which compiles `src/ui/dashboard.html` into the binary. That is why `dist/harness ui` works from any directory with no resources next to it; on disk still wins when present, so editing the dashboard stays a browser refresh rather than a rebuild. The generated `src/ui/dashboard.embed.ts` is gitignored.

The single binary carries the dashboard but not the optional vendor bundles (xterm, KaTeX, Mermaid, ECharts). Those requests answer 404 there, and the page degrades — terminal panes, math rendering and charts need the `.app`/installer build, which ships them under `Resources/`.

## Updates

Installed builds watch GitHub Releases for this repo (`lightcode4/incredible-harness`).

- The app checks on launch (silently, cached for 6 h) and shows an **Update ready** pill in the sidebar; the About tab has the full state, *Check now*, and *Install update*.
- `harness version` prints the build version and target. `harness update --check` reports without touching anything; `harness update -y` downloads, verifies the asset's sha256, and installs — `.dmg`/`.pkg`/`.msi`/`.exe` open the system installer, a compiled `harness` binary is swapped in place (previous build kept as `.old`).
- Prereleases are included when the running build is itself a prerelease, or when **Receive beta updates** is on (`LIGHTCODE_BETA=1` for the CLI).
- Point it at a fork with `LIGHTCODE_REPO=owner/name`.

Release assets are matched by platform and arch: macOS `.dmg` > `.pkg`, Windows `setup.exe` > `.msi`/`.exe`/`.zip`, Linux `.AppImage` > `.deb` > `.rpm` > `.tar.gz`. A release with no matching asset still links to the release page rather than failing silently.

## Architecture

- `src/agent/` — Core agent loop, tools, checkpoints, Plan Canvas, BugHunter, swarm coordinator, and cloud/local providers (`downloader.ts`, `openai.ts`, `anthropic.ts`, `local.ts`, `llama-runtime.ts`).
- `src/ui/` — Embedded HTTP/SSE Mission Control server (`server.ts`, `security-api.ts`) and standalone dashboard (`dashboard.html`).
- `desktop/` — Standalone Electron desktop shell and cross-platform packaging (`macOS`, `Windows`, `Linux`).
- `lightcode4/` — 23-module Python async security analysis & scanning framework.
- `tests/` — Dual-runtime TypeScript test suite (`177+` tests) and Python `pytest` suite.

## License

MIT © [LightCode4](https://github.com/lightcode4)
