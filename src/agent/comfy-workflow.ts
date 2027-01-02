import { readFile } from "node:fs/promises";

/**
 * FR-F13 · ComfyUI workflows, mapped and validated before they run.
 *
 * An imported workflow is somebody else's graph. Two things follow, and both are
 * where this usually goes wrong:
 *
 *  1. **Its parameters have to land in Create** — so the graph is walked for the
 *     nodes that carry values a person would want to change (prompt, negative,
 *     seed, steps, cfg, size, checkpoint, LoRAs, input image) and those are
 *     returned as fields with the node id they came from. Nothing is invented: a
 *     graph with no KSampler simply has no seed field.
 *  2. **It has to be checked before it runs** — the traffic light comes from the
 *     ComfyUI that will run it, not from our opinion. Every `class_type` in the
 *     graph is looked up in `/object_info`; a missing node is named together with
 *     the pack that ships it and a way to install it, and a missing checkpoint or
 *     LoRA is checked against the names that engine actually has.
 *
 * Both formats are read: the API form (`{"3": {class_type, inputs}}`) and the UI
 * export (`{nodes: [...], links: [...]}`), because people paste whichever one
 * their ComfyUI gave them.
 *
 * Running uses the real protocol — `POST /prompt` with the API graph and a
 * `client_id`, then `/history/<prompt_id>` — and a run only counts as done when
 * the history names output files, not when the POST returned 200.
 */

export interface WorkflowParam {
  /** Create's field name. */
  field: string;
  value: string | number;
  /** Node that supplied it, so the mapping is auditable. */
  nodeId: string;
  nodeType: string;
}

export interface ImportedWorkflow {
  /** The API-format graph, usable as `POST /prompt`'s `prompt` body. */
  api: Record<string, WorkflowNode>;
  params: WorkflowParam[];
  /** The format that was read. */
  format: "api" | "ui";
  /** Node types in the graph, in graph order. */
  nodeTypes: string[];
}

export interface WorkflowNode {
  class_type: string;
  inputs: Record<string, unknown>;
  _meta?: { title?: string };
}

export interface ValidationIssue {
  level: "error" | "warning";
  kind: "node" | "model" | "graph";
  /** What is missing. */
  subject: string;
  /** The pack that ships it, when we know one. */
  pack?: string;
  hint: string;
}

export interface ValidationResult {
  /** The traffic light. `red` means do not run. */
  light: "green" | "amber" | "red";
  issues: ValidationIssue[];
  /** Node types the engine does not have. */
  missingNodes: string[];
  /** Model files the engine does not have, with the node that asked for them. */
  missingModels: Array<{ name: string; nodeId: string; kind: "checkpoint" | "lora" }>;
}

/**
 * Which pack ships a node type. Deliberately a small, stated table: when a type
 * is not here we say "unknown pack" instead of guessing a name that would send
 * somebody to the wrong repo.
 */
export const NODE_PACK_HINTS: Array<{ match: RegExp; pack: string; install: string }> = [
  { match: /^IPAdapter/i, pack: "ComfyUI_IPAdapter_plus", install: "git clone https://github.com/cubiq/ComfyUI_IPAdapter_plus into custom_nodes" },
  { match: /^(ReActor|FaceSwap)/i, pack: "ComfyUI-ReActor", install: "use ComfyUI-Manager → Install Custom Nodes → ComfyUI-ReActor" },
  { match: /^(FaceDetailer|UltralyticsDetector|SAMLoader|DetailerForEach)/i, pack: "ComfyUI-Impact-Pack", install: "use ComfyUI-Manager → ComfyUI-Impact-Pack" },
  { match: /^rgthree/i, pack: "rgthree-comfy", install: "use ComfyUI-Manager → rgthree-comfy" },
  { match: /^(GetNode|SetNode|KJ|CreateShape|ImageBatchMulti)/i, pack: "ComfyUI-KJNodes", install: "use ComfyUI-Manager → ComfyUI-KJNodes" },
  { match: /^WAS_/i, pack: "was-node-suite-comfyui", install: "use ComfyUI-Manager → was-node-suite-comfyui" },
  { match: /^easy[ _-]/i, pack: "ComfyUI-Easy-Use", install: "use ComfyUI-Manager → ComfyUI-Easy-Use" },
  { match: /^(ADE_|AnimateDiff)/i, pack: "ComfyUI-AnimateDiff-Evolved", install: "use ComfyUI-Manager → ComfyUI-AnimateDiff-Evolved" },
  { match: /^(VHS_|VideoHelperSuite)/i, pack: "ComfyUI-VideoHelperSuite", install: "use ComfyUI-Manager → ComfyUI-VideoHelperSuite" },
  { match: /^(TripoSR|StableFast3D|TRELLIS)/i, pack: "ComfyUI-3D-Pack", install: "use ComfyUI-Manager → ComfyUI-3D-Pack" },
];

