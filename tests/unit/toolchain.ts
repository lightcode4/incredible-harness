import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import {
  TOOLCHAIN_CATALOG,
  exeName,
  managedBinDir,
  pickAsset,
  recipeFor,
  stripAnsi,
} from "../../src/agent/toolchain.ts";

/**
 * The toolchain is allowed to differ per platform, but it may never invent a
 * command: every argv in the catalog is literal and the request only names a
 * binary. These tests pin that contract without touching the network.
 */
export function register(th: TestHarness): void {
  th.test("Toolchain — managed bin directory is user-scoped on all three platforms", async () => {
    expect(managedBinDir("darwin", "/Users/me")).toBe(path.posix.join("/Users/me", ".lightcode4", "tools", "bin"));
    expect(managedBinDir("linux", "/home/me")).toBe(path.posix.join("/home/me", ".lightcode4", "tools", "bin"));
    expect(managedBinDir("win32", "C:/Users/Me", { LOCALAPPDATA: "C:\\Users\\Me\\AppData\\Local" })).toBe(
      path.win32.join("C:\\Users\\Me\\AppData\\Local", "lightcode4", "tools", "bin"),
    );
    // No LOCALAPPDATA → still user-scoped, never a system directory.
    const fallback = managedBinDir("win32", "C:/Users/Me", {});
    expect(fallback.toLowerCase().includes("program files")).toBe(false);
    expect(fallback.toLowerCase().includes("appdata")).toBe(true);
  });

  th.test("Toolchain — Windows binaries get an .exe suffix, POSIX ones do not", async () => {
    expect(exeName("nuclei", "win32")).toBe("nuclei.exe");
    expect(exeName("nuclei.exe", "win32")).toBe("nuclei.exe");
    expect(exeName("nuclei", "darwin")).toBe("nuclei");
    expect(exeName("nuclei", "linux")).toBe("nuclei");
  });

  th.test("Toolchain — every recipe is complete, and every step is a literal argv", async () => {
    expect(TOOLCHAIN_CATALOG.length > 10).toBe(true);
    for (const recipe of TOOLCHAIN_CATALOG) {
      expect(recipe.bin.length > 0).toBe(true);
      expect(recipe.versionArgs.length > 0).toBe(true);
      const platforms = Object.keys(recipe.platforms);
      expect(platforms.length > 0).toBe(true);
      for (const p of platforms) {
        const steps = recipe.platforms[p as "darwin"]!;
        expect(steps.length > 0).toBe(true);
        for (const step of steps) {
          // Commands come from the fixed vocabulary, never from a caller.
          expect(step.cmd.length > 0).toBe(true);
          expect(typeof step.show === "string" && step.show.length > 0).toBe(true);
          expect(Array.isArray(step.argv)).toBe(true);
          for (const arg of step.argv) expect(typeof arg === "string").toBe(true);
          if (step.channel === "github") expect(step.argv.length).toBe(3);
          // argv is executed directly. A standalone "|" may be a legitimate
          // regex alternation (for example macOS_arm64|macOS_amd64); reject
          // only separators and shell expansion syntax that would become
          // dangerous if a future runner accidentally enabled a shell.
          const joined = `${step.cmd} ${step.argv.join(" ")}`;
          expect(/[;&`]|\$\(|\$\{/.test(joined)).toBe(false);
        }
      }
    }
  });

  th.test("Toolchain — install steps never opt into shell execution", async () => {
    const source = readFileSync(new URL("../../src/agent/toolchain.ts", import.meta.url), "utf8");
    expect(source).toContain("spawn(step.cmd, step.argv");
    expect(source).not.toContain("shell: true");
  });

  th.test("Toolchain — all three platforms have a resolution path for the core recon stack", async () => {
    const core = ["subfinder", "httpx", "nuclei", "ffuf", "nmap", "git", "go"];
    for (const bin of core) {
      const recipe = recipeFor(bin);
      expect(Boolean(recipe)).toBe(true);
      if (!recipe) continue;
      for (const p of ["darwin", "win32", "linux"] as const) {
        const steps = recipe.platforms[p];
        expect(Boolean(steps && steps.length)).toBe(true);
      }
    }
  });

  th.test("Toolchain — tools without a scriptable install say why instead of pretending", async () => {
    const docker = recipeFor("docker");
    expect(Boolean(docker)).toBe(true);
    expect(!docker!.platforms.darwin).toBe(true);
    expect(Boolean(docker!.unavailable?.darwin)).toBe(true);
    expect(Boolean(docker!.unavailable?.win32)).toBe(true);
    expect(Boolean(docker!.platforms.linux?.length)).toBe(true);

    const masscan = recipeFor("masscan");
    expect(Boolean(masscan!.unavailable?.win32)).toBe(true);
  });

  th.test("Toolchain — release asset matching prefers the requested platform build", async () => {
    const names = [
      "nuclei_3.11.1_linux_amd64.zip",
      "nuclei_3.11.1_macOS_arm64.zip",
      "nuclei_3.11.1_windows_amd64.zip",
      "checksums.txt",
    ];
    expect(pickAsset(names, "macOS_arm64|macOS_amd64")).toBe("nuclei_3.11.1_macOS_arm64.zip");
    expect(pickAsset(names, "windows_amd64")).toBe("nuclei_3.11.1_windows_amd64.zip");
    expect(pickAsset(names, "linux_arm64")).toBe(null);
    // A pattern that only matches a non-archive never yields a download.
    expect(pickAsset(["nuclei_checksums.txt"], "checksums")).toBe(null);
  });

  th.test("Toolchain — version banners are stripped of ANSI colour before display", async () => {
    const raw = "\u001b[34mINF\u001b[0m Nuclei Engine Version: v3.11.1";
    expect(stripAnsi(raw)).toBe("INF Nuclei Engine Version: v3.11.1");
    expect(stripAnsi("\u001b[1;32mok\u001b[0m")).toBe("ok");
    expect(stripAnsi("plain")).toBe("plain");
  });
}
