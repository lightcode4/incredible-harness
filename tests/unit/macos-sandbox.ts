import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { buildKernelSandboxArgv, detectKernelSandboxEngine } from "../../src/agent/tools/builtins.ts";

/**
 * macOS / Seatbelt leg of the sandbox.
 *
 * Mirrors `linux-sandbox.ts`: the argv half runs everywhere (the profile string is
 * the contract), and the execution half runs only where `sandbox-exec` exists.
 * These are the same six behaviours the Linux file asserts, on the engine that is
 * actually installed on this machine — previously they were only ever checked by
 * hand through `runProbe()`.
 */

const SEATBELT = "/usr/bin/sandbox-exec";

// `platform` is pinned: this half is the Seatbelt *profile string*, so it must build
// the same profile on every OS. Without the pin the suite on Linux silently falls
// into the bwrap branch and fails for a reason that has nothing to do with macOS.
const OPTIONS = {
  platform: "darwin" as const,
  network: { kind: "deny" as const },
  isolateProcesses: true,
  hideHome: true,
};

function argvFor(command: string, ws: string, overrides: Record<string, unknown> = {}): string[] {
  return buildKernelSandboxArgv(["/bin/sh", "-c", command], ws, { ...OPTIONS, ...overrides });
}

function profileFor(command: string, ws: string, overrides: Record<string, unknown> = {}): string {
  const argv = argvFor(command, ws, overrides);
  return argv[argv.indexOf("-p") + 1] ?? "";
}

/**
 * A path the user can write with no sandbox at all, but which the Seatbelt
 * profile does not allow. `/etc` cannot carry this claim: writing it needs root,
 * so an unprivileged confined attempt fails with or without a profile — the
 * assertion would be decorative, and as root it would touch the host for real.
 */