export function packForNode(classType: string): { pack?: string; hint: string } {
  for (const entry of NODE_PACK_HINTS) {
    if (entry.match.test(classType)) return { pack: entry.pack, hint: entry.install };
  }
  return {
    hint: "no known pack ships this node: check the workflow author's custom_nodes list, or install it through ComfyUI-Manager",
  };
}

function isNodeMap(value: unknown): value is Record<string, WorkflowNode> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const values = Object.values(value as Record<string, unknown>);
  return values.length > 0 && values.every((v) => !!v && typeof v === "object" && "class_type" in (v as object));
}

/**
 * Read either format. The UI export is converted into the API graph by resolving
 * its `links` array, which is what makes one import path work for both.
 */
export function importWorkflow(raw: unknown): ImportedWorkflow {
  let json: unknown = raw;
  if (typeof raw === "string") json = JSON.parse(raw);

  if (isNodeMap(json)) {
    const api = json;
    return {
      api,
      params: mapParams(api),
      format: "api",
      nodeTypes: Object.values(api).map((n) => n.class_type),
    };
  }

  const ui = json as { nodes?: unknown[]; links?: unknown[] };
  if (!ui || !Array.isArray(ui.nodes)) {
    throw new Error("this is not a ComfyUI workflow: expected an API node map or a UI export with `nodes`");
  }
  // links: [linkId, fromNode, fromSlot, toNode, toSlot, type]
  const byLinkId = new Map<number, unknown[]>();
  for (const link of Array.isArray(ui.links) ? (ui.links as unknown[][]) : []) {
    if (Array.isArray(link) && typeof link[0] === "number") byLinkId.set(link[0], link);
  }
  const api: Record<string, WorkflowNode> = {};
  type UiNode = {
    id: number;
    type: string;
    title?: string;
    inputs?: Array<{ name?: string; link?: number | null }>;
    widgets_values?: unknown[];
  };
  for (const node of ui.nodes as UiNode[]) {
    const inputs: Record<string, unknown> = {};
    // Each named input carries a link id; resolving it to [nodeId, slot] is what
    // lets the same mapping code find the positive and negative encoders.
    for (const input of node.inputs ?? []) {
      if (!input || typeof input.name !== "string" || input.link === null || input.link === undefined) continue;
      const link = byLinkId.get(Number(input.link));
      if (!link) continue;
      inputs[input.name] = [String(link[1]), Number(link[2]) || 0];
    }
    // Widget values are positional in this format; kept under their own key so the
    // per-type position tables in mapParams are the only place that reads them.
    if (Array.isArray(node.widgets_values)) inputs.widgets_values = node.widgets_values;
    api[String(node.id)] = {
      class_type: String(node.type),
      inputs,
      _meta: node.title ? { title: node.title } : undefined,
    };
  }
  return {
    api,
    params: mapParams(api),
    format: "ui",
    nodeTypes: Object.values(api).map((n) => n.class_type),
  };
}

/**
 * Widget positions, for the UI export, which stores values positionally. Only the
 * node types where the order is stable are listed; anything else contributes no
 * field rather than a value read out of the wrong slot. Note KSampler's extra
 * "control_after_generate" widget at index 1 on current builds — seed is 0, steps 2.
 */
