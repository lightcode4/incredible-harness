import { execFile } from "node:child_process";
import { access, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ALL_HARNESS_SKILLS } from "./builtin-skills.ts";
import { loadHarnessConfig } from "./config.ts";
import { loadWorkspaceSkills } from "./customization.ts";
import { resolveFfmpegBinaries } from "./ffmpeg-runtime.ts";
import { installGalleryConnector, installGallerySkill } from "./gallery.ts";
import { resolveSafePath } from "./tools/builtins.ts";
import { fetchUrlTool, webSearchTool } from "./tools/web.ts";
import type { ImageAttachment, ToolDefinition } from "./types.ts";

export type EcosystemIntegrationId =
  | "rea"
  | "remotion"
  | "claude-video"
  | "agent-reach"
  | "superpowers"
  | "graphify";

export interface EcosystemIntegrationStatus {
  id: EcosystemIntegrationId;
  name: string;
  repo: string;
  category: "coding" | "new-media" | "internet";
  description: string;
  installed: boolean;
  builtInSkillReady: boolean;
  mcpAvailable?: boolean;
  mcpInstalled?: boolean;
  skillsInstalled: string[];
  skillsTotal: number;
  binaries: Record<string, string | null>;
  installHint: string;
  tools: string[];
}

export const SUPERPOWERS_SKILL_IDS = [
  "superpowers-brainstorming",
  "superpowers-writing-plans",
  "superpowers-tdd",
  "superpowers-systematic-debugging",
  "superpowers-subagent-dev",
  "superpowers-verification",
] as const;

const EXTRA_BIN_DIRS = [
  path.join(os.homedir(), ".local", "bin"),
  path.join(os.homedir(), ".bun", "bin"),
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
];

function enrichedEnv(): NodeJS.ProcessEnv {
  const current = process.env.PATH ?? "";
  const parts = Array.from(new Set([...EXTRA_BIN_DIRS, ...current.split(path.delimiter).filter(Boolean)]));
  return { ...process.env, PATH: parts.join(path.delimiter) };
}

/** Resolve an executable across PATH plus standard macOS Homebrew / ~/.local/bin / ~/.bun/bin locations. */
export async function resolveExecutable(name: string): Promise<string | null> {
  const dirs = Array.from(
    new Set([...EXTRA_BIN_DIRS, ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean)]),
  );
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      await access(candidate);
      return candidate;
    } catch {}
  }
  return null;
}

function execBin(
  bin: string,
  args: string[],
  opts?: { cwd?: string; timeoutMs?: number },
): Promise<{ ok: boolean; code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        cwd: opts?.cwd,
        env: enrichedEnv(),
        timeout: opts?.timeoutMs ?? 60_000,
        maxBuffer: 8 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err ? (typeof err.code === "number" ? err.code : 1) : 0,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
        });
      },
    );
  });
}

