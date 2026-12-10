import { mergeStatements, parse } from "@openuidev/lang-core";

/**
 * `@openuidev/lang-core` declares this type but does not export it, so derive it
 * from `parse()`'s own parameter instead of importing a private symbol.
 */
type ParamMap = Parameters<typeof parse>[1];
import type { ToolDefinition } from "./types.ts";

/**
 * Exact set of component names exported by `@openuidev/react-ui/genui-lib` (`openuiChatLibrary`)
 * inside `@openuidev/browser-bundle@0.2.4`. Used for server-side validation so unregistered
 * component names are caught early instead of silently failing to render.
 */
export const OPENUI_CHAT_COMPONENTS = new Set<string>([
  "Card",
  "CardHeader",
  "TextContent",
  "MarkDownRenderer",
  "Callout",
  "TextCallout",
  "Image",
  "ImageBlock",
  "ImageGallery",
  "CodeBlock",
  "Separator",
  "Table",
  "Col",
  "BarChart",
  "LineChart",
  "AreaChart",
  "RadarChart",
  "HorizontalBarChart",
  "Series",
  "PieChart",
  "RadialChart",
  "SingleStackedBarChart",
  "Slice",
  "ScatterChart",
  "ScatterSeries",
  "Point",
  "Form",
  "FormControl",
  "Label",
  "Input",
  "TextArea",
  "Select",
  "SelectItem",
  "DatePicker",
  "Slider",
  "CheckBoxGroup",
  "CheckBoxItem",
  "RadioGroup",
  "RadioItem",
  "SwitchGroup",
  "SwitchItem",
  "Button",
  "Buttons",
  "ListBlock",
  "ListItem",
  "FollowUpBlock",
  "FollowUpItem",
  "SectionBlock",
  "SectionItem",
  "Tabs",
  "TabItem",
  "Accordion",
  "AccordionItem",
  "Steps",
  "StepsItem",
  "Carousel",
  "TagBlock",
  "Tag",
  "EntityList",
  "InlineHeader",
  "Icon",
  "IconButton",
  "EditableTable",
  "ChipItem",
  "Chips",
  "OptionCard",
  "OptionCards",
  "Text",
  "BoldText",
  "IconText",
  "ImageText",
  "ImageTextLarge",
  "MetricIndicatorInline",
  "MetricIndicatorWithStrikethrough",
  "SnippetCardItem",
  "SnippetCardBlock",
  "OverviewCardItem",
  "OverviewCardBlock",
  "ContextCardItem",
  "ContextCardBlock",
  "CompositeCardItem",
  "CompositeCardBlock",
  "VisualCardItem",
  "VisualCardBlock",
]);

export interface OpenUiValidationResult {
  ok: boolean;
  statementCount: number;
  rootComponent: string | null;
  components: string[];
  unknownComponents: string[];
  errors: string[];
}

export interface ExtractedOpenUiBlock {
  code: string;
  closed: boolean;
  index: number;
}

/**
 * Extracts fenced ```openui or ```openui-lang blocks from markdown (supports both completed
 * blocks and an unclosed block at the tail of a live SSE stream).
 */
