import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * FR-H06 · Plugin switches.
 *
 * Six plugins, six rows, one switch each, plus the settings that hang under that
 * switch. The switches are stored in the workspace because the claim in T-H06 is
 * about a *restart*: a switch that lives in one renderer's memory is a switch you
 * re-flip every morning.
 *
 * A switch is not decoration. Turning one off has to remove the capability, so
 * every plugin here has a real gate the server honours (`isEnabled`) rather than a
 * boolean nobody reads. The settings are per-plugin and validated: a depth slider
 * of "banana" is an error, not a value the engine will silently ignore.
 */

export const PLUGIN_IDS = ["create", "rea", "neurons", "caveman", "persona", "group-chat"] as const;
export type PluginId = (typeof PLUGIN_IDS)[number];

export interface PluginSettingsSpec {
  key: string;
  kind: "boolean" | "number" | "string";
  values?: readonly string[];
  min?: number;
  max?: number;
  default: boolean | number | string;
}

export interface PluginDef {
  id: PluginId;
  label: string;
  description: string;
  settings: readonly PluginSettingsSpec[];
}

/** The six rows, in the order the panel shows them. */
export const PLUGIN_DEFS: readonly PluginDef[] = [
  {
    id: "create",
    label: "Create",
    description: "Image, video and audio lanes, and the tools that render them.",
    settings: [
      { key: "imagesPerRun", kind: "number", min: 1, max: 8, default: 1 },
      { key: "autoSaveToGallery", kind: "boolean", default: true },
    ],
  },
  {
    id: "rea",
    label: "REA",
    description: "Reverse-engineering mode: binary and protocol analysis steering.",
    settings: [{ key: "depth", kind: "string", values: ["surface", "deep"], default: "surface" }],
  },
  {
    id: "neurons",
    label: "Neurons",
    description: "Local adapter training. No engine is wired in this build, so the switch is inert.",
    settings: [{ key: "steps", kind: "number", min: 10, max: 5000, default: 500 }],
  },
  {
    id: "caveman",
    label: "Caveman Mode",
    description: "Terse replies: drop the prose, keep the answer.",
    settings: [{ key: "level", kind: "string", values: ["lite", "full", "ultra"], default: "full" }],
  },
  {
    id: "persona",
    label: "Persona",
    description: "Composer personas that steer the system prompt.",
    settings: [{ key: "defaultPersona", kind: "string", default: "" }],
  },
  {
    id: "group-chat",
    label: "Group chat",
    description: "Two to four models answering in one thread with a speaking order.",
    settings: [{ key: "maxParticipants", kind: "number", min: 2, max: 4, default: 2 }],
  },
] as const;

export interface PluginState {
  enabled: boolean;
  settings: Record<string, boolean | number | string>;
}

export type PluginSwitchesState = Record<PluginId, PluginState>;

export function defaultPluginState(): PluginSwitchesState {
  const out = {} as PluginSwitchesState;
  for (const def of PLUGIN_DEFS) {
    out[def.id] = {
      enabled: true,
      settings: Object.fromEntries(def.settings.map((s) => [s.key, s.default])),
    };
  }
  return out;
}

function isPluginId(id: string): id is PluginId {
  return (PLUGIN_IDS as readonly string[]).includes(id);
}

export function pluginSwitchesPath(workspaceDir: string): string {
  return path.join(workspaceDir, ".harness", "plugin-switches.json");
}

export class PluginSwitchStore {
  private readonly file: string;

  constructor(workspaceDir: string) {
    this.file = pluginSwitchesPath(workspaceDir);
  }

  /** Stored state merged onto the defaults, so a new plugin appears enabled. */
  async all(): Promise<PluginSwitchesState> {
    const base = defaultPluginState();
    try {
      const raw = JSON.parse(await readFile(this.file, "utf8")) as Record<string, unknown>;
      for (const [id, value] of Object.entries(raw)) {
        if (!isPluginId(id) || !value || typeof value !== "object") continue;
        const v = value as { enabled?: unknown; settings?: unknown };
        if (typeof v.enabled === "boolean") base[id].enabled = v.enabled;
        if (v.settings && typeof v.settings === "object") {
          const def = PLUGIN_DEFS.find((d) => d.id === id)!;
          for (const [k, s] of Object.entries(v.settings as Record<string, unknown>)) {
            const spec = def.settings.find((x) => x.key === k);
            if (!spec) continue;
            if (typeof s === spec.kind) base[id].settings[k] = s as never;
          }
        }
      }
    } catch {
      /* no file yet: defaults */
    }
    return base;
  }

  async isEnabled(id: PluginId): Promise<boolean> {
    return (await this.all())[id].enabled;
  }

  /**
   * Patch one row: `{ enabled }` and/or `{ settings: {...} }`. Everything is
   * validated against the row's own spec — an unknown plugin, an unknown setting,
   * a wrong type or an out-of-range number is refused before anything is written.
   */
  async patch(id: string, patch: { enabled?: unknown; settings?: unknown }): Promise<PluginState> {
    if (!isPluginId(id)) throw new Error(`unknown plugin "${id}" (known: ${PLUGIN_IDS.join(", ")})`);
    if (!patch || typeof patch !== "object") throw new Error("plugin patch must be an object");
    const def = PLUGIN_DEFS.find((d) => d.id === id)!;
    const state = (await this.all());

    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== "boolean") throw new Error(`"${id}".enabled must be a boolean`);
      state[id].enabled = patch.enabled;
    }

    if (patch.settings !== undefined) {
      if (!patch.settings || typeof patch.settings !== "object" || Array.isArray(patch.settings)) {
        throw new Error(`"${id}".settings must be an object`);
      }
      for (const [k, v] of Object.entries(patch.settings as Record<string, unknown>)) {
        const spec = def.settings.find((s) => s.key === k);
        if (!spec) throw new Error(`unknown setting "${k}" for plugin "${id}" (known: ${def.settings.map((s) => s.key).join(", ") || "none"})`);
        if (typeof v !== spec.kind) throw new Error(`"${id}".${k} must be a ${spec.kind}`);
        if (spec.kind === "number" && (typeof v !== "number" || !Number.isFinite(v) || v < (spec.min ?? -Infinity) || v > (spec.max ?? Infinity))) {
          throw new Error(`"${id}".${k} must be a number between ${spec.min} and ${spec.max}`);
        }
        if (spec.kind === "string" && spec.values && !spec.values.includes(v as string)) {
          throw new Error(`"${id}".${k} must be one of ${spec.values.join(", ")}`);
        }
        state[id].settings[k] = v as never;
      }
    }

    await mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
    await rename(tmp, this.file);
    return state[id];
  }
}