/** Detect live availability of all 5 featured open-source integrations on this machine + workspace. */
export async function detectEcosystemIntegrations(
  workspaceDir: string,
): Promise<EcosystemIntegrationStatus[]> {
  const ffResolved = await resolveFfmpegBinaries();
  const [
    installedSkills,
    { config },
    reaBin,
    ytDlpBin,
    agentReachBin,
    uvBin,
    npxBin,
    otoolBin,
    fridaBin,
    graphifyBin,
  ] = await Promise.all([
    loadWorkspaceSkills(workspaceDir),
    loadHarnessConfig(workspaceDir),
    resolveExecutable("rea-agents"),
    resolveExecutable("yt-dlp"),
    resolveExecutable("agent-reach"),
    resolveExecutable("uv"),
    resolveExecutable("npx"),
    resolveExecutable("otool"),
    resolveExecutable("frida"),
    resolveExecutable("graphify"),
  ]);
  const ffmpegBin = ffResolved.ffmpegPath ?? (await resolveExecutable("ffmpeg"));
  const ffprobeBin = ffResolved.ffprobePath ?? (await resolveExecutable("ffprobe"));

  let hasGraphJson = false;
  try {
    await access(path.join(path.resolve(workspaceDir), "graphify-out", "graph.json"));
    hasGraphJson = true;
  } catch {}

  const skillSet = new Set(installedSkills.map((s) => s.name));
  const builtInSkillSet = new Set(ALL_HARNESS_SKILLS.map((s) => s.name.toLowerCase()));
  const mcpSet = new Set((config.mcpServers ?? []).map((m) => m.name));
  const spInstalled = SUPERPOWERS_SKILL_IDS.filter((id) => skillSet.has(id));
  const spBuiltInReady = SUPERPOWERS_SKILL_IDS.every((id) => builtInSkillSet.has(id));

  let hasRemotionPkg = false;
  try {
    const pkgRaw = await readFile(path.join(path.resolve(workspaceDir), "package.json"), "utf8");
    hasRemotionPkg = pkgRaw.includes('"remotion"');
  } catch {}

  return [
    {
      id: "rea",
      name: "REA — Reverse Engineer Anything",
      repo: "https://github.com/morluto/rea",
      category: "coding",
      description:
        "Evidence-backed analysis of Electron/JS apps, .asar bundles, .har network captures, and native binaries via rea-agents CLI & MCP.",
      installed: Boolean(reaBin) || skillSet.has("rea-reverse-engineer") || mcpSet.has("rea"),
      builtInSkillReady: builtInSkillSet.has("rea-reverse-engineer"),
      mcpAvailable: true,
      mcpInstalled: mcpSet.has("rea"),
      skillsInstalled: skillSet.has("rea-reverse-engineer") ? ["rea-reverse-engineer"] : [],
      skillsTotal: 1,
      binaries: { "rea-agents": reaBin, otool: otoolBin, frida: fridaBin },
      installHint: reaBin ? `CLI ready at ${reaBin}` : "npm install -g rea-agents",
      tools: ["rea_analyze"],
    },
    {
      id: "remotion",
      name: "Remotion — Programmatic React Video",
      repo: "https://github.com/remotion-dev/remotion",
      category: "new-media",
      description:
        "Create frame-accurate MP4/WebM/GIF videos in React & TypeScript with scaffolding and render tools.",
      installed: hasRemotionPkg || skillSet.has("remotion-video") || Boolean(npxBin && ffmpegBin),
      builtInSkillReady: builtInSkillSet.has("remotion-video"),
      skillsInstalled: skillSet.has("remotion-video") ? ["remotion-video"] : [],
      skillsTotal: 1,
      binaries: { npx: npxBin, ffmpeg: ffmpegBin },
      installHint: "Use remotion_studio tool to scaffold a React video project & render with npx remotion render",
      tools: ["remotion_studio"],
    },
    {
      id: "claude-video",
      name: "Claude Video (/watch)",
      repo: "https://github.com/bradautomates/claude-video",
      category: "new-media",
      description:
        "Watch local videos or URLs by extracting timestamped keyframes via ffmpeg + transcripts so vision models can reason through video.",
      installed: Boolean(ffmpegBin) && (skillSet.has("claude-video-watch") || builtInSkillSet.has("claude-video-watch")),
      builtInSkillReady: builtInSkillSet.has("claude-video-watch"),
      skillsInstalled: skillSet.has("claude-video-watch") ? ["claude-video-watch"] : [],
      skillsTotal: 1,
      binaries: { ffmpeg: ffmpegBin, ffprobe: ffprobeBin, "yt-dlp": ytDlpBin },
      installHint: ytDlpBin
        ? `Ready (ffmpeg + yt-dlp installed)`
        : ffmpegBin
          ? "Local videos ready via built-in ffmpeg; optional URL support: brew install yt-dlp"
          : "brew install ffmpeg yt-dlp",
      tools: ["watch_video"],
    },
    {
      id: "agent-reach",
      name: "Agent Reach — Multi-Platform Web Bridge",
      repo: "https://github.com/Panniantong/agent-reach",
      category: "internet",
      description:
        "Zero-API-fee internet reach across X/Twitter, Reddit, YouTube, GitHub, Bilibili, RSS & web pages via agent-reach CLI.",
      installed: Boolean(agentReachBin) || skillSet.has("agent-reach"),
      builtInSkillReady: builtInSkillSet.has("agent-reach"),
      skillsInstalled: skillSet.has("agent-reach") ? ["agent-reach"] : [],
      skillsTotal: 1,
      binaries: { "agent-reach": agentReachBin, uv: uvBin },
      installHint: agentReachBin
        ? `CLI ready at ${agentReachBin}`
        : "uv tool install https://github.com/Panniantong/Agent-Reach/releases/latest/download/agent-reach.zip",
      tools: ["agent_reach"],
    },
    {
      id: "superpowers",
      name: "Superpowers — Agentic Engineering Pack",
      repo: "https://github.com/obra/superpowers",
      category: "coding",
      description:
        "6 disciplined engineering skills: Brainstorming, Writing Plans, Red/Green TDD, Systematic Debugging, Subagent Dev & Verification.",
      installed: spInstalled.length === SUPERPOWERS_SKILL_IDS.length || spBuiltInReady,
      builtInSkillReady: spBuiltInReady,
      skillsInstalled: [...spInstalled],
      skillsTotal: SUPERPOWERS_SKILL_IDS.length,
      binaries: {},
      installHint: "All 6 Superpowers workflow skills are built in (optional: also copy into .harness/skills/)",
      tools: ["spawn_subagent", "task_write"],
    },
    {
      id: "graphify",
      name: "Graphify — Codebase Knowledge Graph",
      repo: "https://github.com/Graphify-Labs/graphify",
      category: "coding",
      description:
        "Builds a queryable AST + documentation knowledge graph (graphify-out/graph.json) with god nodes, shortest paths, explanations & MCP server.",
      installed: Boolean(graphifyBin) || skillSet.has("graphify-knowledge-graph") || mcpSet.has("graphify"),
      builtInSkillReady: builtInSkillSet.has("graphify-knowledge-graph"),
      mcpAvailable: true,
      mcpInstalled: mcpSet.has("graphify"),
      skillsInstalled: skillSet.has("graphify-knowledge-graph") ? ["graphify-knowledge-graph"] : [],
      skillsTotal: 1,
      binaries: { graphify: graphifyBin, uv: uvBin },
      installHint: graphifyBin
        ? (hasGraphJson ? `CLI ready at ${graphifyBin} · graph.json present` : `CLI ready at ${graphifyBin} · run /graphify build`)
        : 'uv tool install "graphifyy[mcp]"',
      tools: ["graphify_graph"],
    },
  ];
}

