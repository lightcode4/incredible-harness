import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, statfs, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { isBlockedWindow } from "./computer-control-guard.ts";
import { CuaConsentPolicy, getFrontmostAppName } from "./cua-consent.ts";
import { createComputerScreenshotTool } from "./tools/computer-use.ts";
import type { ImageAttachment } from "./types.ts";

const run = promisify(execFile);

/** Every part is off until it is switched on by itself. */
export interface WholeComputerConfig {
  enabled: boolean;
  screenCapture?: { enabled: boolean };
  audioInput?: { enabled: boolean; device?: string; sampleRate?: number };
  audioOutput?: { enabled: boolean };
  systemControl?: { enabled: boolean; allowedCommands?: string[] };
}

export interface SystemInfo {
  os: string;
  hostname: string;
  uptimeSeconds: number;
  cpu: { model: string; cores: number; load1m: number | null };
  memory: { totalMB: number; freeMB: number };
  disk: { totalMB: number; freeMB: number } | null;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface WholeComputerDeps {
  platform?: NodeJS.Platform;
  frontmostApp?: () => Promise<string | null>;
  consent?: Pick<CuaConsentPolicy, "evaluate">;
  screenshot?: () => Promise<ImageAttachment>;
}

const MAX_RECORDING_MS = 60_000;
const MAX_PLAYBACK_BYTES = 25 * 1024 * 1024;
const COMMAND_TIMEOUT_MS = 30_000;

export class WholeComputer {
  private readonly config: WholeComputerConfig;
  private readonly deps: WholeComputerDeps;

  constructor(config: WholeComputerConfig, deps: WholeComputerDeps = {}) {
    this.config = config;
    this.deps = deps;
  }

  isComputerAccessEnabled(): boolean {
    return this.config.enabled;
  }

  /**
   * One screenshot as PNG. Refused while a password manager, terminal or other
   * protected app is in front. `delayMs` leaves time to switch to another window.
   */
  async captureScreen(options: { delayMs?: number } = {}): Promise<ImageAttachment> {
    this.require("screenCapture", "Screen capture");
    const delay = clamp(options.delayMs ?? 0, 0, 10_000);
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    await this.assertCapturable();
    if (this.deps.screenshot) return this.deps.screenshot();
    const result = await createComputerScreenshotTool().execute(
      {},
      { workspaceDir: os.tmpdir(), sessionId: "whole-computer", depth: 0 },
    );
    if (typeof result === "string") throw new Error(result);
    const image = result.metadata?.attachment as ImageAttachment | undefined;
    if (result.isError || !image) throw new Error(result.content);
    return image;
  }

  /** Record the microphone and return a WAV file. */
  async captureAudio(durationMs: number): Promise<Buffer> {
    this.require("audioInput", "Microphone recording");
    const seconds = clamp(durationMs, 500, MAX_RECORDING_MS) / 1000;
    const { device, sampleRate } = this.config.audioInput!;
    const source =
      this.platform === "darwin"
        ? ["-f", "avfoundation", "-i", `:${device || "default"}`]
        : this.platform === "linux"
          ? ["-f", "pulse", "-i", device || "default"]
          : null;
    if (!source) throw new Error(`Microphone recording is not supported on ${this.platform}.`);
    return this.inTempDir(async (dir) => {
      const file = path.join(dir, "recording.wav");
      await this.tool(
        process.env.FFMPEG_PATH || "ffmpeg",
        ["-hide_banner", "-loglevel", "error", "-nostdin", ...source, "-t", String(seconds), "-ac", "1", "-ar", String(clamp(sampleRate ?? 16_000, 8_000, 48_000)), file],
        seconds * 1000 + 15_000,
        "Recording needs ffmpeg, which is not installed.",
      );
      return readFile(file);
    });
  }

  /** Play a WAV file through the default speakers; resolves when it has finished. */
  async playAudio(audio: Buffer): Promise<void> {
    this.require("audioOutput", "Audio playback");
    if (audio.byteLength > MAX_PLAYBACK_BYTES) throw new Error("The audio file is larger than 25 MB.");
    if (audio.subarray(0, 4).toString("latin1") !== "RIFF" || audio.subarray(8, 12).toString("latin1") !== "WAVE") {
      throw new Error("Only WAV audio can be played.");
    }
    const player = this.platform === "darwin" ? "/usr/bin/afplay" : this.platform === "linux" ? "paplay" : null;
    if (!player) throw new Error(`Audio playback is not supported on ${this.platform}.`);
    await this.inTempDir(async (dir) => {
      const file = path.join(dir, "sound.wav");
      await writeFile(file, audio);
      await this.tool(player, [file], 10 * 60_000, `Playback needs ${player}, which is not installed.`);
    });
  }

