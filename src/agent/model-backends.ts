/**
 * The model picker is a backend switcher, not a list of strings.
 *
 * FR-L08: a flat list of model ids hides the thing a user actually needs to know —
 * which backend is answering, whether it is up, and what is on disk when it is not.
 * So the picker is built from backends: the built-in engine carries an ON badge,
 * a local runtime that is down says "server off · N models on disk" next to a
 * Start button that also makes it the local backend, and an unconfigured cloud
 * provider leads to plans instead of pretending to be a model.
 *
 * Everything in this file is pure: the inventory and the provider cache come in,
 * rows come out. The HTTP layer and the dashboard only format/click.
 */

import type { LocalInventorySnapshot, LocalModelState, NormalizedLocalModel } from "./local-inventory.ts";

export type BackendKind = "builtin" | "local" | "cloud";
export type BackendState = "on" | "ready" | "off" | "unconfigured";

export interface PickerModelRow {
  provider: string;
  id: string;
  label: string;
  /** Under the row: quant · size · tools · RAM warning, whatever is known. */
  sub: string;
  loaded: boolean;
  state: LocalModelState | "remote";
  vision: boolean;
  tools: string;
  sizeBytes?: number;
  path?: string;
}

export interface PickerBackend {
  id: string;
  label: string;
  kind: BackendKind;
  /** `on` = this backend currently answers chat; `off` = installed but not running. */
  state: BackendState;
  /** One line shown under the label, e.g. "server off · 0 models on disk". */
  stateLine: string;
  on: boolean;
  reachable: boolean;
  modelsOnDisk: number;
  loadedCount: number;
  /** Start is only offered where starting is a thing this build can actually do. */
  startable: boolean;
  startHint?: string;
  action: "none" | "start" | "plans" | "connect" | "pick";
  base?: string;
  models: PickerModelRow[];
}

export interface ProviderLike {
  id: string;
  name: string;
  hasKey?: boolean;
  configured?: boolean;
  models?: string[];
}

export interface BackendPickerInput {
  health: LocalInventorySnapshot["health"];
  models: NormalizedLocalModel[];
  providers?: ProviderLike[];
  /** Provider id currently selected in the composer (`provider` select). */
  currentProvider?: string;
  /** Providers that need a key before they can answer. */
  cloudRequiresKey?: boolean;
}

export interface BackendPicker {
  backends: PickerBackend[];
  current?: PickerBackend;
  /** "Unload all models" row: how many weights are actually resident right now. */
  unloadAll: { count: number; label: string; enabled: boolean };
  counts: { builtin: number; local: number; cloud: number; models: number; loaded: number };
}

const BUILTIN_LABEL = "LU Engine (built-in)";
const RUNTIME_ORDER: string[] = ["strata", "ollama", "lmstudio", "llamacpp", "mlx", "vllm", "gguf"];

function plural(n: number, one: string, many = one + "s"): string {
  return n + " " + (n === 1 ? one : many);
}

function isResident(state: LocalModelState | "remote"): boolean {
  return state === "running" || state === "loaded";
}

function modelSub(m: NormalizedLocalModel): string {
  const bits: string[] = [];
  if (m.quant) bits.push(m.quant);
  if (typeof m.sizeBytes === "number" && m.sizeBytes > 0) bits.push(formatBytes(m.sizeBytes));
  if (m.tools === "yes") bits.push("tools ✓");
  else if (m.tools === "partial") bits.push("tools ~");
  if (m.vision) bits.push("vision");
  if (m.exceedsRam) bits.push("exceeds RAM");
  if (m.chatOnly) bits.push("chat only");
  return bits.join(" · ");
}

/** Local bytes formatting; mirrors the dashboard's so the panel and the picker agree. */
export function formatBytes(n: number): string {
  if (!n) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return (v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)) + " " + units[i];
}

function sortRuntime(id: string): number {
  const i = RUNTIME_ORDER.indexOf(id);
  return i === -1 ? RUNTIME_ORDER.length : i;
}

/**
 * Build the picker. One row per backend, models nested under the backend that
 * actually serves them — so an Ollama tag never appears under LM Studio.
 */