const WIDGET_FIELDS: Record<string, Array<{ field: string; index: number }>> = {
  KSampler: [
    { field: "seed", index: 0 },
    { field: "steps", index: 2 },
    { field: "cfg", index: 3 },
    { field: "sampler", index: 4 },
    { field: "scheduler", index: 5 },
  ],
  EmptyLatentImage: [
    { field: "width", index: 0 },
    { field: "height", index: 1 },
    { field: "batchSize", index: 2 },
  ],
  CLIPTextEncode: [{ field: "text", index: 0 }],
  CheckpointLoaderSimple: [{ field: "checkpoint", index: 0 }],
  LoraLoader: [
    { field: "lora", index: 0 },
    { field: "loraStrength", index: 2 },
  ],
  LoadImage: [{ field: "image", index: 0 }],
};

function widgetPositions(classType: string): Array<{ field: string; index: number }> {
  if (WIDGET_FIELDS[classType]) return WIDGET_FIELDS[classType];
  const family = Object.keys(WIDGET_FIELDS).find((k) => new RegExp(`^${k}`).test(classType));
  return family ? WIDGET_FIELDS[family] : [];
}

/**
 * Walk the graph for the values a person would change. Which encoder is the
 * positive one is *not* guessed: it is read from the sampler's own `positive` and
 * `negative` links, so two encoders in a graph are labelled correctly and a graph
 * with one encoder only contributes a prompt.
 */
export function mapParams(api: Record<string, WorkflowNode>): WorkflowParam[] {
  const out: WorkflowParam[] = [];
  const encoderText = (nodeId: string | undefined): string | undefined => {
    if (!nodeId) return undefined;
    const node = api[nodeId];
    if (!node) return undefined;
    if (typeof node.inputs.text === "string") return node.inputs.text;
    const widgets = node.inputs.widgets_values;
    const positions = widgetPositions(node.class_type);
    const textPos = positions.find((p) => p.field === "text");
    if (Array.isArray(widgets) && textPos && typeof widgets[textPos.index] === "string") return widgets[textPos.index] as string;
    return undefined;
  };

  // Positive/negative are decided by the sampler's links, when there is one.
  let positiveId: string | undefined;
  let negativeId: string | undefined;
  for (const [nodeId, node] of Object.entries(api)) {
    if (!/KSampler|SamplerCustom/i.test(node.class_type)) continue;
    const pos = node.inputs.positive;
    const neg = node.inputs.negative;
    if (Array.isArray(pos) && typeof pos[0] === "string" && positiveId === undefined) positiveId = String(pos[0]);
    if (Array.isArray(pos) && typeof pos[0] === "number" && positiveId === undefined) positiveId = String(pos[0]);
    if (Array.isArray(neg) && typeof neg[0] === "string" && negativeId === undefined) negativeId = String(neg[0]);
    if (Array.isArray(neg) && typeof neg[0] === "number" && negativeId === undefined) negativeId = String(neg[0]);
    void nodeId;
  }

  const encoders = Object.entries(api).filter(([, n]) => /CLIPTextEncode|TextEncode/i.test(n.class_type));
  if (!positiveId && encoders.length) positiveId = encoders[0][0];
  if (!negativeId && encoders.length > 1 && encoders.some(([id]) => id !== positiveId)) {
    negativeId = encoders.find(([id]) => id !== positiveId)?.[0];
  }

  for (const [nodeId, node] of Object.entries(api)) {
    const type = node.class_type;
    const inputs = node.inputs ?? {};
    const widgets = Array.isArray(inputs.widgets_values) ? (inputs.widgets_values as unknown[]) : [];
    const push = (field: string, value: unknown): void => {
      if (value === undefined || value === null || typeof value === "object") return;
      out.push({ field, value: value as string | number, nodeId, nodeType: type });
    };

    if (/CLIPTextEncode|TextEncode/i.test(type)) {
      if (nodeId === positiveId) push("prompt", encoderText(nodeId));
      if (nodeId === negativeId) push("negativePrompt", encoderText(nodeId));
    }
    const positions = widgetPositions(type);
    // The API format names its inputs after the widget in some nodes (ckpt_name,
    // lora_name, batch_size, sampler_name), so the Create field is an alias.
    const ALIAS: Record<string, string> = {
      checkpoint: "ckpt_name",
      lora: "lora_name",
      loraStrength: "strength_model",
      batchSize: "batch_size",
      sampler: "sampler_name",
    };
    const read = (field: string): unknown => {
      if (inputs[field] !== undefined) return inputs[field];
      const alias = ALIAS[field];
      if (alias && inputs[alias] !== undefined) return inputs[alias];
      const pos = positions.find((p) => p.field === field);
      return pos ? widgets[pos.index] : undefined;
    };
    if (/^KSampler/i.test(type)) {
      push("seed", read("seed"));
      push("steps", read("steps"));
      push("cfg", read("cfg"));
      push("sampler", read("sampler"));
      push("scheduler", read("scheduler"));
    }
    if (/EmptyLatentImage|EmptySD3LatentImage/i.test(type)) {
      push("width", read("width"));
      push("height", read("height"));
      push("batchSize", read("batchSize"));
    }
    if (/CheckpointLoader/i.test(type)) push("checkpoint", read("checkpoint"));
    if (/LoraLoader/i.test(type)) {
      push("lora", read("lora"));
      push("loraStrength", read("loraStrength"));
    }
    if (/^LoadImage/i.test(type)) push("image", read("image"));
  }
  return out;
}