  /**
   * Run a program from the allowed list with your full rights (this is not the
   * sandbox). No shell is involved, so arguments are never expanded or chained.
   */
  async executeSystemCommand(command: string, args: string[] = []): Promise<CommandResult> {
    this.require("systemControl", "Running commands");
    if (!(this.config.systemControl?.allowedCommands ?? []).includes(command)) {
      throw new Error(`"${command}" is not on the list of allowed commands.`);
    }
    try {
      const { stdout, stderr } = await run(command, args, { timeout: COMMAND_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
      return { exitCode: 0, stdout, stderr };
    } catch (error) {
      const e = error as { code?: number | string; stdout?: string; stderr?: string; killed?: boolean };
      if (e.code === "ENOENT") throw new Error(`"${command}" is not installed.`);
      if (e.killed) throw new Error(`"${command}" was stopped after ${COMMAND_TIMEOUT_MS / 1000} seconds.`);
      if (typeof e.code !== "number") throw error;
      return { exitCode: e.code, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
    }
  }

  async getSystemInfo(): Promise<SystemInfo> {
    const cpus = os.cpus();
    const toMB = (bytes: number): number => Math.round(bytes / 1024 / 1024);
    const disk = await statfs(os.homedir()).catch(() => null);
    return {
      os: `${os.type()} ${os.release()} (${os.arch()})`,
      hostname: os.hostname(),
      uptimeSeconds: Math.round(os.uptime()),
      cpu: {
        model: cpus[0]?.model.trim() || "unknown",
        cores: cpus.length,
        // Windows has no load average and always reports zero.
        load1m: process.platform === "win32" ? null : Number((os.loadavg()[0] ?? 0).toFixed(2)),
      },
      memory: { totalMB: toMB(os.totalmem()), freeMB: toMB(os.freemem()) },
      disk: disk ? { totalMB: toMB(disk.blocks * disk.bsize), freeMB: toMB(disk.bavail * disk.bsize) } : null,
    };
  }

  private get platform(): NodeJS.Platform {
    return this.deps.platform ?? process.platform;
  }

  private require(part: "screenCapture" | "audioInput" | "audioOutput" | "systemControl", label: string): void {
    if (!this.config.enabled || !this.config[part]?.enabled) throw new Error(`${label} is turned off.`);
  }

  private async assertCapturable(): Promise<void> {
    if (this.platform !== "darwin") return; // the front app can only be identified on macOS
    const app = await (this.deps.frontmostApp ?? getFrontmostAppName)();
    if (!app) {
      throw new Error(
        "No screenshot was taken: macOS did not say which app is in front. Allow Automation for this app under Privacy & Security.",
      );
    }
    const guard = isBlockedWindow({ appName: app });
    if (guard.blocked) throw new Error(`No screenshot was taken: ${app} is in front and is protected.`);
    const verdict = await (this.deps.consent ?? new CuaConsentPolicy()).evaluate(app);
    if (verdict.decision === "deny") throw new Error(`No screenshot was taken: ${app} is on the blocked app list.`);
  }

  private async tool(command: string, args: string[], timeout: number, missing: string): Promise<void> {
    try {
      await run(command, args, { timeout, maxBuffer: 1024 * 1024 });
    } catch (error) {
      const e = error as { code?: number | string; stderr?: string; message?: string };
      if (e.code === "ENOENT") throw new Error(missing);
      throw new Error((e.stderr || e.message || String(error)).trim().split("\n").slice(-3).join(" "));
    }
  }

  private async inTempDir<T>(work: (dir: string) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-computer-"));
    try {
      return await work(dir);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

function clamp(value: number, min: number, max: number): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min;
}

export function createWholeComputer(
  config: WholeComputerConfig | undefined,
  deps: WholeComputerDeps = {},
): WholeComputer | undefined {
  return config?.enabled ? new WholeComputer(config, deps) : undefined;
}