export function extractOpenUiBlocks(markdown: string): ExtractedOpenUiBlock[] {
  if (!markdown) return [];
  const blocks: ExtractedOpenUiBlock[] = [];
  const closedRe = /```(?:openui-lang|openui)[ \t]*\r?\n([\s\S]*?)```/gi;
  let idx = 0;
  let lastEnd = 0;
  for (const m of markdown.matchAll(closedRe)) {
    const code = (m[1] ?? "").trim();
    if (code) {
      blocks.push({ code, closed: true, index: idx++ });
    }
    lastEnd = (m.index ?? 0) + m[0].length;
  }
  const tail = markdown.slice(lastEnd);
  const openMatch = tail.match(/```(?:openui-lang|openui)[ \t]*\r?\n([\s\S]+)$/i);
  if (openMatch && openMatch[1]?.trim()) {
    blocks.push({ code: openMatch[1].trim(), closed: false, index: idx++ });
  }
  return blocks;
}

/**
 * Recursively collects uppercase component call names from a parsed `@openuidev/lang-core` AST node.
 */
const OPENUI_CHAT_PARAM_MAP: ParamMap = new Map(
  Array.from(OPENUI_CHAT_COMPONENTS).map((name) => [
    name,
    {
      params: Array.from({ length: 12 }, (_, i) => ({
        name: `arg${i}`,
        required: false,
      })),
    },
  ]),
);

function collectComponentNames(node: unknown, out: Set<string>): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectComponentNames(item, out);
    return;
  }
  const rec = node as Record<string, unknown>;
  if (rec.type === "element" && typeof rec.typeName === "string") {
    out.add(rec.typeName);
  }
  for (const val of Object.values(rec)) {
    if (val && typeof val === "object") collectComponentNames(val, out);
  }
}

/**
 * Validates an OpenUI Lang program on the backend using `@openuidev/lang-core`'s parser.
 * Checks syntax, presence of `root = Card(...)`, unresolved references, and verifies all
 * component names belong to `openuiChatLibrary` so malformed programs fall back cleanly or self-correct.
 */
export function validateOpenUiProgram(source: string): OpenUiValidationResult {
  const trimmed = String(source ?? "").trim();
  if (!trimmed) {
    return {
      ok: false,
      statementCount: 0,
      rootComponent: null,
      components: [],
      unknownComponents: [],
      errors: ["OpenUI program is empty."],
    };
  }

  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(trimmed, OPENUI_CHAT_PARAM_MAP, "Card");
  } catch (err) {
    return {
      ok: false,
      statementCount: 0,
      rootComponent: null,
      components: [],
      unknownComponents: [],
      errors: [err instanceof Error ? err.message : String(err)],
    };
  }

  const errors: string[] = [];
  const unknownSet = new Set<string>();
  for (const e of parsed.meta?.errors ?? []) {
    if (e.code === "unknown-component" && e.component) {
      unknownSet.add(e.component);
    }
    if (e.message) errors.push(e.message);
  }

  const stmtCount = parsed.meta?.statementCount ?? 0;
  const rootComponent =
    parsed.root && typeof parsed.root.typeName === "string" ? parsed.root.typeName : null;

  if (stmtCount === 0) {
    errors.push("No valid OpenUI statements found. Define `root = Card([...])`.");
  } else if (!parsed.root) {
    if (!errors.some((m) => /no root|missing entry/i.test(m))) {
      errors.push("Missing entry point: define `root = Card([...])`.");
    }
  } else if (rootComponent && rootComponent !== "Card") {
    errors.push(`Root component must be \`Card(...)\` for openuiChatLibrary (got \`${rootComponent}\`).`);
  }

  if (Array.isArray(parsed.meta?.unresolved) && parsed.meta.unresolved.length > 0) {
    errors.push(`Unresolved reference(s): ${parsed.meta.unresolved.join(", ")}.`);
  }

  const used = new Set<string>();
  if (parsed.root) {
    collectComponentNames(parsed.root, used);
  }
  for (const unk of unknownSet) used.add(unk);
  const components = Array.from(used);
  const unknownComponents = Array.from(unknownSet);

  return {
    ok: errors.length === 0 && stmtCount > 0 && Boolean(parsed.root) && rootComponent === "Card",
    statementCount: stmtCount,
    rootComponent,
    components,
    unknownComponents,
    errors,
  };
}

/**
 * Merges incremental OpenUI Lang follow-up statements onto an existing program via
 * `@openuidev/lang-core`'s `mergeStatements`.
 */
export function mergeOpenUiPatch(baseSource: string, patchSource: string): string {
  return mergeStatements(baseSource, patchSource);
}

/**
 * Returns false for tiny local models (<= 4B) that struggle with strict positional OpenUI DSL,
 * so they stay on clean Markdown instead of emitting malformed component trees.
 */