/** The engine's answer to `/object_info`, reduced to what validation needs. */
export interface EngineInventory {
  /** Every class the engine knows. */
  classes: Set<string>;
  /** Available checkpoint file names, from CheckpointLoader*'s own enum. */
  checkpoints: Set<string>;
  /** Available LoRA file names. */
  loras: Set<string>;
}

/** Parse `/object_info` into an inventory. Missing enums are not treated as "all present". */
export function readInventory(objectInfo: unknown): EngineInventory {
  const info = (objectInfo ?? {}) as Record<string, { input?: { required?: Record<string, unknown> } }>;
  const classes = new Set(Object.keys(info));
  const enumOf = (nodeClass: string, field: string): Set<string> => {
    const entries = Object.entries(info).filter(([name]) => name.startsWith(nodeClass));
    for (const [, node] of entries) {
      const spec = node?.input?.required?.[field] as unknown;
      if (Array.isArray(spec) && Array.isArray(spec[0])) return new Set((spec[0] as unknown[]).map(String));
    }
    return new Set();
  };
  return {
    classes,
    checkpoints: enumOf("CheckpointLoader", "ckpt_name"),
    loras: enumOf("LoraLoader", "lora_name"),
  };
}

export function validateWorkflow(workflow: ImportedWorkflow, inventory: EngineInventory): ValidationResult {
  const issues: ValidationIssue[] = [];
  const missingNodes: string[] = [];
  const missingModels: ValidationResult["missingModels"] = [];

  const unknown = [...new Set(workflow.nodeTypes.filter((type) => !inventory.classes.has(type)))];
  for (const type of unknown) {
    missingNodes.push(type);
    const { pack, hint } = packForNode(type);
    issues.push({
      level: "error",
      kind: "node",
      subject: type,
      pack,
      hint: pack ? `${type} comes from ${pack}: ${hint}` : hint,
    });
  }

  for (const [nodeId, node] of Object.entries(workflow.api)) {
    const inputs = node.inputs ?? {};
    if (/CheckpointLoader/i.test(node.class_type) && typeof inputs.ckpt_name === "string") {
      if (!inventory.checkpoints.has(inputs.ckpt_name)) {
        missingModels.push({ name: inputs.ckpt_name, nodeId, kind: "checkpoint" });
        issues.push({
          level: "error",
          kind: "model",
          subject: inputs.ckpt_name,
          hint: `checkpoint ${inputs.ckpt_name} is not installed in this engine's models/checkpoints`,
        });
      }
    }
    if (/LoraLoader/i.test(node.class_type) && typeof inputs.lora_name === "string") {
      if (!inventory.loras.has(inputs.lora_name)) {
        missingModels.push({ name: inputs.lora_name, nodeId, kind: "lora" });
        issues.push({
          level: "error",
          kind: "model",
          subject: inputs.lora_name,
          hint: `LoRA ${inputs.lora_name} is not installed in this engine's models/loras`,
        });
      }
    }
  }

  if (Object.keys(workflow.api).length === 0) {
    issues.push({ level: "error", kind: "graph", subject: "graph", hint: "the workflow has no nodes" });
  }
  // A graph with no sampler will not produce an image; say so before it runs.
  if (workflow.nodeTypes.length > 0 && !workflow.nodeTypes.some((t) => /KSampler|SamplerCustom|SamplerCustomAdvanced/i.test(t))) {
    issues.push({
      level: "warning",
      kind: "graph",
      subject: "sampler",
      hint: "no sampler node found: this graph may only post-process, so Create cannot seed it",
    });
  }

  const light = issues.some((i) => i.level === "error") ? "red" : issues.length ? "amber" : "green";
  return { light, issues, missingNodes, missingModels };
}

