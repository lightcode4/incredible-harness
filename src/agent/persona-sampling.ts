/**
 * FR-L02 · Per-persona sampling.
 *
 * A persona is a voice, and a voice that is always at the chat's default
 * temperature is only half a voice: a noir narrator and a code reviewer do not
 * want the same heat. Each persona therefore carries its own sampling, merged
 * over the chat default, and the card explains what it does in one popover
 * instead of leaving the numbers unlabelled.
 *
 * Nothing here is guessed. A value that is missing means "inherit"; a value that
 * is out of range is refused by `validateSampling` rather than clamped silently
 * in the UI, so the card can tell the user what is wrong.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";

export interface PersonaSampling {
  temperature?: number;
  topP?: number;
  /** Upper bound for one reply, in tokens. */
  maxTokens?: number;
}

export interface SamplingLimits {
  temperatureMin: number;
  temperatureMax: number;
  topPMin: number;
  topPMax: number;
  maxTokensMin: number;
  maxTokensMax: number;
}

export const SAMPLING_LIMITS: SamplingLimits = {
  temperatureMin: 0,
  temperatureMax: 2,
  topPMin: 0,
  topPMax: 1,
  maxTokensMin: 16,
  maxTokensMax: 32000,
};

export const SAMPLING_KEYS: Array<keyof PersonaSampling> = ["temperature", "topP", "maxTokens"];

/** The in-card popover, in the order a user asks. */
export const SAMPLING_HELP = [
  "Temperature is heat: 0 repeats the safest phrasing, 1 is the model's usual voice, above 1.2 it starts taking risks with wording.",
  "Top-p is breadth: 1 considers every likely word, 0.9 keeps only the most probable ones, and narrow top-p makes a hot temperature behave.",
  "Max tokens is the reply ceiling, not a target. It stops a persona that rambles from spending the whole turn.",
  "A blank field inherits the chat default, so only the values you set here differ from every other chat.",
].join(" ");

/** Every persona override on disk. A corrupt file is an empty override set, not a crash. */
export async function loadPersonaSampling(workspaceDir: string): Promise<Record<string, PersonaSampling>> {
  try {
    const raw = JSON.parse(await readFile(path.join(workspaceDir, ".harness", "persona-sampling.json"), "utf8")) as Record<string, unknown>;
    const out: Record<string, PersonaSampling> = {};
    for (const [id, value] of Object.entries(raw ?? {})) {
      try {
        out[id] = validateSampling(value);
      } catch {
        /* one bad entry must not poison the others */
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function personaSamplingPath(workspaceDir: string): string {
  return path.join(workspaceDir, ".harness", "persona-sampling.json");
}

export class SamplingError extends Error {}

export function validateSampling(input: unknown): PersonaSampling {
  if (input === undefined || input === null) return {};
  if (typeof input !== "object") throw new SamplingError("sampling must be an object");
  const raw = input as Record<string, unknown>;
  const out: PersonaSampling = {};
  const num = (key: keyof PersonaSampling, min: number, max: number) => {
    const v = raw[key];
    if (v === undefined || v === null || v === "") return undefined;
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new SamplingError(`${key} must be a number`);
    }
    if (v < min || v > max) throw new SamplingError(`${key} must be between ${min} and ${max}`);
    return v;
  };
  const temperature = num("temperature", SAMPLING_LIMITS.temperatureMin, SAMPLING_LIMITS.temperatureMax);
  if (temperature !== undefined) out.temperature = temperature;
  const topP = num("topP", SAMPLING_LIMITS.topPMin, SAMPLING_LIMITS.topPMax);
  if (topP !== undefined) out.topP = topP;
  const maxTokens = num("maxTokens", SAMPLING_LIMITS.maxTokensMin, SAMPLING_LIMITS.maxTokensMax);
  if (maxTokens !== undefined) out.maxTokens = Math.round(maxTokens);
  return out;
}

export interface EffectiveSampling extends PersonaSampling {
  /** Which keys came from the persona rather than the chat default. */
  fromPersona: Array<keyof PersonaSampling>;
}

/** Persona values win; anything it leaves blank stays the chat's. */
export function mergeSampling(chat: PersonaSampling | undefined, persona: PersonaSampling | undefined): EffectiveSampling {
  const c = chat ?? {};
  const p = persona ?? {};
  const out: EffectiveSampling = { fromPersona: [] };
  for (const key of SAMPLING_KEYS) {
    const value = p[key] ?? c[key];
    if (value !== undefined) {
      (out as Record<string, unknown>)[key] = value;
      if (p[key] !== undefined) out.fromPersona.push(key);
    }
  }
  return out;
}

/** One line for the card header, e.g. "temperature 1.35 (chat 0.70) · top-p inherits". */
export function describeSampling(chat: PersonaSampling | undefined, persona: PersonaSampling | undefined): string {
  const eff = mergeSampling(chat, persona);
  const label: Record<string, string> = { temperature: "temperature", topP: "top-p", maxTokens: "max tokens" };
  const parts: string[] = [];
  for (const key of SAMPLING_KEYS) {
    const value = eff[key];
    if (value === undefined) {
      parts.push(`${label[key]} default`);
      continue;
    }
    const own = eff.fromPersona.includes(key);
    const chatValue = (chat ?? {})[key];
    const shown = key === "topP" || key === "temperature" ? Number(value).toFixed(2) : String(value);
    const chatShown =
      chatValue === undefined ? "" : key === "topP" || key === "temperature" ? Number(chatValue).toFixed(2) : String(chatValue);
    parts.push(own && chatShown ? `${label[key]} ${shown} (chat ${chatShown})` : `${label[key]} ${shown}`);
  }
  return parts.join(" · ");
}

/** True when this persona would actually behave differently from the chat floor. */
export function samplingDiffers(chat: PersonaSampling | undefined, persona: PersonaSampling | undefined): boolean {
  return mergeSampling(chat, persona).fromPersona.length > 0;
}
