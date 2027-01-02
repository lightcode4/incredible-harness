/**
 * FR-L12 · In-lane platform help: "How <lane> works on a Mac".
 *
 * The help a user needs is the help they need *where they are standing* — inside
 * the lane, before they press Run — and it has to answer the three questions that
 * actually decide whether a button will work:
 *
 *   what runs on this machine · what needs something installed first · what leaves
 *   the machine (and with which key)
 *
 * So each lane declares its real engine contract (the same binaries the lane code
 * itself probes), and the answer is generated from a live check, not a brochure.
 * If rembg is not on PATH, the lane says so and prints the install line; it never
 * claims a local lane is ready when it would 503.
 */

export type LaneEngineKind = "binary" | "env-cli" | "builtin";

export interface LaneEngine {
  kind: LaneEngineKind;
  /** Binaries the lane code actually probes, in preference order. */
  bins: string[];
  /** Env var that overrides the binary (operator's own CLI). */
  envVar?: string;
  /** What the engine does, in one clause. */
  does: string;
}

export interface LaneDef {
  id: string;
  label: string;
  engine: LaneEngine;
  /** One-time install instruction per platform, in the shell the user has. */
  install: Record<"macos" | "win32" | "linux", string>;
  /** Lane-specific note worth saying before the first run. */
  note?: string;
}

const MAC_DEFAULT = "nothing to install; it ships in this app";

export const LANES: LaneDef[] = [
  {
    id: "cutout",
    label: "Cutout",
    engine: { kind: "binary", bins: ["rembg"], does: "removes the background with a local U²-Net/RMBG model" },
    install: {
      macos: "pip3 install rembg   (or: brew install python && pip3 install \"rembg[cpu]\")",
      win32: "py -m pip install rembg",
      linux: "pip3 install rembg",
    },
    note: "The first run downloads the removal model once (about 0.2 GB) into your home folder.",
  },
  {
    id: "enhance",
    label: "Enhance",
    engine: {
      kind: "binary",
      bins: ["realesrgan-ncnn-vulkan", "realesrgan"],
      does: "upscales 2×/4× with Real-ESRGAN on the GPU",
    },
    install: {
      macos: "brew install realesrgan-ncnn-vulkan   (Apple Silicon builds are published by the project)",
      win32: "download the realesrgan-ncnn-vulkan release zip and add it to PATH",
      linux: "download the realesrgan-ncnn-vulkan release, or pip3 install realesrgan",
    },
    note: "Runs on Metal on Apple Silicon; CPU-only machines are slower but work.",
  },
  {
    id: "extend",
    label: "Extend",
    engine: { kind: "env-cli", bins: ["sd-outpaint", "outpaint"], envVar: "HARNESS_OUTPAINT_CLI", does: "outpaints a larger canvas" },
    install: {
      macos: "point HARNESS_OUTPAINT_CLI at your own outpaint CLI (no standard Mac binary exists)",
      win32: "point HARNESS_OUTPAINT_CLI at your own outpaint CLI",
      linux: "point HARNESS_OUTPAINT_CLI at your own outpaint CLI",
    },
    note: "There is no single standard outpaint binary, so this lane expects you to name one. Its contract: <input> -o <output> -f <factor>.",
  },
  {
    id: "scene",
    label: "Scene",
    engine: { kind: "builtin", bins: [], does: "composites a foreground over a background with the bundled renderer" },
    install: { macos: MAC_DEFAULT, win32: MAC_DEFAULT, linux: MAC_DEFAULT },
  },
  {
    id: "sound",
    label: "Sound",
    engine: { kind: "binary", bins: ["stable-audio", "audiogen", "musicgen"], envVar: "HARNESS_SOUND_CLI", does: "renders a clip from a text prompt" },
    install: {
      macos: "set HARNESS_SOUND_CLI to a text-to-audio CLI (stable-audio / audiogen / musicgen)",
      win32: "set HARNESS_SOUND_CLI to a text-to-audio CLI",
      linux: "set HARNESS_SOUND_CLI to a text-to-audio CLI, or add one of those binaries to PATH",
    },
    note: "The lane runs the CLI you name with: <prompt> -o <output> --seconds N.",
  },
  {
    id: "threeD",
    label: "3D",
    engine: { kind: "binary", bins: ["triposr", "tripo", "hunyuan3d", "trellis"], envVar: "HARNESS_3D_CLI", does: "turns one reference image into a .glb mesh" },
    install: {
      macos: "set HARNESS_3D_CLI to an image-to-3D CLI (TripoSR / Hunyuan3D / TRELLIS)",
      win32: "set HARNESS_3D_CLI to an image-to-3D CLI",
      linux: "set HARNESS_3D_CLI, or put triposr / hunyuan3d on PATH",
    },
    note: "TripoSR on an 8B-class Mac GPU takes tens of seconds per mesh; the first run also fetches weights.",
  },
  {
    id: "character",
    label: "Character",
    engine: { kind: "builtin", bins: [], does: "saves a named subject from your reference photos" },
    install: { macos: MAC_DEFAULT, win32: MAC_DEFAULT, linux: MAC_DEFAULT },
    note: "Training the LoRA is a separate step that runs on this machine; the card stays a record until you train it.",
  },
];