/** One-click install of an ecosystem integration's workspace skills (+ MCP connector where applicable). */
export async function installEcosystemIntegration(
  workspaceDir: string,
  id: EcosystemIntegrationId,
): Promise<{ ok: boolean; installedSkills: string[]; connectorAdded?: string; message: string }> {
  const installedSkills: string[] = [];
  let connectorAdded: string | undefined;

  if (id === "superpowers") {
    for (const sid of SUPERPOWERS_SKILL_IDS) {
      const r = await installGallerySkill(workspaceDir, sid);
      if (r.ok) installedSkills.push(sid);
    }
    return {
      ok: installedSkills.length > 0,
      installedSkills,
      message: `Installed ${installedSkills.length}/${SUPERPOWERS_SKILL_IDS.length} obra/superpowers skills into .harness/skills/.`,
    };
  }

  const map: Record<Exclude<EcosystemIntegrationId, "superpowers">, { skill: string; connector?: string }> = {
    rea: { skill: "rea-reverse-engineer", connector: "rea" },
    remotion: { skill: "remotion-video" },
    "claude-video": { skill: "claude-video-watch" },
    "agent-reach": { skill: "agent-reach" },
    graphify: { skill: "graphify-knowledge-graph", connector: "graphify" },
  };
  const entry = map[id];
  if (!entry) {
    return { ok: false, installedSkills: [], message: `Unknown integration: ${id}` };
  }
  const sRes = await installGallerySkill(workspaceDir, entry.skill);
  if (sRes.ok) installedSkills.push(entry.skill);
  if (entry.connector) {
    if (id === "graphify") {
      // Auto-detect exact graphify venv python from shebang so `python -m graphify.serve` works with zero ModuleNotFoundError
      let pyCmd = "python3";
      const gBin = await resolveExecutable("graphify");
      if (gBin) {
        try {
          const head = (await readFile(gBin, "utf8")).split("\n")[0] ?? "";
          if (head.startsWith("#!")) {
            const shebangBin = head.slice(2).trim().split(/\s+/)[0];
            if (shebangBin) pyCmd = shebangBin;
          }
        } catch {}
      }
      const { config } = await loadHarnessConfig(workspaceDir);
      const existing = (config.mcpServers ?? []).filter((s) => s.name !== "graphify");
      existing.push({
        name: "graphify",
        command: pyCmd,
        args: ["-m", "graphify.serve", "graphify-out/graph.json"],
      });
      await writeFile(
        path.join(path.resolve(workspaceDir), "harness.config.json"),
        JSON.stringify({ ...config, mcpServers: existing }, null, 2) + "\n",
        "utf8",
      );
      connectorAdded = "graphify";
    } else if (id === "rea") {
      // Prefer locally installed rea-agents binary directly for fast offline MCP startup
      const reaBin = await resolveExecutable("rea-agents");
      if (reaBin) {
        const { config } = await loadHarnessConfig(workspaceDir);
        const existing = (config.mcpServers ?? []).filter((s) => s.name !== "rea");
        existing.push({
          name: "rea",
          command: reaBin,
          args: ["mcp"],
        });
        await writeFile(
          path.join(path.resolve(workspaceDir), "harness.config.json"),
          JSON.stringify({ ...config, mcpServers: existing }, null, 2) + "\n",
          "utf8",
        );
        connectorAdded = "rea";
      } else {
        const cRes = await installGalleryConnector(workspaceDir, entry.connector);
        if (cRes.ok) connectorAdded = entry.connector;
      }
    } else {
      const cRes = await installGalleryConnector(workspaceDir, entry.connector);
      if (cRes.ok) connectorAdded = entry.connector;
    }
  }
  return {
    ok: installedSkills.length > 0,
    installedSkills,
    connectorAdded,
    message: `Installed ${installedSkills.join(", ")}${connectorAdded ? ` + MCP connector "${connectorAdded}"` : ""}.`,
  };
}

/* ── Tool 1: REA (morluto/rea) ──────────────────────────────────────── */

