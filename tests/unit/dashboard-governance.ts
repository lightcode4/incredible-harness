import { readFile } from "node:fs/promises";
import type { TestHarness } from "../../src/testing/harness.ts";

export function register(th: TestHarness): void {
  th.test("governance dashboard defines shared API helper before egress actions", async () => {
    const html = await readFile(new URL("../../src/ui/dashboard.html", import.meta.url), "utf8");
    const mainScriptStart = html.indexOf('<script>\nconst esc');
    const apiDefinition = html.indexOf("async function api(path, options = {})", mainScriptStart);
    const egressHandler = html.indexOf("window.issueEgressGrant", apiDefinition);
    const filesystemHandler = html.indexOf("window.openFilesystemGrantModal", apiDefinition);

    if (mainScriptStart < 0) throw new Error("main dashboard script was not found");
    if (apiDefinition < 0) throw new Error("shared dashboard API helper is missing");
    if (egressHandler < 0 || egressHandler < apiDefinition) {
      throw new Error("egress action is defined before the shared API helper");
    }
    if (filesystemHandler >= 0 && filesystemHandler < apiDefinition) {
      throw new Error("filesystem action is defined before the shared API helper");
    }
  });
}
