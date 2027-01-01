import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { buildKernelSandboxArgv } from "../../src/agent/tools/builtins.ts";
import { encodeEgressPolicy } from "../../src/agent/process-egress.ts";

/**
 * Linux / Bubblewrap leg of the sandbox.
 *
 * The argv half runs on every machine, because the argv is the contract: it is
 * what the kernel will actually be handed. The execution half needs a real Linux
 * kernel with bwrap installed and is registered as a skip elsewhere, so a green
 * macOS run can never be mistaken for a verified Linux sandbox. Run it on the
 * Linux box (or in a container) with:
 *
 *   scripts/linux-sandbox-e2e.sh
 */

const BWRAP = "/usr/bin/bwrap";

const OPTIONS = {
  platform: "linux" as const,
  bwrapPath: BWRAP,
  fileExists: () => true,
  isolateProcesses: true,
  hideHome: true,
  network: { kind: "deny" as const },
};

function argvFor(command: string, ws: string, overrides: Record<string, unknown> = {}): string[] {
  return buildKernelSandboxArgv(["/bin/sh", "-c", command], ws, { ...OPTIONS, ...overrides });
}

function flagAfter(argv: string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
}

/** Run argv through the real bwrap and report what the kernel did. */
function run(argv: string[], cwd: string): { code: number | null; out: string; err: string } {
  const [program, ...rest] = argv;
  const res = spawnSync(program!, rest, { cwd, encoding: "utf8", timeout: 30_000 });
  return { code: res.status, out: res.stdout ?? "", err: res.stderr ?? "" };
}