export const reaAnalyzeTool: ToolDefinition<{
  action: "status" | "analyze_js" | "inspect_binary" | "analyze_har";
  targetPath?: string;
}> = {
  name: "rea_analyze",
  description:
    "Run REA (Reverse Engineer Anything — github.com/morluto/rea) to inspect an authorized JavaScript/Electron app, .har network capture, or local binary metadata.",
  readOnly: true,
  timeoutMs: 60_000,
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["status", "analyze_js", "inspect_binary", "analyze_har"],
        description: "REA analysis action.",
      },
      targetPath: {
        type: "string",
        description: "Workspace-relative path to the JS/Electron directory, binary, or .har file.",
      },
    },
    required: ["action"],
  },
  async execute(args, ctx) {
    const reaBin = await resolveExecutable("rea-agents");
    if (args.action === "status") {
      const [otool, nm, stringsBin, frida, adb] = await Promise.all([
        resolveExecutable("otool"),
        resolveExecutable("nm"),
        resolveExecutable("strings"),
        resolveExecutable("frida"),
        resolveExecutable("adb"),
      ]);
      return {
        content: [
          "REA (Reverse Engineer Anything) Environment:",
          `- rea-agents: ${reaBin ?? "not installed (npm install -g rea-agents)"}`,
          `- otool: ${otool ?? "n/a"}`,
          `- nm: ${nm ?? "n/a"}`,
          `- strings: ${stringsBin ?? "n/a"}`,
          `- frida: ${frida ?? "not installed"}`,
          `- adb: ${adb ?? "not installed"}`,
        ].join("\n"),
        metadata: { reaBin, otool, nm, stringsBin, frida, adb },
      };
    }

    if (!args.targetPath?.trim()) {
      return { content: "targetPath is required for this REA action.", isError: true };
    }
    const abs = resolveSafePath(ctx.workspaceDir, args.targetPath, ctx.allowedDirs);

    if (args.action === "analyze_har") {
      const raw = await readFile(abs, "utf8");
      const parsed = JSON.parse(raw) as {
        log?: {
          entries?: Array<{
            request?: { method?: string; url?: string };
            response?: { status?: number; content?: { mimeType?: string; size?: number } };
            time?: number;
          }>;
        };
      };
      const entries = parsed.log?.entries ?? [];
      const lines = entries.slice(0, 60).map((e, i) => {
        const m = e.request?.method ?? "GET";
        const u = (e.request?.url ?? "").slice(0, 140);
        const st = e.response?.status ?? 0;
        const mime = e.response?.content?.mimeType ?? "";
        return `${i + 1}. [${st}] ${m} ${u}${mime ? ` (${mime})` : ""}`;
      });
      return {
        content: `HAR capture "${args.targetPath}" (${entries.length} request(s)):\n${lines.join("\n") || "(empty HAR)"}`,
        metadata: { entryCount: entries.length },
      };
    }

    if (args.action === "analyze_js") {
      if (reaBin) {
        const res = await execBin(reaBin, ["analyze-javascript-application", abs, "--json"], {
          cwd: ctx.workspaceDir,
          timeoutMs: 45_000,
        });
        if (res.ok && res.stdout.trim()) {
          return {
            content: `REA JS Analysis (${args.targetPath}):\n${res.stdout.slice(0, 16_000)}`,
            metadata: { tool: "rea-agents" },
          };
        }
      }
      // Graceful built-in JS bundle/directory summary fallback
      const st = await stat(abs);
      if (st.isDirectory()) {
        const files = await readdir(abs);
        return {
          content: `JS Application Directory "${args.targetPath}" (${files.length} top-level entries):\n${files.slice(0, 50).join("\n")}\n\nNote: Install rea-agents (\`npm i -g rea-agents\`) for deep bundle graph extraction.`,
        };
      }
      const txt = await readFile(abs, "utf8");
      const imports = Array.from(txt.matchAll(/(?:import\s+[^;]+from\s+["']([^"']+)["']|require\(["']([^"']+)["']\))/g))
        .map((m) => m[1] || m[2])
        .slice(0, 40);
      return {
        content: `JS Artifact "${args.targetPath}" (${txt.length} chars)\nDetected imports/requires (${imports.length}):\n${imports.join(", ") || "(none)"}`,
      };
    }

    // inspect_binary (authorized local binary inspection via file / otool)
    const fileBin = await resolveExecutable("file");
    const otoolBin = await resolveExecutable("otool");
    const parts: string[] = [];
    if (fileBin) {
      const f = await execBin(fileBin, [abs]);
      if (f.stdout.trim()) parts.push(`file: ${f.stdout.trim()}`);
    }
    if (otoolBin && process.platform === "darwin") {
      const libs = await execBin(otoolBin, ["-L", abs]);
      if (libs.ok && libs.stdout.trim()) parts.push(`Linked libraries (otool -L):\n${libs.stdout.trim().slice(0, 4000)}`);
    }
    return {
      content: parts.join("\n\n") || `Inspected binary "${args.targetPath}" (${(await stat(abs)).size} bytes).`,
    };
  },
};

/* ── Tool 2: Remotion (remotion-dev/remotion) ───────────────────────── */

