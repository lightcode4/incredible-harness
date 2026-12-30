import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { estimateTextTokens } from "../tokenizer.ts";
import { egressPolicyOutput } from "../egress-policy.ts";
import { filesystemPolicyOutput } from "./policy.ts";
import type {
  JsonSchema,
  ProviderToolSpec,
  ToolContext,
  ToolDefinition,
  ToolOutput,
} from "../types.ts";

/**
 * Lightweight runtime validator for tool arguments against JsonSchema.
 * Keeps the harness zero-dependency while catching malformed LLM tool calls early.
 */
export function validateArgs(
  schema: JsonSchema,
  value: unknown,
  path = "args",
): string[] {
  const errors: string[] = [];

  if (schema.enum && !schema.enum.includes(value as string | number | boolean)) {
    errors.push(`${path} must be one of [${schema.enum.join(", ")}]`);
    return errors;
  }

  switch (schema.type) {
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        errors.push(`${path} must be an object`);
        return errors;
      }
      const record = value as Record<string, unknown>;
      for (const reqKey of schema.required ?? []) {
        if (record[reqKey] === undefined) {
          errors.push(`${path}.${reqKey} is required`);
        }
      }
      if (schema.properties) {
        for (const [k, propSchema] of Object.entries(schema.properties)) {
          if (record[k] !== undefined) {
            errors.push(...validateArgs(propSchema, record[k], `${path}.${k}`));
          }
        }
      }
      break;
    }
    case "string":
      if (typeof value !== "string") errors.push(`${path} must be a string`);
      break;
    case "number":
      if (typeof value !== "number" || Number.isNaN(value)) {
        errors.push(`${path} must be a number`);
      }
      break;
    case "integer":
      if (typeof value !== "number" || !Number.isInteger(value)) {
        errors.push(`${path} must be an integer`);
      }
      break;
    case "boolean":
      if (typeof value !== "boolean") errors.push(`${path} must be a boolean`);
      break;
    case "array":
      if (!Array.isArray(value)) {
        errors.push(`${path} must be an array`);
      } else if (schema.items) {
        value.forEach((item, idx) => {
          errors.push(...validateArgs(schema.items!, item, `${path}[${idx}]`));
        });
      }
      break;
  }

  return errors;
}

export interface ToolRegistryOptions {
  /** Max estimated tokens a single tool result may occupy before it is spilled to disk. */
  maxOutputTokens?: number;
  /** Directory for spilled tool output (defaults to `<workspace>/.harness/tool-output`). */
  spillDir?: string;
}

/**
 * Registry with two cost controls the agent loop depends on:
 *  - **Deferred schemas:** rarely-used tools are hidden from the provider tool
 *    list until `tool_search` activates them, so prompt overhead stays flat as
 *    the catalog (skills/gallery/MCP) grows.
 *  - **Output governance:** oversized tool results are truncated and written
 *    verbatim to disk, then a pointer is returned instead of blowing the window.
 */