export function isOpenUiCapableModel(provider: string, model?: string): boolean {
  const p = (provider || "").toLowerCase();
  const m = (model || "").toLowerCase();
  const isLocal = ["gguf", "ollama", "lmstudio", "llamacpp", "mlx", "vllm"].includes(p);
  if (isLocal && /(?:^|[^0-9])(0\.5|1|1\.5|2|3|3\.8|4)b(?:[^a-z0-9]|$)/i.test(m)) {
    return false;
  }
  return true;
}

/**
 * Compact, exact OpenUI Lang 1.1 prompt pinned to `openuiChatLibrary` inside
 * `@openuidev/browser-bundle@0.2.4` (~1,150 tokens instead of the full 6,700-token dump).
 */
export function buildOpenUiPromptSection(options?: { forceMode?: boolean }): string {
  const triggerRule = options?.forceMode
    ? "OpenUI Mode is ON: whenever the user asks for structured data, dashboards, charts, tables, comparisons, checklists, forms, or interactive views, render them using OpenUI Lang inside a fenced ```openui block (or call `render_openui` to also open in the Artifacts drawer)."
    : "When a visual dashboard, table, chart, multi-tab comparison, step guide, or interactive form is much clearer than plain text, you may emit a fenced ```openui block inline OR call `render_openui` to render it in the Artifacts panel.";

  return [
    "## OpenUI Generative UI (OpenUI Lang 1.1)",
    triggerRule,
    "",
    "### Syntax Rules (STRICT — positional arguments only)",
    "1. One statement per line: `identifier = Expression`. Define `root = Card([...])` as the entry point.",
    "2. Arguments are POSITIONAL (never `key: value` named args): write `BarChart(labels, [s1], \"grouped\")`.",
    "3. Every variable (except `root`) MUST be referenced in a parent array or prop, or it will not render.",
    "4. Strings use double quotes `\"...\"`. Use `null` to skip optional positional args before later ones.",
    "5. Interactive actions: `@ToAssistant(\"message\")` sends a click/submission back to LightCode4; `@OpenUrl(\"https://...\")` opens a URL; `$var = value` + `@Set($var, next)` creates instant client-side state.",
    "",
    "### Verified `openuiChatLibrary` Component Signatures",
    "- `Card(children[], sources?)` — Root vertical container. Always use `root = Card([...])`.",
    "- `CardHeader(title?, subtitle?)` — Card heading.",
    "- `TextContent(text, size?)` — Markdown text (`\"small\" | \"default\" | \"large\" | \"small-heavy\" | \"large-heavy\"`).",
    "- `Callout(variant, title, description)` — Banner (`\"info\" | \"warning\" | \"error\" | \"success\" | \"neutral\"`).",
    "- `Separator()` — Horizontal divider.",
    "- `OverviewCardBlock(items[], layout?, responsive?)` — KPI grid (`layout`: `\"grid\" | \"carousel\"`) of `OverviewCardItem(id, Text(label), MetricIndicatorInline(value, subtext?, {direction:\"up\"|\"down\", value:num}?))`.",
    "- `Table(columns[])` — Column-oriented table of `Col(label, valuesArray, type?)` (`type`: `\"string\" | \"number\"`).",
    "- `BarChart(labels[], series[], variant?, xLabel?, yLabel?, height?)` — `Series(category, numbers[])`; `variant`: `\"grouped\" | \"stacked\"`.",
    "- `LineChart(labels[], series[], variant?, xLabel?, yLabel?, height?)` — `variant`: `\"linear\" | \"natural\" | \"step\"`.",
    "- `AreaChart(labels[], series[], variant?, xLabel?, yLabel?, height?)`",
    "- `HorizontalBarChart(labels[], series[], variant?, xLabel?, yLabel?)`",
    "- `PieChart(labels[], values[], variant?)` — `variant`: `\"pie\" | \"donut\"`.",
    "- `Tabs(items[])` — Tabs of `TabItem(value, trigger, content[])`.",
    "- `Accordion(items[])` — Collapsible sections of `AccordionItem(value, trigger, content[])`.",
    "- `Steps(items[])` — Numbered steps of `StepsItem(title, details)`.",
    "- `ListBlock(items[], variant?, size?)` — List of `ListItem(title, subtitle?, null, actionLabel?, action?)`.",
    "- `TagBlock(tags[], size?)` — Array of short tag strings (`\"sm\" | \"md\" | \"lg\"`).",
    "- `ImageGallery(images[])` — Array of `{src: \"/api/media?path=...\", alt: \"...\", details: \"...\"}`.",
    "- `CodeBlock(language, codeString)` — Syntax-highlighted code block.",
    "- `Buttons(buttons[], direction?)` — Row/column of `Button(label, action?, variant?, type?, size?)` (`variant`: `\"primary\" | \"secondary\" | \"tertiary\"`).",
    "- `FollowUpBlock(items[])` — Clickable follow-up suggestions of `FollowUpItem(text)`.",
    "- `Form(name, buttons, fields[])` — Interactive form of `FormControl(label, Input|TextArea|Select, hint?)` with `Input(name, placeholder?, type?)`, `TextArea(name, placeholder?, rows?)`, `Select(name, [SelectItem(value, label)], placeholder?)`.",
    "",
    "### Minimal Example",
    "```openui",
    "hdr = CardHeader(\"Q4 Release Health\", \"Live metrics from workspace\")",
    "kpis = OverviewCardBlock([",
    "  OverviewCardItem(\"tests\", Text(\"Tests Passing\"), MetricIndicatorInline(\"72 / 72\", \"Bun + Node\", {direction: \"up\", value: 100})),",
    "  OverviewCardItem(\"latency\", Text(\"First Token\"), MetricIndicatorInline(\"180ms\", \"p50\", {direction: \"down\", value: 42}))",
    "], \"grid\", true)",
    "tbl = Table([Col(\"Target\", [\"macOS arm64\", \"Windows x64\"]), Col(\"Status\", [\"Ready\", \"Ready\"])])",
    "actions = Buttons([Button(\"Run full tests\", @ToAssistant(\"Run the full test suite now\"), \"primary\")], \"row\")",
    "root = Card([hdr, kpis, tbl, actions])",
    "```",
  ].join("\n");
}