export const remotionStudioTool: ToolDefinition<{
  action: "scaffold" | "render";
  dir?: string;
  title?: string;
  subtitle?: string;
  compositionId?: string;
  outputFile?: string;
  fps?: number;
  durationInFrames?: number;
}> = {
  name: "remotion_studio",
  description:
    "Scaffold a ready-to-render Remotion (github.com/remotion-dev/remotion) React/TypeScript video project or render a composition to MP4/WebM/GIF.",
  readOnly: false,
  timeoutMs: 120_000,
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["scaffold", "render"], description: "Scaffold a new Remotion project or render an existing composition." },
      dir: { type: "string", description: "Project subdirectory inside workspace (default 'remotion-video')." },
      title: { type: "string", description: "Main title text for scaffolded video composition." },
      subtitle: { type: "string", description: "Subtitle text for scaffolded video composition." },
      compositionId: { type: "string", description: "Composition ID to render (default 'MainVideo')." },
      outputFile: { type: "string", description: "Output file path relative to project dir (default 'out/video.mp4')." },
      fps: { type: "integer", description: "Frames per second (default 30)." },
      durationInFrames: { type: "integer", description: "Total frames (default 150 = 5s at 30fps)." },
    },
    required: ["action"],
  },
  async execute(args, ctx) {
    const relDir = args.dir?.trim() || "remotion-video";
    const projectDir = resolveSafePath(ctx.workspaceDir, relDir, ctx.allowedDirs);

    if (args.action === "scaffold") {
      const fps = Math.max(15, Math.min(args.fps ?? 30, 60));
      const frames = Math.max(30, Math.min(args.durationInFrames ?? 150, 3600));
      const title = args.title?.trim() || "Built with LightCode4";
      const subtitle = args.subtitle?.trim() || "Programmatic React Video powered by Remotion";
      const srcDir = path.join(projectDir, "src");
      await mkdir(srcDir, { recursive: true });

      const pkg = {
        name: path.basename(projectDir),
        version: "1.0.0",
        private: true,
        scripts: {
          studio: "remotion studio src/index.ts",
          render: "remotion render src/index.ts MainVideo out/video.mp4",
        },
        dependencies: {
          react: "^19.0.0",
          "react-dom": "^19.0.0",
          remotion: "^4.0.0",
        },
        devDependencies: {
          "@remotion/cli": "^4.0.0",
          typescript: "^5.7.0",
        },
      };

      const indexTs = `import { registerRoot } from "remotion";\nimport { RemotionRoot } from "./Root";\n\nregisterRoot(RemotionRoot);\n`;
      const rootTsx = `import React from "react";
import { Composition } from "remotion";
import { MainVideo, type MainVideoProps } from "./MainVideo";

export const RemotionRoot: React.FC = () => {
  return (
    <Composition<MainVideoProps>
      id="MainVideo"
      component={MainVideo}
      durationInFrames={${frames}}
      fps={${fps}}
      width={1920}
      height={1080}
      defaultProps={{
        title: ${JSON.stringify(title)},
        subtitle: ${JSON.stringify(subtitle)},
      }}
    />
  );
};
`;
      const mainVideoTsx = `import React from "react";
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";

export interface MainVideoProps {
  title: string;
  subtitle: string;
}

export const MainVideo: React.FC<MainVideoProps> = ({ title, subtitle }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const entrance = spring({ frame, fps, config: { damping: 14, stiffness: 110 } });
  const opacity = interpolate(frame, [0, 18], [0, 1], { extrapolateRight: "clamp" });
  const translateY = interpolate(entrance, [0, 1], [48, 0]);

  return (
    <AbsoluteFill
      style={{
        background: "radial-gradient(circle at 30% 20%, #272219 0%, #11100d 70%)",
        color: "#f5f1e6",
        fontFamily: "system-ui, -apple-system, sans-serif",
        alignItems: "center",
        justifyContent: "center",
        padding: 80,
      }}
    >
      <div style={{ opacity, transform: \`translateY(\${translateY}px)\`, textAlign: "center", maxWidth: 1400 }}>
        <h1 style={{ fontSize: 92, fontWeight: 700, letterSpacing: "-0.03em", margin: 0, color: "#dfbd69" }}>
          {title}
        </h1>
        <p style={{ fontSize: 36, color: "#c9c2b2", marginTop: 24 }}>{subtitle}</p>
      </div>
    </AbsoluteFill>
  );
};
`;

      await Promise.all([
        writeFile(path.join(projectDir, "package.json"), JSON.stringify(pkg, null, 2) + "\n", "utf8"),
        writeFile(path.join(srcDir, "index.ts"), indexTs, "utf8"),
        writeFile(path.join(srcDir, "Root.tsx"), rootTsx, "utf8"),
        writeFile(path.join(srcDir, "MainVideo.tsx"), mainVideoTsx, "utf8"),
      ]);

      return {
        content: [
          `Scaffolded Remotion video project at "${relDir}/" (${fps} fps, ${frames} frames = ${(frames / fps).toFixed(1)}s):`,
          `- ${relDir}/package.json`,
          `- ${relDir}/src/index.ts`,
          `- ${relDir}/src/Root.tsx`,
          `- ${relDir}/src/MainVideo.tsx`,
          "",
          `Next: install deps (\`cd ${relDir} && npm install\`) then run \`npm run studio\` or \`npm run render\`.`,
        ].join("\n"),
        metadata: { dir: relDir, fps, durationInFrames: frames },
      };
    }

    // action === "render"
    const npxBin = await resolveExecutable("npx");
    if (!npxBin) return { content: "npx not found on PATH; install Node.js to render Remotion videos.", isError: true };
    const comp = args.compositionId?.trim() || "MainVideo";
    const outFile = args.outputFile?.trim() || "out/video.mp4";
    const res = await execBin(npxBin, ["remotion", "render", "src/index.ts", comp, outFile], {
      cwd: projectDir,
      timeoutMs: 115_000,
    });
    return {
      content: res.ok
        ? `Rendered Remotion composition "${comp}" to "${path.join(relDir, outFile)}".\n${res.stdout.slice(-1500)}`
        : `Remotion render failed (exit ${res.code}):\n${(res.stderr || res.stdout).slice(-2000)}`,
      isError: !res.ok,
    };
  },
};

/* ── Tool 3: Claude Video /watch (bradautomates/claude-video) ───────── */