export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();
  private readonly deferred = new Set<string>();
  private readonly activated = new Set<string>();
  private readonly maxOutputTokens: number;
  private readonly spillDir?: string;

  constructor(options: ToolRegistryOptions = {}) {
    this.maxOutputTokens = options.maxOutputTokens ?? 5_000;
    this.spillDir = options.spillDir;
  }

  register<TArgs extends Record<string, unknown>>(tool: ToolDefinition<TArgs>): this {
    this.tools.set(tool.name, tool as unknown as ToolDefinition);
    return this;
  }

  registerAll(tools: ToolDefinition[]): this {
    for (const tool of tools) {
      this.register(tool);
    }
    return this;
  }

  unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  list(): ToolDefinition[] {
    return Array.from(this.tools.values());
  }

  toProviderSpecs(): ProviderToolSpec[] {
    return this.list()
      .filter((t) => !this.deferred.has(t.name) || this.activated.has(t.name))
      .map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));
  }

  /** Hide these tools from provider specs until activated via tool_search. */
  markDeferred(names: string[]): this {
    for (const name of names) {
      if (this.tools.has(name)) this.deferred.add(name);
    }
    return this;
  }

  /** Expose one or more deferred tool schemas to the model. */
  activate(names: string[]): string[] {
    const activated: string[] = [];
    for (const name of names) {
      if (this.tools.has(name)) {
        this.activated.add(name);
        activated.push(name);
      }
    }
    return activated;
  }

  isDeferred(name: string): boolean {
    return this.deferred.has(name) && !this.activated.has(name);
  }

  listDeferred(): string[] {
    return Array.from(this.deferred).filter((n) => !this.activated.has(n));
  }

  /** Match a query against names/descriptions of deferred tools. */
  searchTools(query: string, limit = 6): Array<{ name: string; description: string }> {
    const terms = query.toLowerCase().split(/[^a-z0-9_]+/).filter((t) => t.length > 1);
    const score = (tool: ToolDefinition): number => {
      let s = 0;
      const hay = `${tool.name} ${tool.description}`.toLowerCase();
      for (const term of terms) {
        if (tool.name.toLowerCase().includes(term)) s += 5;
        if (hay.includes(term)) s += 2;
      }
      return s;
    };
    return Array.from(this.deferred)
      .filter((name) => !this.activated.has(name))
      .map((name) => this.tools.get(name))
      .filter((t): t is ToolDefinition => Boolean(t))
      .map((t) => ({ t, s: score(t), d: this.deferred.has(t.name) }))
      .filter((x) => x.d && x.s > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, limit)
      .map(({ t }) => ({ name: t.name, description: t.description }));
  }

  clone(): ToolRegistry {
    const copy = new ToolRegistry({ maxOutputTokens: this.maxOutputTokens, spillDir: this.spillDir });
    for (const tool of this.tools.values()) {
      copy.register(tool);
    }
    copy.markDeferred(Array.from(this.deferred));
    copy.activate(Array.from(this.activated));
    return copy;
  }

  async execute(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<ToolOutput> {
    const tool = this.tools.get(name);
    if (!tool) {
      return { content: `Unknown tool: "${name}"`, isError: true };
    }

    const validationErrors = validateArgs(tool.parameters, args);
    if (validationErrors.length > 0) {
      return {
        content: `Invalid arguments for "${name}": ${validationErrors.join("; ")}`,
        isError: true,
        metadata: { code: "INVALID_ARGS", retryable: true, hint: "Re-read the tool schema and retry." },
      };
    }

    const timeoutMs = tool.timeoutMs ?? 30_000;
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      const execPromise = Promise.resolve(tool.execute(args, ctx));
      const rawResult = await Promise.race([
        execPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Tool "${name}" timed out after ${timeoutMs}ms`)),
            timeoutMs,
          );
        }),
      ]);

      const result: ToolOutput =
        typeof rawResult === "string" ? { content: rawResult, isError: false } : rawResult;
      return await this.governOutput(name, result, ctx);
    } catch (err) {
      const policyError = filesystemPolicyOutput(err) ?? egressPolicyOutput(err);
      if (policyError) return policyError;

      const message = err instanceof Error ? err.message : String(err);
      const timedOut = /timed out after/i.test(message);
      return {
        content: `Tool "${name}" failed: ${message}`,
        isError: true,
        metadata: {
          code: timedOut ? "TIMEOUT" : "TOOL_ERROR",
          retryable: timedOut,
          hint: timedOut ? "Narrow the request or raise the tool timeout." : undefined,
        },
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Keep a single tool result from consuming the context window. Oversized
   * text is spilled to `<workspace>/.harness/tool-output/` and replaced with a
   * head/tail preview plus the spill path so the agent can re-read selectively.
   */
  private async governOutput(
    name: string,
    result: ToolOutput,
    ctx: ToolContext,
  ): Promise<ToolOutput> {
    const tokens = estimateTextTokens(result.content ?? "");
    if (tokens <= this.maxOutputTokens || !result.content) return result;

    const baseDir = this.spillDir ?? path.join(ctx.workspaceDir, ".harness", "tool-output");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const file = path.join(baseDir, `${stamp}-${name.replace(/[^a-zA-Z0-9_-]/g, "_")}.txt`);
    let spillPath: string | undefined;
    try {
      await mkdir(baseDir, { recursive: true });
      await writeFile(file, result.content, "utf8");
      spillPath = file;
    } catch {
      spillPath = undefined;
    }

    // Keep ~70% head, 30% tail, so both the beginning and the end (often the
    // error or summary) survive.
    const headChars = Math.floor(result.content.length * 0.7);
    const tailChars = Math.floor(result.content.length * 0.22);
    const head = result.content.slice(0, headChars);
    const tail = result.content.slice(-tailChars);
    const pointer = spillPath
      ? `full output saved to ${spillPath} (re-read with read_file)`
      : "full output was too large and could not be spilled to disk";

    return {
      ...result,
      content:
        `${head}\n\n... [output truncated: ${result.content.length} chars ≈ ${tokens} tokens; ${pointer}] ...\n\n${tail}`,
      metadata: {
        ...(result.metadata ?? {}),
        truncated: true,
        spillPath,
        originalTokens: tokens,
      },
    };
  }
}