export interface WorkflowBinding {
  /** Which model this workflow is assigned to. */
  model: string;
  workflow: ImportedWorkflow;
  /** Node-id to Create-field mapping, editable. */
  params: WorkflowParam[];
  addedAt: number;
}

export function bindToModel(workflow: ImportedWorkflow, model: string): WorkflowBinding {
  return { model, workflow, params: workflow.params, addedAt: Date.now() };
}

/**
 * Run it properly: `POST /prompt` with the API graph and a client id, then read
 * `/history/<prompt_id>`. A 200 from `/prompt` only means the queue accepted it.
 */
export async function runWorkflow(options: {
  base: string;
  workflow: ImportedWorkflow;
  clientId: string;
  fetchImpl?: typeof fetch;
  /** Override the poll budget for tests. */
  pollMs?: number;
  timeoutMs?: number;
}): Promise<{ ok: boolean; promptId?: string; images: Array<{ filename: string; subfolder?: string; type?: string }>; error?: string; status?: string }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const base = options.base.replace(/\/+$/, "");
  let promptId: string | undefined;
  try {
    const posted = await fetchImpl(`${base}/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: options.workflow.api, client_id: options.clientId }),
    });
    if (!posted.ok) {
      const text = await posted.text().catch(() => "");
      return { ok: false, images: [], error: `POST /prompt returned HTTP ${posted.status}${text ? `: ${text.slice(0, 200)}` : ""}` };
    }
    const body = (await posted.json().catch(() => ({}))) as { prompt_id?: string; error?: unknown };
    promptId = body.prompt_id;
    if (!promptId) {
      return {
        ok: false,
        images: [],
        error: `the engine accepted the request but returned no prompt_id${body.error ? ` (${JSON.stringify(body.error).slice(0, 200)})` : ""}`,
      };
    }
  } catch (err) {
    return { ok: false, images: [], error: `cannot reach ${base}: ${err instanceof Error ? err.message : String(err)}` };
  }

  const deadline = Date.now() + (options.timeoutMs ?? 120_000);
  const interval = options.pollMs ?? 700;
  for (;;) {
    const hist = await fetchImpl(`${base}/history/${promptId}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    const entry = hist && typeof hist === "object" ? (hist as Record<string, { status?: { status_str?: string }; outputs?: Record<string, { images?: unknown[] }> }>)[promptId] : undefined;
    if (entry) {
      const statusStr = entry.status?.status_str;
      if (statusStr === "error") {
        return { ok: false, promptId, images: [], status: statusStr, error: "the engine reported an error for this prompt" };
      }
      const images: Array<{ filename: string; subfolder?: string; type?: string }> = [];
      for (const out of Object.values(entry.outputs ?? {})) {
        for (const img of (out.images ?? []) as Array<{ filename?: string; subfolder?: string; type?: string }>) {
          if (img?.filename) images.push({ filename: img.filename, subfolder: img.subfolder, type: img.type });
        }
      }
      if (images.length) return { ok: true, promptId, images, status: statusStr };
      if (statusStr === "success") {
        return { ok: false, promptId, images: [], status: statusStr, error: "the engine reported success but named no output images" };
      }
    }
    if (Date.now() > deadline) {
      return { ok: false, promptId, images: [], error: `no result within ${Math.round((options.timeoutMs ?? 120_000) / 1000)} s (prompt ${promptId} is still queued)` };
    }
    await new Promise((r) => setTimeout(r, interval));
  }
}

/** Read a workflow from disk, with the file name in any error message. */
export async function importWorkflowFile(file: string): Promise<ImportedWorkflow> {
  const raw = await readFile(file, "utf8").catch((err) => {
    throw new Error(`cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`);
  });
  try {
    return importWorkflow(raw);
  } catch (err) {
    throw new Error(`${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