async function hostWritablePath(): Promise<string> {
  for (const dir of ["/private/var/tmp", "/var/tmp", "/Users/Shared"]) {
    const candidate = path.join(
      dir,
      `lc4-seatbelt-write-${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
    );
    try {
      await writeFile(candidate, "control\n", "utf8");
      await rm(candidate, { force: true });
      return candidate;
    } catch {
      // Not writable here; try the next candidate rather than pretend.
    }
  }
  throw new Error(
    "no host-writable path outside the seatbelt allowlist was found, so the write-confinement claim cannot be tested on this machine",
  );
}

function run(argv: string[], cwd: string): { code: number | null; out: string; err: string } {
  const [program, ...rest] = argv;
  const res = spawnSync(program!, rest, { cwd, encoding: "utf8", timeout: 30_000 });
  return { code: res.status, out: res.stdout ?? "", err: res.stderr ?? "" };
}

export function register(th: TestHarness): void {
  th.test("macos sandbox: the profile denies network, writes and credentials by default", () => {
    const ws = "/srv/ws";
    const profile = profileFor("echo hi", ws);
    const argv = argvFor("echo hi", ws);

    // Detection is stubbed rather than probed: the point here is "Darwin + a
    // sandbox-exec present resolves to Seatbelt", not this machine's inventory.
    expect(detectKernelSandboxEngine("darwin", () => true)).toBe("seatbelt");
    expect(argv[0]).toBe(SEATBELT);
    expect(argv[1]).toBe("-p");
    expect(profile).toContain("(version 1)");
    // Default deny for the two things that matter most.
    expect(profile).toContain("(deny network*)");
    expect(profile).toContain("(deny file-write*)");
    // Writes are reopened only inside the workspace and the temp dirs.
    expect(profile).toContain(`(allow file-write* (subpath "${ws}")`);
    expect(profile).toContain('(subpath "/tmp")');
    expect(profile).toContain('(subpath "/private/tmp")');
    // Credential paths are denied last, so the allow rules above cannot reopen them.
    for (const name of [".ssh", ".aws", ".gnupg", ".kube", ".netrc", ".git-credentials"]) {
      expect(profile).toContain(name);
    }
    const firstWriteDeny = profile.indexOf("(deny file-write*)");
    const writeAllow = profile.indexOf("(allow file-write*");
    expect(writeAllow).toBeGreaterThan(firstWriteDeny);
    // The command is the tail: nothing can be appended after it.
    expect(argv.slice(-3)).toEqual(["/bin/sh", "-c", "echo hi"]);
  });

  th.test("macos sandbox: hideHome masks the whole home; otherwise only credential dirs", () => {
    const home = os.homedir();
    const masked = profileFor("echo hi", "/srv/ws");
    expect(masked).toContain(`(deny file-read-data (subpath "${home}"))`);
    expect(masked).toContain(`(allow file-read-data (subpath "/srv/ws"))`);

    const partial = profileFor("echo hi", "/srv/ws", { hideHome: false });
    expect(partial).not.toContain(`(deny file-read-data (subpath "${home}"))`);
    // Even then, the credential paths are still denied individually.
    for (const name of [".ssh", ".aws", ".gnupg", ".kube"]) {
      expect(partial).toContain(`(subpath "${home}/${name}")`);
    }
  });

  th.test("macos sandbox: allow-network drops the deny, loopback-proxy adds only its port", () => {
    const allowed = profileFor("echo hi", "/srv/ws", { network: { kind: "allow" } });
    expect(allowed).not.toContain("(deny network*)");

    const proxy = profileFor("echo hi", "/srv/ws", { network: { kind: "loopback-proxy", port: 4599 } });
    expect(proxy).toContain("(deny network*)");
    // Seatbelt rejects the entire profile if this names an IP instead of localhost.
    expect(proxy).toContain('(allow network* (remote tcp "localhost:4599"))');
  });

  const runnable = process.platform === "darwin" && existsSync(SEATBELT);
  if (!runnable) {
    th.skip("macos sandbox: the built profile actually confines writes, home and network (needs sandbox-exec)", () => undefined);
    return;
  }

  th.test("macos sandbox: writes land in the workspace and nowhere else", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-seatbelt-"));
    try {
      const inside = run(argvFor("echo in > inside.txt && cat inside.txt", ws), ws);
      expect(inside.code).toBe(0);
      expect(inside.out.trim()).toBe("in");
      expect(existsSync(path.join(ws, "inside.txt"))).toBe(true);

      const home = os.homedir();
      const outside = path.join(home, `.lc4-seatbelt-escape-${process.pid}`);
      const escaped = run(argvFor(`echo x > '${outside}'`, ws), ws);
      expect(escaped.code === 0).toBe(false);
      expect(existsSync(outside)).toBe(false);

      // A path the user can write unconfined, which the profile must refuse. The
      // control write is what gives the refusal meaning.
      const hostPath = await hostWritablePath();
      await writeFile(hostPath, "control\n", "utf8");
      expect(existsSync(hostPath)).toBe(true);
      await rm(hostPath, { force: true });

      const hostile = run(argvFor(`echo hostile > '${hostPath}'`, ws), ws);
      expect(hostile.code === 0).toBe(false);
      expect(existsSync(hostPath)).toBe(false);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("macos sandbox: the home directory is unreadable while the workspace is readable", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-seatbelt-"));
    const probeDir = path.join(os.homedir(), `.lc4-seatbelt-probe-${process.pid}`);
    try {
      // Written from the host, then read from inside the sandbox: the only thing
      // between them is the profile.
      await mkdir(probeDir, { recursive: true });
      await writeFile(path.join(probeDir, "secret.txt"), "PRIVATE KEY\n", "utf8");

      await writeFile(path.join(ws, "visible.txt"), "workspace file\n", "utf8");
      const visible = run(argvFor("cat visible.txt", ws), ws);
      expect(visible.code).toBe(0);
      expect(visible.out.trim()).toBe("workspace file");

      // Positive control: the same file, same user, no profile. Without it an
      // "unreadable" verdict could just mean the path was wrong all along.
      expect(await readFile(path.join(probeDir, "secret.txt"), "utf8")).toContain("PRIVATE KEY");

      const secret = run(argvFor(`cat '${path.join(probeDir, "secret.txt")}'`, ws), ws);
      expect(secret.code === 0).toBe(false);
      expect(secret.out).not.toContain("PRIVATE KEY");

      if (existsSync(path.join(os.homedir(), ".ssh", "id_rsa"))) {
        const ssh = run(argvFor(`cat '${path.join(os.homedir(), ".ssh", "id_rsa")}'`, ws), ws);
        expect(ssh.code === 0).toBe(false);
        expect(ssh.out).not.toContain("PRIVATE KEY");
      }
    } finally {
      await rm(probeDir, { recursive: true, force: true });
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("macos sandbox: outbound network is refused, loopback included", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-seatbelt-"));
    // The server lives in a child process: spawnSync blocks this one's event loop,
    // so an in-process server could never answer the control request.
    const port = 45_000 + (process.pid % 900);
    const server = spawn(process.execPath, [
      "-e",
      `require("http").createServer((_q, r) => { r.writeHead(200); r.end("reachable"); }).listen(${port}, "127.0.0.1");`,
    ], { stdio: "ignore" });
    await new Promise((r) => setTimeout(r, 400));
    try {
      // Sanity: the same URL answers from outside the sandbox.
      const control = spawnSync("/usr/bin/curl", ["-s", "-m", "3", `http://127.0.0.1:${port}`], { encoding: "utf8" });
      expect(control.stdout.includes("reachable")).toBe(true);

      const denied = run(
        argvFor(`/usr/bin/curl -s -m 3 'http://127.0.0.1:${port}'; echo rc=$?`, ws),
        ws,
      );
      // curl exits non-zero because the connection itself is denied.
      expect(denied.out.includes("rc=0")).toBe(false);
      expect(denied.out.includes("reachable")).toBe(false);
    } finally {
      server.kill();
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("macos sandbox: exit codes survive the wrapper and workspace files round-trip", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-seatbelt-"));
    try {
      expect(run(argvFor("exit 7", ws), ws).code).toBe(7);
      await writeFile(path.join(ws, "readable.txt"), "content\n", "utf8");
      const read = run(argvFor("cat readable.txt", ws), ws);
      expect(read.code).toBe(0);
      expect(read.out.trim()).toBe("content");
      expect((await readFile(path.join(ws, "readable.txt"), "utf8")).trim()).toBe("content");
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });
}