export const watchVideoTool: ToolDefinition<{
  source: string;
  frameCount?: number;
}> = {
  name: "watch_video",
  description:
    "Watch a local video file (.mp4, .mov, .webm, .mkv) or video URL (claude-video /watch pipeline): extracts timestamped keyframes via ffmpeg + companion transcript so vision models can analyze the video.",
  readOnly: true,
  timeoutMs: 90_000,
  parameters: {
    type: "object",
    properties: {
      source: { type: "string", description: "Workspace-relative path to a video file, or an http(s) video URL." },
      frameCount: { type: "integer", description: "Number of evenly spaced keyframes to extract (default 4, max 8)." },
    },
    required: ["source"],
  },
  async execute(args, ctx) {
    const ffBins = await resolveFfmpegBinaries();
    const ffmpegBin = ffBins.ffmpegPath ?? (await resolveExecutable("ffmpeg"));
    const ffprobeBin = ffBins.ffprobePath ?? (await resolveExecutable("ffprobe"));
    const ytDlpBin = await resolveExecutable("yt-dlp");
    const maxFrames = Math.max(1, Math.min(args.frameCount ?? 4, 8));
    const isUrl = /^https?:\/\//i.test(args.source.trim());

    const outDir = path.join(path.resolve(ctx.workspaceDir), ".harness", "video-frames", `vid_${Date.now()}`);
    await mkdir(outDir, { recursive: true });

    let videoAbs = "";
    let transcript = "";

    if (isUrl) {
      if (!ytDlpBin) {
        return {
          content: `Cannot download URL "${args.source}": \`yt-dlp\` is not installed. Run \`brew install yt-dlp\` to watch YouTube/Loom/web videos.`,
          isError: true,
        };
      }
      const dl = await execBin(
        ytDlpBin,
        [
          "-f",
          "mp4/best[height<=720]",
          "--write-auto-sub",
          "--sub-format",
          "vtt",
          "-o",
          path.join(outDir, "source.%(ext)s"),
          args.source.trim(),
        ],
        { cwd: outDir, timeoutMs: 60_000 },
      );
      if (!dl.ok) {
        return { content: `yt-dlp failed: ${(dl.stderr || dl.stdout).slice(0, 1200)}`, isError: true };
      }
      const files = await readdir(outDir);
      const vidFile = files.find((f) => /\.(mp4|webm|mkv|mov)$/i.test(f));
      const subFile = files.find((f) => /\.(vtt|srt)$/i.test(f));
      if (!vidFile) return { content: "yt-dlp completed but no video file was found.", isError: true };
      videoAbs = path.join(outDir, vidFile);
      if (subFile) transcript = (await readFile(path.join(outDir, subFile), "utf8")).slice(0, 12_000);
    } else {
      videoAbs = resolveSafePath(ctx.workspaceDir, args.source, ctx.allowedDirs);
      // Check for companion .vtt or .srt transcript next to the local video
      const stem = videoAbs.replace(/\.[^.]+$/, "");
      for (const ext of [".vtt", ".srt", ".txt"]) {
        try {
          transcript = (await readFile(stem + ext, "utf8")).slice(0, 12_000);
          break;
        } catch {}
      }
    }

    let durationSec = 0;
    let resolution = "";
    if (ffprobeBin) {
      const probe = await execBin(ffprobeBin, [
        "-v",
        "error",
        "-show_entries",
        "format=duration:stream=width,height,codec_type",
        "-of",
        "json",
        videoAbs,
      ]);
      if (probe.ok) {
        try {
          const parsed = JSON.parse(probe.stdout) as {
            format?: { duration?: string };
            streams?: Array<{ codec_type?: string; width?: number; height?: number }>;
          };
          durationSec = Number(parsed.format?.duration ?? 0) || 0;
          const vs = (parsed.streams ?? []).find((s) => s.codec_type === "video");
          if (vs?.width && vs?.height) resolution = `${vs.width}x${vs.height}`;
        } catch {}
      }
    }

    const framePaths: string[] = [];
    let firstAttachment: ImageAttachment | undefined;

    if (ffmpegBin) {
      const step = durationSec > 0 ? durationSec / (maxFrames + 1) : 1;
      for (let i = 1; i <= maxFrames; i++) {
        const ts = durationSec > 0 ? Number((step * i).toFixed(2)) : (i - 1);
        const frameFile = path.join(outDir, `frame_${String(i).padStart(2, "0")}_${Math.round(ts)}s.jpg`);
        const ex = await execBin(
          ffmpegBin,
          ["-y", "-ss", String(ts), "-i", videoAbs, "-frames:v", "1", "-vf", "scale='min(960,iw)':-2", "-q:v", "4", frameFile],
          { timeoutMs: 20_000 },
        );
        if (ex.ok) {
          try {
            const buf = await readFile(frameFile);
            if (buf.byteLength > 0) {
              const relFrame = path.relative(path.resolve(ctx.workspaceDir), frameFile);
              framePaths.push(relFrame);
              if (!firstAttachment) {
                firstAttachment = {
                  kind: "image",
                  mimeType: "image/jpeg",
                  dataBase64: buf.toString("base64"),
                  name: path.basename(frameFile),
                };
              }
            }
          } catch {}
        }
      }
    }

    const summary = [
      `Watched video "${args.source}"${resolution ? ` (${resolution}` : ""}${durationSec ? `${resolution ? ", " : " ("}${durationSec.toFixed(1)}s)` : resolution ? ")" : ""}:`,
      framePaths.length
        ? `Extracted ${framePaths.length} timestamped keyframe(s) (inspect any additional frame with read_file):\n${framePaths.map((f) => `  - ${f}`).join("\n")}`
        : ffmpegBin
          ? "Could not extract keyframes from this stream."
          : "Install ffmpeg (`brew install ffmpeg`) to extract visual keyframes.",
      transcript ? `\nTranscript excerpt:\n${transcript.slice(0, 6000)}` : "\n(No companion .vtt/.srt transcript found.)",
    ].join("\n");

    return {
      content: summary,
      metadata: {
        durationSec,
        resolution,
        frames: framePaths,
        hasTranscript: Boolean(transcript),
        attachment: firstAttachment,
      },
    };
  },
};

/* ── Tool 4: Agent Reach (Panniantong/agent-reach) ──────────────────── */

export const agentReachTool: ToolDefinition<{
  action: "doctor" | "read" | "search";
  target?: string;
  limit?: number;
}> = {
  name: "agent_reach",
  description:
    "Use Agent Reach (github.com/Panniantong/agent-reach) to inspect channel health (doctor), read a URL/social post/YouTube/GitHub page (read), or search across the web (search). Falls back cleanly to built-in web tools if agent-reach CLI is not installed yet.",
  readOnly: true,
  timeoutMs: 45_000,
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["doctor", "read", "search"], description: "Action to perform." },
      target: { type: "string", description: "URL to read or search query string." },
      limit: { type: "integer", description: "Max search results (default 5)." },
    },
    required: ["action"],
  },
  async execute(args, ctx) {
    const arBin = await resolveExecutable("agent-reach");
    if (args.action === "doctor") {
      if (arBin) {
        const res = await execBin(arBin, ["doctor"], { cwd: ctx.workspaceDir });
        return { content: (res.stdout || res.stderr || "agent-reach doctor completed.").slice(0, 8000) };
      }
      const uv = await resolveExecutable("uv");
      return {
        content: [
          "Agent Reach CLI is not installed yet (built-in web_search & fetch_url fallback is active).",
          `uv available: ${uv ?? "no"}`,
          "Install with:",
          "  uv tool install https://github.com/Panniantong/Agent-Reach/releases/latest/download/agent-reach.zip",
          "  agent-reach setup",
        ].join("\n"),
      };
    }

    if (!args.target?.trim()) {
      return { content: "target (URL or query) is required.", isError: true };
    }

    if (arBin) {
      const cliArgs = args.action === "read" ? ["read", args.target.trim()] : ["search", args.target.trim()];
      const res = await execBin(arBin, cliArgs, { cwd: ctx.workspaceDir });
      if (res.ok && res.stdout.trim()) {
        return { content: res.stdout.slice(0, 16_000), metadata: { backend: "agent-reach" } };
      }
    }

    // Seamless fallback to LightCode4 built-in web tools
    if (args.action === "read") {
      return fetchUrlTool.execute({ url: args.target.trim() }, ctx);
    }
    return webSearchTool.execute({ query: args.target.trim(), maxResults: args.limit ?? 5 }, ctx);
  },
};