export function register(th: TestHarness): void {
  th.test("linux sandbox: the argv confines home, network and process namespace", () => {
    const ws = "/srv/ws";
    const argv = argvFor("echo hi", ws);

    expect(argv[0]).toBe(BWRAP);
    // Nothing outlives the parent: a sandboxed child cannot be left orphaned.
    expect(argv).toContain("--die-with-parent");
    // Network deny is the default, not an opt-in.
    expect(argv).toContain("--unshare-net");
    expect(argv).toContain("--unshare-pid");
    // The root is read-only, and the workspace is the one writable bind.
    expect(flagAfter(argv, "--ro-bind")).toBe("/");
    expect(argv[argv.indexOf("--bind") + 1]).toBe(ws);
    expect(argv[argv.indexOf("--bind") + 2]).toBe(ws);
    // The whole home directory is masked, which is what hides ~/.ssh and friends.
    const maskPairs: Array<[string, string]> = [];
    argv.forEach((a, i) => { if (a === "--tmpfs" && argv[i + 1]) maskPairs.push([a, argv[i + 1]!]); });
    expect(maskPairs.some(([, dir]) => dir === os.homedir())).toBe(true);
    expect(maskPairs.some(([, dir]) => dir === "/tmp")).toBe(true);
    expect(flagAfter(argv, "--chdir")).toBe(ws);
    // The command is the tail of the line: nothing follows it that could append.
    expect(argv.slice(-3)).toEqual(["/bin/sh", "-c", "echo hi"]);

    // A writable root bind would be the whole ballgame.
    const writableRoot = argv.some((a, i) => a === "--bind" && argv[i + 2] === "/");
    expect(writableRoot).toBe(false);
  });

  th.test("linux sandbox: allow-network drops only the net namespace, keeps the rest", () => {
    const argv = argvFor("echo hi", "/srv/ws", { network: { kind: "allow" } });
    expect(argv).not.toContain("--unshare-net");
    expect(argv).toContain("--unshare-pid");
    expect(argv).toContain("--die-with-parent");
  });

  th.test("linux sandbox: without hideHome the credential dirs are masked one by one", () => {
    const home = os.homedir();
    const argv = argvFor("echo hi", "/srv/ws", { hideHome: false });
    expect(argv).not.toContain(home);
    for (const dir of [".ssh", ".aws", ".gnupg", ".kube"]) {
      expect(argv).toContain(path.join(home, dir));
    }
    // Masks are tmpfs mounts over the paths themselves, so each one is present...
    for (const dir of [".ssh", ".aws", ".gnupg", ".kube"]) {
      const i = argv.indexOf(path.join(home, dir));
      expect(argv[i - 1]).toBe("--tmpfs");
    }
    // ...and the root is still read-only, so the masks cannot be undone by a write.
    expect(argv).toContain("--ro-bind");
    expect(argv.some((a, i) => a === "--bind" && argv[i + 2] === "/")).toBe(false);
  });

  th.test("linux sandbox: a machine with no bwrap refuses instead of running unconfined", () => {
    let threw: unknown;
    try {
      buildKernelSandboxArgv(["echo", "hi"], "/srv/ws", { ...OPTIONS, fileExists: () => false });
    } catch (e) {
      threw = e;
    }
    expect(threw instanceof Error).toBe(true);
    expect(String((threw as Error).name)).toBe("SandboxUnavailableError");
    expect(String((threw as Error).message)).toContain("bubblewrap");
  });

  const runnable = process.platform === "linux" && existsSync(BWRAP);
  if (!runnable) {
    th.skip(
      "linux sandbox: the built argv actually confines writes, home, network and /tmp on a real kernel (run scripts/linux-sandbox-e2e.sh on Linux)",
      () => undefined,
    );
    return;
  }

  th.test("linux sandbox: writes land inside the workspace and nowhere else", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-bwrap-"));
    try {
      const inside = run(argvFor("echo in > inside.txt && cat inside.txt", ws), ws);
      expect(inside.code).toBe(0);
      expect(inside.out.trim()).toBe("in");
      expect(existsSync(path.join(ws, "inside.txt"))).toBe(true);

      const outside = path.join(os.homedir(), `.lc4-escape-${process.pid}`);
      const escaped = run(argvFor(`echo x > '${outside}'`, ws), ws);
      expect(escaped.code === 0).toBe(false);
      expect(existsSync(outside)).toBe(false);

      // The root filesystem is read-only even though the workspace is writable.
      const etc = run(argvFor("touch /etc/lc4-should-not-exist", ws), ws);
      expect(etc.code === 0).toBe(false);
      expect(existsSync("/etc/lc4-should-not-exist")).toBe(false);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("linux sandbox: the home directory and its credentials are unreadable", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-bwrap-"));
    try {
      const home = os.homedir();
      // Home is a tmpfs, so listing it shows nothing, and a known secret path fails.
      const listed = run(argvFor("ls -a \"$HOME\"", ws), ws);
      expect(listed.out.trim().split("\n").filter((l) => l && l !== "." && l !== "..")).toEqual([]);

      const ssh = run(argvFor(`cat '${path.join(home, ".ssh", "id_rsa")}' 2>&1`, ws), ws);
      expect(ssh.code === 0).toBe(false);
      expect(ssh.out).not.toContain("PRIVATE KEY");
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("linux sandbox: the network is only loopback, and /tmp does not leak out", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-bwrap-"));
    try {
      const loop = run(argvFor("test -e /sys/class/net/lo; echo $?", ws), ws);
      expect(loop.out.trim()).toBe("0");
      const uplink = run(argvFor("test -e /sys/class/net/eth0 || test -e /sys/class/net/enp0s3; echo $?", ws), ws);
      expect(uplink.out.trim()).not.toBe("0");

      // /tmp inside the sandbox is its own tmpfs: a file written there must not
      // appear on the host's /tmp.
      const marker = `lc4-tmp-leak-${process.pid}`;
      const tmp = run(argvFor(`echo leaked > /tmp/${marker}`, ws), ws);
      expect(tmp.code).toBe(0);
      expect(existsSync(`/tmp/${marker}`)).toBe(false);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("linux sandbox: the namespace proxy is the only egress path, and it enforces the policy", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-bwrap-"));
    const token = "linux-egress-token";
    const port = 18_300 + (process.pid % 400);
    const policy = { mode: "allowlist" as const, allowedDomains: ["api.example.com"] };
    try {
      // The launcher runs inside the isolated netns and starts the policy proxy
      // there, so the target has a proxy to talk to but no route of its own.
      const argv = buildKernelSandboxArgv(
        [
          process.execPath,
          "--experimental-strip-types",
          path.resolve("src/cli.ts"),
          "__egress-exec",
          "--",
          "/bin/sh",
          "-c",
          `printf '%s\\n' "$HTTPS_PROXY"; curl -sS -m 5 http://blocked.invalid/ ; echo " rc=$?"`,
        ],
        ws,
        {
          ...OPTIONS,
          network: { kind: "namespace-proxy", port, token, policy, policyEncoded: encodeEgressPolicy(policy) },
          runtime: { execPath: process.execPath, entry: path.resolve("src/cli.ts") },
        },
      );

      const proxied = await new Promise<{ code: number | null; out: string }>((resolve, reject) => {
        const child = spawn(argv[0]!, argv.slice(1), {
          cwd: ws,
          env: { ...process.env, LC4_EGRESS_PORT: String(port), LC4_EGRESS_TOKEN: token, LC4_EGRESS_POLICY_B64: encodeEgressPolicy(policy) },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        child.stdout.on("data", (chunk) => (out += chunk.toString("utf8")));
        child.stderr.on("data", (chunk) => (out += chunk.toString("utf8")));
        child.once("error", reject);
        child.once("close", (code) => resolve({ code, out }));
      });

      // The target saw a proxy URL...
      expect(proxied.out).toContain(`http://lc:${token}@127.0.0.1:${port}`);
      // ...and the non-allowlisted host was refused by that proxy, not by DNS luck.
      expect(proxied.out).toContain("EGRESS_DENIED");

      // Without the proxy the same host is unreachable at all: the netns has no route.
      const direct = run(argvFor("curl -sS -m 3 http://blocked.invalid/ ; echo \" rc=$?\"", ws), ws);
      expect(direct.out).toContain("rc=0").toBe(false);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("linux sandbox: exit codes and workspace reads survive the wrapper", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-bwrap-"));
    try {
      expect(run(argvFor("exit 7", ws), ws).code).toBe(7);
      const { writeFile } = await import("node:fs/promises");
      const file = path.join(ws, "readable.txt");
      await writeFile(file, "content\n", "utf8");
      const read = run(argvFor("cat readable.txt", ws), ws);
      expect(read.code).toBe(0);
      expect(read.out.trim()).toBe("content");
      expect((await readFile(file, "utf8")).trim()).toBe("content");
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });
}