export function laneById(id: string): LaneDef | undefined {
  const key = String(id || "").trim();
  if (!key) return undefined;
  const lower = key.toLowerCase();
  return LANES.find((l) => l.id.toLowerCase() === lower);
}

function platformKey(platform: string): "macos" | "win32" | "linux" {
  const p = String(platform || "").toLowerCase();
  // "darwin" contains "win" — check it first, or every Mac is told to install on
  // Windows.
  if (p.includes("darwin") || p.includes("mac") || p.includes("osx") || p.includes("apple")) return "macos";
  if (p.includes("win")) return "win32";
  if (p.includes("linux")) return "linux";
  return "macos";
}

function platformName(platform: string): string {
  const k = platformKey(platform);
  return k === "macos" ? "a Mac" : k === "win32" ? "Windows" : "Linux";
}

export interface LaneHelpInput {
  /** Absolute path of the resolved engine, or null when nothing was found. */
  enginePath: string | null;
  /** Process platform, so the title and install line match the machine. */
  platform: string;
  /** Env override value, when the lane honours one. */
  envOverride?: string;
}

export type LaneHelpSectionKind = "local" | "install" | "cloud" | "note";

export interface LaneHelpSection {
  kind: LaneHelpSectionKind;
  label: string;
  text: string;
}

export interface LaneHelp {
  id: string;
  label: string;
  title: string;
  /** True only when the lane can actually run right now. */
  ready: boolean;
  /** One line under the title: the honest state. */
  status: string;
  enginePath: string | null;
  sections: LaneHelpSection[];
}

/**
 * Build the popover content for one lane. Pure apart from the values passed in, so
 * the "ready" claim is testable against both outcomes.
 */
export function buildLaneHelp(lane: LaneDef, input: LaneHelpInput): LaneHelp {
  const platform = platformKey(input.platform);
  const sections: LaneHelpSection[] = [];
  const ready = lane.engine.kind === "builtin" ? true : Boolean(input.enginePath);

  if (lane.engine.kind === "builtin") {
    sections.push({ kind: "local", label: "Runs on this machine", text: lane.engine.does + ", with nothing to install." });
  } else if (input.enginePath) {
    sections.push({
      kind: "local",
      label: "Runs on this machine",
      text: lane.engine.does + ", through " + input.enginePath + ". Your images never leave the computer.",
    });
  } else {
    sections.push({
      kind: "install",
      label: "Needs an engine first",
      text:
        "Not found on this computer. " +
        lane.install[platform] +
        (lane.engine.envVar ? ". " + lane.engine.envVar + " overrides the lookup entirely." : "."),
    });
  }

  if (lane.engine.kind !== "builtin" && !input.enginePath && input.envOverride) {
    // An override was set but did not resolve: say that rather than "not found".
    sections[sections.length - 1] = {
      kind: "install",
      label: "Engine path does not resolve",
      text: lane.engine.envVar + " is set to " + input.envOverride + ", which is not an executable file.",
    };
  } else if (lane.engine.kind !== "builtin" && input.enginePath) {
    sections.push({ kind: "local", label: "Already installed", text: "Found " + input.enginePath + " on this computer." });
  }

  if (lane.note) sections.push({ kind: "note", label: "Before the first run", text: lane.note });

  // Every lane in this build is local-only, so this section is a promise rather
  // than a menu. If a lane ever gains a cloud path, it must override this line —
  // the test asserts the local-only sentence for every lane, so a silent cloud
  // fallback cannot appear without the help changing with it.
  sections.push({
    kind: "cloud",
    label: "What leaves this machine",
    text: "Nothing in this lane. It runs on this computer; no key is used and no image is uploaded.",
  });

  const status = ready
    ? lane.engine.kind === "builtin"
      ? "Ready — built in, nothing to install."
      : "Ready — engine found at " + input.enginePath + "."
    : "Not ready — " + (lane.engine.envVar ? "install an engine or set " + lane.engine.envVar + "." : "install the engine named below.");

  return {
    id: lane.id,
    label: lane.label,
    title: "How " + lane.label + " works on " + platformName(input.platform),
    ready,
    status,
    enginePath: input.enginePath,
    sections,
  };
}
