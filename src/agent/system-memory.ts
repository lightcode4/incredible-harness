// Live system-memory reading for the dashboard RAM meter.
//
// os.freemem() on macOS reports only truly free pages and ignores the large
// pool of reclaimable (inactive / purgeable / speculative) memory, so it reads
// ~90%+ "used" at idle and does not match Activity Monitor or LM Studio. On
// darwin we therefore parse `vm_stat` to compute an Activity-Monitor-style
// "available" figure; everywhere else (and if vm_stat fails) we fall back to
// os.freemem(). The parser is split out as a pure function so it can be tested
// without spawning a process.

import { execFile } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface SystemMemory {
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  /** Percent of total RAM in use, 0–100, rounded to one decimal. */
  usedPct: number;
  /** How availableBytes was derived. */
  source: "vm_stat" | "os";
  /** 1-minute load average (Unix only; omitted on Windows). */
  loadavg1?: number;
  cpuCount: number;
}

/**
 * Parse `vm_stat` output into available/used bytes given the machine total.
 * Returns null when the output is unrecognizable (no "Pages free" line).
 *
 * "Available" ≈ free + inactive + speculative + purgeable pages — the pool the
 * OS can hand to a new allocation without swapping, which is what a user cares
 * about when asking "will this model fit?".
 */
export function parseVmStat(
  output: string,
  totalBytes: number,
): { availableBytes: number; usedBytes: number } | null {
  const pageSizeMatch = output.match(/page size of (\d+) bytes/);
  const pageSize = pageSizeMatch ? Number(pageSizeMatch[1]) : 4096;
  const pageCount = (label: string): number | null => {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = output.match(new RegExp(escaped + "\\s*:\\s*(\\d+)\\."));
    return m ? Number(m[1]) : null;
  };
  const free = pageCount("Pages free");
  if (free === null) return null;
  const inactive = pageCount("Pages inactive") ?? 0;
  const speculative = pageCount("Pages speculative") ?? 0;
  const purgeable = pageCount("Pages purgeable") ?? 0;
  const availablePages = free + inactive + speculative + purgeable;
  const availableBytes = availablePages * pageSize;
  const usedBytes = Math.max(0, totalBytes - availableBytes);
  return { availableBytes, usedBytes };
}

function pct(usedBytes: number, totalBytes: number): number {
  if (totalBytes <= 0) return 0;
  return Math.round((usedBytes / totalBytes) * 1000) / 10;
}

export async function readSystemMemory(): Promise<SystemMemory> {
  const totalBytes = os.totalmem();
  const cpuCount = os.cpus().length;
  let loadavg1: number | undefined;
  if (process.platform !== "win32") {
    try {
      const la = os.loadavg()[0];
      if (typeof la === "number" && isFinite(la)) loadavg1 = Math.round(la * 100) / 100;
    } catch {
      /* loadavg unavailable */
    }
  }

  if (process.platform === "darwin") {
    try {
      const { stdout } = await execFileAsync("vm_stat", [], { timeout: 2000 });
      const parsed = parseVmStat(stdout, totalBytes);
      if (parsed) {
        return {
          totalBytes,
          usedBytes: parsed.usedBytes,
          availableBytes: parsed.availableBytes,
          usedPct: pct(parsed.usedBytes, totalBytes),
          source: "vm_stat",
          loadavg1,
          cpuCount,
        };
      }
    } catch {
      /* vm_stat missing or failed: fall through to os.freemem() */
    }
  }

  const freeBytes = os.freemem();
  const usedBytes = Math.max(0, totalBytes - freeBytes);
  return {
    totalBytes,
    usedBytes,
    availableBytes: freeBytes,
    usedPct: pct(usedBytes, totalBytes),
    source: "os",
    loadavg1,
    cpuCount,
  };
}