/* ── Tool 5: Graphify (Graphify-Labs/graphify) ──────────────────────── */

interface GraphifyNode {
  id: string;
  label?: string;
  source_file?: string;
  file_type?: string;
  community?: number;
}

interface GraphifyEdge {
  source: string;
  target: string;
  relation?: string;
}

async function loadGraphJson(
  workspaceDir: string,
  graphPath?: string,
  allowedDirs?: string[],
): Promise<{ abs: string; nodes: GraphifyNode[]; links: GraphifyEdge[] } | null> {
  const rel = graphPath?.trim() || path.join("graphify-out", "graph.json");
  const abs = resolveSafePath(workspaceDir, rel, allowedDirs);
  try {
    const raw = await readFile(abs, "utf8");
    const parsed = JSON.parse(raw) as { nodes?: GraphifyNode[]; links?: GraphifyEdge[]; edges?: GraphifyEdge[] };
    return {
      abs,
      nodes: Array.isArray(parsed.nodes) ? parsed.nodes : [],
      links: Array.isArray(parsed.links) ? parsed.links : Array.isArray(parsed.edges) ? parsed.edges : [],
    };
  } catch {
    return null;
  }
}

export const graphifyGraphTool: ToolDefinition<{
  action: "build" | "stats" | "god_nodes" | "query" | "explain" | "path";
  targetPath?: string;
  graphPath?: string;
  query?: string;
  node?: string;
  from?: string;
  to?: string;
  topK?: number;
}> = {
  name: "graphify_graph",
  description:
    "Build or query a Graphify codebase knowledge graph (github.com/Graphify-Labs/graphify — graphify-out/graph.json): build/update AST graph, inspect stats & god_nodes, search nodes, explain neighbors, or compute shortest path between two symbols.",
  readOnly: false,
  timeoutMs: 90_000,
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["build", "stats", "god_nodes", "query", "explain", "path"],
        description: "Graphify action to perform.",
      },
      targetPath: { type: "string", description: "Target folder to index when action='build' (default '.')." },
      graphPath: { type: "string", description: "Path to graph.json (default 'graphify-out/graph.json')." },
      query: { type: "string", description: "Search term when action='query'." },
      node: { type: "string", description: "Node label or ID when action='explain'." },
      from: { type: "string", description: "Start node label/ID when action='path'." },
      to: { type: "string", description: "Target node label/ID when action='path'." },
      topK: { type: "integer", description: "Max results to return (default 10)." },
    },
    required: ["action"],
  },
  async execute(args, ctx) {
    const gBin = await resolveExecutable("graphify");
    const limit = Math.max(1, Math.min(args.topK ?? 10, 50));

    if (args.action === "build") {
      if (!gBin) {
        return {
          content: 'Graphify CLI is not installed yet. Install with: `uv tool install "graphifyy[mcp]"`',
          isError: true,
        };
      }
      const target = args.targetPath?.trim() || ".";
      const absTarget = resolveSafePath(ctx.workspaceDir, target, ctx.allowedDirs);
      const res = await execBin(gBin, ["update", absTarget, "--force"], {
        cwd: ctx.workspaceDir,
        timeoutMs: 85_000,
      });
      const loaded = await loadGraphJson(ctx.workspaceDir, args.graphPath, ctx.allowedDirs);
      if (loaded) {
        return {
          content: `Graphify updated ${path.relative(ctx.workspaceDir, loaded.abs)}: ${loaded.nodes.length} nodes, ${loaded.links.length} edges.\n${(res.stdout || res.stderr).slice(0, 2000)}`,
          metadata: { nodes: loaded.nodes.length, edges: loaded.links.length },
        };
      }
      return {
        content: res.ok
          ? (res.stdout || "Graphify build completed.").slice(0, 4000)
          : `Graphify build failed (exit ${res.code}): ${(res.stderr || res.stdout).slice(0, 2000)}`,
        isError: !res.ok,
      };
    }

    const loaded = await loadGraphJson(ctx.workspaceDir, args.graphPath, ctx.allowedDirs);
    if (!loaded) {
      return {
        content: `No Graphify graph found at "${args.graphPath || "graphify-out/graph.json"}". Run \`graphify_graph\` with \`action: "build"\` first.`,
        isError: true,
      };
    }

    const degree = new Map<string, number>();
    const adj = new Map<string, Array<{ neighbor: string; relation: string }>>();
    for (const n of loaded.nodes) {
      degree.set(n.id, 0);
      adj.set(n.id, []);
    }
    for (const e of loaded.links) {
      degree.set(e.source, (degree.get(e.source) ?? 0) + 1);
      degree.set(e.target, (degree.get(e.target) ?? 0) + 1);
      adj.get(e.source)?.push({ neighbor: e.target, relation: e.relation ?? "related" });
      adj.get(e.target)?.push({ neighbor: e.source, relation: e.relation ?? "related" });
    }
    const byId = new Map(loaded.nodes.map((n) => [n.id, n]));
    const findNode = (term: string): GraphifyNode | undefined => {
      const q = term.trim().toLowerCase();
      return (
        loaded.nodes.find((n) => n.id.toLowerCase() === q || (n.label ?? "").toLowerCase() === q) ??
        loaded.nodes.find((n) => (n.label ?? "").toLowerCase().includes(q) || n.id.toLowerCase().includes(q))
      );
    };

    if (args.action === "stats" || args.action === "god_nodes") {
      const communities = new Set(loaded.nodes.map((n) => n.community).filter((c) => c !== undefined));
      const ranked = loaded.nodes
        .slice()
        .sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0))
        .slice(0, limit);
      const hubLines = ranked.map(
        (n, i) =>
          `${i + 1}. ${n.label || n.id} (degree=${degree.get(n.id) ?? 0}${n.source_file ? `, file=${n.source_file}` : ""})`,
      );
      return {
        content: [
          `Graphify Knowledge Graph (${loaded.nodes.length} nodes, ${loaded.links.length} edges, ${communities.size} communities):`,
          "Top hub / god nodes:",
          ...hubLines,
        ].join("\n"),
        metadata: { nodes: loaded.nodes.length, edges: loaded.links.length, communities: communities.size, topNodes: ranked },
      };
    }

    if (args.action === "query") {
      const q = (args.query ?? "").trim().toLowerCase();
      if (!q) return { content: "query is required for action='query'.", isError: true };
      const matches = loaded.nodes
        .filter(
          (n) =>
            (n.label ?? "").toLowerCase().includes(q) ||
            n.id.toLowerCase().includes(q) ||
            (n.source_file ?? "").toLowerCase().includes(q),
        )
        .sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0))
        .slice(0, limit);
      return {
        content: matches.length
          ? `Graphify query "${args.query}" (${matches.length} match(es)):\n` +
            matches
              .map(
                (n) =>
                  `- ${n.label || n.id} [deg=${degree.get(n.id) ?? 0}]${n.source_file ? ` (${n.source_file})` : ""}`,
              )
              .join("\n")
          : `No nodes matching "${args.query}" in graph.json.`,
        metadata: { matches },
      };
    }

    if (args.action === "explain") {
      const target = args.node?.trim() || args.query?.trim() || "";
      if (!target) return { content: "node is required for action='explain'.", isError: true };
      if (gBin) {
        const res = await execBin(gBin, ["explain", target, "--graph", loaded.abs], { cwd: ctx.workspaceDir });
        if (res.ok && res.stdout.trim()) return { content: res.stdout.slice(0, 8000) };
      }
      const n = findNode(target);
      if (!n) return { content: `Node "${target}" not found in graph.json.`, isError: true };
      const neigh = (adj.get(n.id) ?? []).slice(0, 20);
      return {
        content: [
          `Node: ${n.label || n.id}${n.source_file ? ` (${n.source_file})` : ""}`,
          `Connections (${neigh.length}):`,
          ...neigh.map((x) => {
            const nb = byId.get(x.neighbor);
            return `  - [${x.relation}] ${nb?.label || x.neighbor}${nb?.source_file ? ` (${nb.source_file})` : ""}`;
          }),
        ].join("\n"),
      };
    }

    // action === "path" (BFS shortest path over graph.json)
    const fromTerm = args.from?.trim() || "";
    const toTerm = args.to?.trim() || "";
    if (!fromTerm || !toTerm) return { content: "from and to are required for action='path'.", isError: true };
    const startNode = findNode(fromTerm);
    const endNode = findNode(toTerm);
    if (!startNode || !endNode) {
      return { content: `Could not locate nodes "${fromTerm}" / "${toTerm}" in graph.json.`, isError: true };
    }
    const visited = new Set<string>([startNode.id]);
    const prev = new Map<string, { id: string; rel: string }>();
    const queue: string[] = [startNode.id];
    let found = false;
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (cur === endNode.id) {
        found = true;
        break;
      }
      for (const edge of adj.get(cur) ?? []) {
        if (!visited.has(edge.neighbor)) {
          visited.add(edge.neighbor);
          prev.set(edge.neighbor, { id: cur, rel: edge.relation });
          queue.push(edge.neighbor);
        }
      }
    }
    if (!found) {
      return { content: `No path found between "${startNode.label || startNode.id}" and "${endNode.label || endNode.id}".` };
    }
    const chain: string[] = [];
    let cursor = endNode.id;
    while (cursor !== startNode.id) {
      const step = prev.get(cursor)!;
      const curLabel = byId.get(cursor)?.label || cursor;
      chain.unshift(`--[${step.rel}]--> ${curLabel}`);
      cursor = step.id;
    }
    chain.unshift(startNode.label || startNode.id);
    return { content: `Shortest path (${chain.length - 1} hop(s)):\n${chain.join(" ")}` };
  },
};

export function createEcosystemTools(): ToolDefinition[] {
  return [
    reaAnalyzeTool as ToolDefinition,
    remotionStudioTool as ToolDefinition,
    watchVideoTool as ToolDefinition,
    agentReachTool as ToolDefinition,
    graphifyGraphTool as ToolDefinition,
  ];
}