export function buildBackendPicker(input: BackendPickerInput): BackendPicker {
  const current = (input.currentProvider || "").toLowerCase();
  const health = input.health ?? [];
  const models = input.models ?? [];
  const backends: PickerBackend[] = [];

  const modelsBySource = new Map<string, NormalizedLocalModel[]>();
  for (const m of models) {
    const key = String(m.source || "gguf").toLowerCase();
    const list = modelsBySource.get(key) ?? [];
    list.push(m);
    modelsBySource.set(key, list);
  }

  const toRow = (m: NormalizedLocalModel): PickerModelRow => ({
    provider: String(m.source || "gguf"),
    id: m.path ? m.path : m.id,
    label: m.displayName || m.name || m.id,
    sub: modelSub(m),
    loaded: isResident(m.state),
    state: m.state,
    vision: Boolean(m.vision),
    tools: String(m.tools || "unknown"),
    sizeBytes: m.sizeBytes,
    path: m.path,
  });

  // 1. Health entries give us a row per reachable/unreachable local runtime,
  //    including the built-in engine (strata) when the inventory reports it.
  const seen = new Set<string>();
  for (const h of health) {
    const rid = String(h.runtime || "").toLowerCase();
    if (seen.has(rid)) continue;
    seen.add(rid);
    const onDisk = modelsBySource.get(rid) ?? [];
    const loaded = onDisk.filter((m) => isResident(m.state)).length;
    const isBuiltin = rid === "strata";
    const on = rid === current || (isBuiltin && current === "");
    const stateLine = h.reachable
      ? plural(h.modelsCount || onDisk.length, "model") +
        (h.loadedCount || loaded ? " · " + (h.loadedCount || loaded) + " loaded" : "")
      : "server off · " + plural(onDisk.length, "model") + " on disk";
    backends.push({
      id: rid,
      label: isBuiltin ? BUILTIN_LABEL : h.label || rid,
      kind: isBuiltin ? "builtin" : "local",
      state: on ? "on" : h.reachable ? "ready" : "off",
      stateLine,
      on,
      reachable: Boolean(h.reachable),
      modelsOnDisk: onDisk.length,
      loadedCount: loaded,
      startable: !h.reachable && (rid === "ollama" || rid === "lmstudio" || (isBuiltin && Boolean(h.startHint))),
      startHint: h.startHint,
      // One rule for both: if it cannot answer but we can launch it, the click is
      // a Start. Anything else is a selection (or, above, a route to plans).
      action: !h.reachable && (rid === "ollama" || rid === "lmstudio" || (isBuiltin && Boolean(h.startHint)))
        ? "start"
        : "pick",
      base: h.base,
      models: onDisk.sort((a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0)).map(toRow),
    });
  }

  // 2. A runtime can have weights on disk with no health row at all (e.g. a .gguf
  //    folder, or an engine that is installed but never probed). Those still need
  //    a row: their models exist and the user must be able to select them.
  for (const [rid, list] of modelsBySource) {
    if (seen.has(rid)) continue;
    seen.add(rid);
    const loaded = list.filter((m) => isResident(m.state)).length;
    const on = rid === current;
    backends.push({
      id: rid,
      label: rid === "gguf" ? "Local .gguf files" : rid,
      kind: "local",
      state: on ? "on" : loaded > 0 ? "ready" : "off",
      stateLine: plural(list.length, "model") + " on disk" + (loaded ? " · " + loaded + " loaded" : ""),
      on,
      reachable: loaded > 0,
      modelsOnDisk: list.length,
      loadedCount: loaded,
      startable: false,
      action: "pick",
      models: list.sort((a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0)).map(toRow),
    });
  }

  // 3. Cloud providers: configured ones are selectable, unconfigured ones lead to
  //    plans. They never claim models they have not fetched.
  for (const p of input.providers ?? []) {
    const pid = String(p.id || "").toLowerCase();
    if (!pid || seen.has(pid)) continue;
    seen.add(pid);
    const configured = Boolean(p.configured || p.hasKey);
    const ids = (p.models ?? []).filter((x) => typeof x === "string" && x.trim());
    const on = pid === current;
    backends.push({
      id: pid,
      label: p.name || pid,
      kind: "cloud",
      state: !configured ? "unconfigured" : on ? "on" : "ready",
      stateLine: !configured
        ? "no key connected · plans"
        : on
          ? plural(ids.length, "model") + " · answering"
          : plural(ids.length, "model"),
      on,
      reachable: configured,
      modelsOnDisk: 0,
      loadedCount: 0,
      startable: false,
      action: configured ? "pick" : "plans",
      models: ids.map((id) => ({
        provider: pid,
        id,
        label: id,
        sub: "remote",
        loaded: false,
        state: "remote" as const,
        vision: false,
        tools: "unknown",
      })),
    });
  }

  // Built-in engine first, local runtimes next in a stable order, cloud last.
  backends.sort((a, b) => {
    const rank = (b: PickerBackend) => (b.kind === "builtin" ? 0 : b.kind === "local" ? 1 : 2);
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    if (a.kind === "local" && b.kind === "local") {
      const d = sortRuntime(a.id) - sortRuntime(b.id);
      if (d !== 0) return d;
    }
    return a.label.localeCompare(b.label);
  });

  const loadedTotal = backends.reduce((n, b) => n + b.loadedCount, 0);
  const currentRow = backends.find((b) => b.on);

  return {
    backends,
    current: currentRow,
    unloadAll: {
      count: loadedTotal,
      label: loadedTotal
        ? "Unload all models (" + plural(loadedTotal, "model") + " resident)"
        : "Unload all models (nothing resident)",
      enabled: loadedTotal > 0,
    },
    counts: {
      builtin: backends.filter((b) => b.kind === "builtin").length,
      local: backends.filter((b) => b.kind === "local").length,
      cloud: backends.filter((b) => b.kind === "cloud").length,
      models: backends.reduce((n, b) => n + b.models.length, 0),
      loaded: loadedTotal,
    },
  };
}

/**
 * What the picker does when a backend row is clicked. Starting is only meaningful
 * for runtimes we can actually launch; a cloud row without a key is a link to
 * plans, never a silent fallback.
 */
export function pickerActionFor(
  picker: BackendPicker,
  backendId: string,
): { kind: "select" | "start" | "plans" | "none"; backend?: PickerBackend; provider?: string } {
  const b = picker.backends.find((x) => x.id === String(backendId || "").toLowerCase());
  if (!b) return { kind: "none" };
  if (b.state === "unconfigured") return { kind: "plans", backend: b };
  if (b.state === "off" && b.startable) return { kind: "start", backend: b, provider: b.id };
  if (!b.models.length && b.kind !== "builtin") return { kind: "none", backend: b };
  return { kind: "select", backend: b, provider: b.id };
}