/**
 * Dedicated tool allowing the agent to validate & publish an OpenUI Lang interactive UI
 * directly into the Artifacts panel (persisted in ArtifactStore with version history) AND inline.
 */
export const renderOpenUiTool: ToolDefinition<{
  title: string;
  code: string;
  id?: string;
}> = {
  name: "render_openui",
  description:
    "Validate and render a live interactive OpenUI Lang (v1.1) dashboard, chart, table, checklist, or form using `openuiChatLibrary`. Must define `root = Card([...])` with positional arguments.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      title: { type: "string", description: "Short title for the interactive OpenUI view." },
      code: { type: "string", description: "Valid OpenUI Lang program defining `root = Card([...])`." },
      id: { type: "string", description: "Optional stable ID to update an existing OpenUI artifact version." },
    },
    required: ["title", "code"],
  },
  async execute(args, ctx) {
    const cleanCode = String(args.code ?? "")
      .trim()
      .replace(/^```(?:openui-lang|openui)?[ \t]*\r?\n/i, "")
      .replace(/\r?\n```$/i, "")
      .trim();

    const check = validateOpenUiProgram(cleanCode);
    if (!check.ok) {
      return {
        content: `OpenUI validation failed — fix and retry:\n${check.errors.map((e) => `- ${e}`).join("\n")}`,
        isError: true,
      };
    }

    const artifactId = args.id?.trim() || `openui_${Date.now()}`;
    ctx.emit?.({
      type: "artifact_created",
      artifact: {
        id: artifactId,
        title: args.title.trim() || "OpenUI View",
        kind: "openui",
        language: "openui",
        content: cleanCode,
      },
    });
    return {
      content: `Rendered OpenUI "${args.title}" (${check.statementCount} statements, components: ${check.components.join(", ")}).`,
      metadata: {
        artifactId,
        kind: "openui",
        components: check.components,
        statementCount: check.statementCount,
      },
    };
  },
};
