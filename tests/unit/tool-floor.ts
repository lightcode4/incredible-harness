import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { AgentHarness } from "../../src/agent/harness.ts";
import { PermissionPresets } from "../../src/agent/permissions.ts";
import { MockProvider } from "../../src/agent/providers/mock.ts";
import { createBuiltinTools } from "../../src/agent/tools/builtins.ts";
import { createClaudeAppTools } from "../../src/agent/tools/web.ts";
import { readPdfTool } from "../../src/agent/tools/pdf.ts";
import { readArchiveTool, readDocumentTool, readMediaTool } from "../../src/agent/tools/documents.ts";
import { ToolRegistry } from "../../src/agent/tools/registry.ts";
import {
  CHAT_TOOL_FLOOR,
  CORE_TOOL_FLOOR,
  READONLY_TOOL_FLOOR,
  checkToolFloor,
  ToolFloorError,
} from "../../src/agent/tool-floor.ts";
import { expect, type TestHarness } from "../../src/testing/harness.ts";

/**
 * The floor exists because "which tools do I have" depended on which entry point
 * built the harness: `task_write` lived only in the dashboard's registry, and
 * `run_tests` in nobody's. Both were found by hand. These assertions make the
 * next one fail on the next test run instead of on a user's turn.
 */

const options = (extra: Record<string, unknown> = {}) => ({
  provider: new MockProvider([{ content: "ok" }]),
  workspaceDir: os.tmpdir(),
  sessionId: "floor",
  trigger: "user" as const,
  permissions: PermissionPresets.allowAll(),
  ...extra,
});

export function register(th: TestHarness): void {
  th.test("tool floor: the pure check agrees with the harness, and names what is missing", () => {
    const core = checkToolFloor("core", CORE_TOOL_FLOOR);
    expect(core.ok).toBe(true);
    expect(core.missing.length).toBe(0);

    const missing = checkToolFloor("core", ["read_file", "grep"]);
    expect(missing.ok).toBe(false);
    expect(missing.missing.includes("run_tests")).toBe(true);
    expect(missing.missing.includes("read_file")).toBe(false);

    expect(checkToolFloor("readonly", ["read_file", "list_files", "grep", "tool_search"]).ok).toBe(true);
    expect(checkToolFloor("none", []).ok).toBe(true);
  });

  th.test("tool floor: a default harness clears the core floor without anyone registering anything", () => {
    const harness = new AgentHarness(options());
    const names = harness.tools.list().map((tool) => tool.name);
    const report = checkToolFloor("core", names);
    expect(report.ok).toBe(true);
    // The floor must be about real capability, not names that happen to exist.
    expect(names.includes("task_write")).toBe(true);
    expect(names.includes("run_tests")).toBe(true);
    expect(names.includes("tool_search")).toBe(true);
  });

  th.test("tool floor: a narrow registry fails at construction and says which door and which tools", () => {
    let error: unknown;
    try {
      // Exactly the shape that produced the old bug: a caller hands in its own
      // registry and the builtins never arrive.
      new AgentHarness(
        options({
          tools: new ToolRegistry(),
          surface: "gateway session",
        }),
      );
    } catch (err) {
      error = err;
    }
    expect(error instanceof ToolFloorError).toBe(true);
    const typed = error as ToolFloorError;
    expect(typed.name).toBe("ToolFloorError");
    expect(typed.missing.includes("read_file")).toBe(true);
    expect(typed.missing.includes("run_tests")).toBe(true);
    expect(typed.message).toContain("gateway session");
    expect(typed.message).toContain('capabilityFloor: "readonly" | "none"');
  });

  th.test("tool floor: narrowing is allowed when declared, and only then", () => {
    const readOnly = new ToolRegistry().registerAll(
      createBuiltinTools().filter((tool) => READONLY_TOOL_FLOOR.includes(tool.name as never)),
    );
    // Undeclared narrowing is still a construction error…
    let undeclared: unknown;
    try {
      new AgentHarness(options({ tools: readOnly, surface: "read-only child" }));
    } catch (err) {
      undeclared = err;
    }
    expect(undeclared instanceof ToolFloorError).toBe(true);

    // …and declared narrowing is accepted.
    const harness = new AgentHarness(
      options({ tools: readOnly, capabilityFloor: "readonly", surface: "read-only child" }),
    );
    expect(harness.tools.get("write_file")).toBe(undefined);
    expect(harness.tools.get("read_file") !== undefined).toBe(true);
  });

  th.test("tool floor: the chat tier checks the tools the chat prompt actually promises", () => {
    // The dashboard's global chat is web + artifacts + documents + task list.
    const chatTools = new ToolRegistry()
      .registerAll(createClaudeAppTools())
      .registerAll([readPdfTool, readDocumentTool, readArchiveTool, readMediaTool]);
    const harness = new AgentHarness(
      options({ tools: chatTools, capabilityFloor: "chat", surface: "dashboard chat session" }),
    );
    expect(harness.tools.get("web_search") !== undefined).toBe(true);
    expect(harness.tools.get("run_shell")).toBe(undefined);

    // Drop the tool the prompt names and the surface stops being constructed,
    // instead of the model narrating a search it cannot perform.
    const noWeb = new ToolRegistry().register(readPdfTool);
    let error: unknown;
    try {
      new AgentHarness(options({ tools: noWeb, capabilityFloor: "chat", surface: "dashboard chat session" }));
    } catch (err) {
      error = err;
    }
    expect(error instanceof ToolFloorError).toBe(true);
    expect((error as ToolFloorError).missing.includes("web_search")).toBe(true);
    expect(checkToolFloor("chat", CHAT_TOOL_FLOOR).ok).toBe(true);
  });

  th.test("tool floor: no production construction site silently narrows the surface", () => {
    // Every `new AgentHarness({...})` under src/ that hands in its own `tools`
    // must carry an explicit capabilityFloor or be the shared builtin set. This
    // is a source-level assertion on purpose: the runtime gate catches a narrow
    // registry only on the path that actually builds it, and dead paths do not
    // get built in tests.
    const root = path.resolve("src");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const full = path.join(dir, entry);
        if (statSync(full).isDirectory()) walk(full);
        else if (entry.endsWith(".ts") && !entry.endsWith(".embed.ts")) files.push(full);
      }
    };
    walk(root);

    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      let at = text.indexOf("new AgentHarness(");
      while (at !== -1) {
        // Walk to the matching close paren, ignoring strings and comments in the
        // crude way that is enough for this codebase's option literals.
        let depth = 0;
        let i = at + "new AgentHarness".length;
        let inString: string | null = null;
        for (; i < text.length; i += 1) {
          const ch = text[i]!;
          if (inString) {
            if (ch === "\\") i += 1;
            else if (ch === inString) inString = null;
            continue;
          }
          if (ch === '"' || ch === "'" || ch === "`") inString = ch;
          else if (ch === "(") depth += 1;
          else if (ch === ")") {
            depth -= 1;
            if (depth === 0) break;
          }
        }
        const literal = text.slice(at, i + 1);
        const line = text.slice(0, at).split("\n").length;
        const passesTools = /\btools\s*:/.test(literal);
        const declaresFloor = /capabilityFloor\s*:/.test(literal);
        const mentionsBuiltins = /createBuiltinTools/.test(literal);
        if (passesTools && !declaresFloor && !mentionsBuiltins) {
          const rel = path.relative(process.cwd(), file).replaceAll("\\", "/");
          offenders.push(`${rel}:${line}`);
        }
        at = text.indexOf("new AgentHarness(", at + 1);
      }
    }

    expect(offenders.join(", ")).toBe("");
  });
}
