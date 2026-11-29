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

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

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
    return this.list().map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
  }

  clone(): ToolRegistry {
    const copy = new ToolRegistry();
    for (const tool of this.tools.values()) {
      copy.register(tool);
    }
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

      if (typeof rawResult === "string") {
        return { content: rawResult, isError: false };
      }
      return rawResult;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { content: `Tool "${name}" failed: ${message}`, isError: true };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
