import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { createServer } from "node:http";
import net from "node:net";
import { buildKernelSandboxArgv } from "../../src/agent/tools/builtins.ts";
import { startProcessEgressProxy } from "../../src/agent/process-egress.ts";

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

/**
 * Can this host give bwrap a *process* namespace?
 *
 * Mounting a fresh `/proc` for a new pid namespace needs privileges a nested
 * container usually does not have (Kata and similar sandboxes run with
 * `CapEff: 0`), and it fails as `bwrap: Can't mount proc on /proc: Operation not
 * permitted`. Every other layer works without it, so the choice is: run what can
 * be run, and say plainly which layer did not run — never quietly weaken the
 * sandbox and report green.
 */
function canIsolatePids(): boolean {
  if (!existsSync(BWRAP)) return false;
  const probe = spawnSync(
    BWRAP,
    ["--unshare-pid", "--proc", "/proc", "--ro-bind", "/", "/", "/bin/true"],
    { stdio: "ignore", timeout: 20_000 },
  );
  return probe.status === 0;
}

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

/**
 * A path the current user can write *when nothing is in the way*, which the
 * sandbox nevertheless does not allow.
 *
 * Root-only paths such as `/etc` and `/opt` cannot carry the confinement claim:
 * an unprivileged run fails to write them with or without a sandbox, so the
 * assertion would pass even if the sandbox were removed entirely — and if the
 * suite ever ran as root, the same line would really write to the host. The
 * comparison only means something when the control write succeeds.
 */
async function hostWritablePath(): Promise<string> {
  for (const dir of ["/var/tmp", path.dirname(os.homedir())]) {
    const candidate = path.join(
      dir,
      `lc4-host-write-${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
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
    "no host-writable path outside the sandbox allowlist was found, so the write-confinement claim cannot be tested on this machine",
  );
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

  const PID_ISOLATION = canIsolatePids();
  const execOptions = (): Record<string, unknown> => ({ ...OPTIONS, isolateProcesses: PID_ISOLATION });
  const execArgv = (command: string, ws: string, overrides: Record<string, unknown> = {}) =>
    buildKernelSandboxArgv(["/bin/sh", "-c", command], ws, { ...execOptions(), ...overrides });
  const exec = (command: string, ws: string, overrides: Record<string, unknown> = {}) =>
    run(execArgv(command, ws, overrides), ws);

  if (!PID_ISOLATION) {
    th.skip(
      "linux sandbox: the command runs in its own process namespace (this host refuses a fresh /proc for a new pid namespace — nested container with CapEff 0)",
      () => undefined,
    );
  }

  th.test("linux sandbox: writes land inside the workspace and nowhere else", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-bwrap-"));
    try {
      const inside = exec("echo in > inside.txt && cat inside.txt", ws);
      expect(inside.code).toBe(0);
      expect(inside.out.trim()).toBe("in");
      expect(existsSync(path.join(ws, "inside.txt"))).toBe(true);

      // Writing into $HOME "succeeds" — it is a tmpfs — but the bytes must never
      // reach the host. That is the confinement claim; an exit code is not.
      const outside = path.join(os.homedir(), `.lc4-escape-${process.pid}`);
      exec(`echo x > '${outside}'`, ws);
      expect(existsSync(outside)).toBe(false);

      // A location the user can write unconfined but the sandbox must refuse. The
      // control write proves the path is writable at all; without it, a refused
      // write would prove nothing about the sandbox.
      const hostPath = await hostWritablePath();
      await writeFile(hostPath, "control\n", "utf8");
      expect(existsSync(hostPath)).toBe(true);
      await rm(hostPath, { force: true });

      const hostile = exec(`echo hostile > '${hostPath}'`, ws);
      expect(hostile.code === 0).toBe(false);
      expect(existsSync(hostPath)).toBe(false);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("linux sandbox: the home directory and its credentials are unreadable", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-bwrap-"));
    try {
      const home = os.homedir();
      // Home is a tmpfs, so listing it shows nothing, and a known secret path fails.
      const listed = exec("ls -a \"$HOME\"", ws);
      // An empty listing only means "nothing in home" if ls actually ran: without
      // this, a sandbox that refuses to start would also produce empty stdout and
      // the claim would pass on a failure that says the opposite.
      expect(listed.code).toBe(0);
      expect(listed.out.trim().split("\n").filter((l) => l && l !== "." && l !== "..")).toEqual([]);

      const ssh = exec(`cat '${path.join(home, ".ssh", "id_rsa")}' 2>&1`, ws);
      expect(ssh.code === 0).toBe(false);
      expect(ssh.out).not.toContain("PRIVATE KEY");
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("linux sandbox: the network is only loopback, and /tmp does not leak out", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-bwrap-"));
    try {
      // Ask the namespace, not /sys: sysfs is a host bind mount, so
      // /sys/class/net lists the *host's* interfaces even inside a new netns.
      const links = exec("ip -o link show", ws);
      expect(links.code).toBe(0);
      expect(links.out).toContain("lo");
      const uplink = ["eth0", "enp0s3", "ens3", "wlan0"].some((name) =>
        new RegExp(`\\b${name}\\b`).test(links.out),
      );
      expect(uplink).toBe(false);

      // /tmp inside the sandbox is its own tmpfs: a file written there must not
      // appear on the host's /tmp.
      const marker = `lc4-tmp-leak-${process.pid}`;
      const tmp = exec(`echo leaked > /tmp/${marker}`, ws);
      expect(tmp.code).toBe(0);
      expect(existsSync(`/tmp/${marker}`)).toBe(false);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  const runtimeEntry = path.resolve("src/cli.ts");
  if (runtimeEntry.startsWith(os.tmpdir())) {
    th.skip(
      "linux sandbox: egress is routed out through a unix socket (run from a checkout outside /tmp: bwrap masks /tmp, so the runtime entry would be invisible)",
      () => undefined,
    );
  }

  th.test("linux sandbox: egress is routed out through a unix socket, and the policy is enforced outside", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-bwrap-"));
    const token = "linux-egress-token";
    const relayPort = 18_300 + (process.pid % 400);
    const socketDir = await mkdtemp(path.join(os.tmpdir(), "lc4-egress-"));
    const socketPath = path.join(socketDir, "egress.sock");
    const policy = { mode: "allowlist" as const, allowedDomains: ["127.0.0.1"], allowLocal: true };

    // A host-local upstream the allowlist names. It is on the host side, which is
    // exactly where the sandbox cannot route to on its own.
    const upstream = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("bwrap-upstream-bytes\n");
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as net.AddressInfo).port;

    const proxy = await startProcessEgressProxy({ policy, token, listenPath: socketPath });
    await chmod(socketPath, 0o777);

    try {
      const argv = buildKernelSandboxArgv(
        ["/bin/sh", "-c", "true"],
        ws,
        {
          ...execOptions(),
          network: { kind: "namespace-relay", port: relayPort, token, upstreamPath: socketPath, socketDir },
          runtime: { execPath: process.execPath, entry: path.resolve("src/cli.ts") },
        },
      );

      const inSandbox = (command: string) =>
        new Promise<{ code: number | null; out: string }>((resolve, reject) => {
          // The argv baked in `__egress-exec`, so rerun bwrap with a replaced target.
          const cut = argv.indexOf("__egress-exec");
          const head = argv.slice(0, cut + 1);
          const full = [...head, "--", "/bin/sh", "-c", command];
          const child = spawn(full[0]!, full.slice(1), {
            cwd: ws,
            env: {
              ...process.env,
              LC4_EGRESS_PORT: String(relayPort),
              LC4_EGRESS_TOKEN: token,
              LC4_EGRESS_UPSTREAM_SOCKET: socketPath,
            },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let out = "";
          child.stdout.on("data", (chunk) => (out += chunk.toString("utf8")));
          child.stderr.on("data", (chunk) => (out += chunk.toString("utf8")));
          child.once("error", reject);
          child.once("close", (code) => resolve({ code, out }));
        });

      // The socket really is visible inside the sandbox, past `--tmpfs /tmp`.
      const seen = await inSandbox(`test -S '${socketPath}' && echo socket-visible`);
      expect(seen.out).toContain("socket-visible");

      // An allowlisted host returns real bytes through the relay and the proxy.
      const allowed = await inSandbox(`curl -sS --max-time 10 http://127.0.0.1:${upstreamPort}/marker`);
      expect(allowed.out).toContain("bwrap-upstream-bytes");

      // A host outside the allowlist is refused by the proxy, not by luck.
      const denied = await inSandbox(
        `curl -sS --max-time 10 -w ' %{http_code}' http://blocked.invalid/`,
      );
      expect(denied.out).toContain("EGRESS_DENIED");
      expect(denied.out).toContain("403");

      // Without the relay the same allowlisted host is unreachable: no route.
      const direct = exec(`curl -sS -m 3 http://127.0.0.1:${upstreamPort}/marker; echo " rc=$?"`, ws);
      expect(direct.out.includes("rc=0")).toBe(false);
    } finally {
      await proxy.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      await rm(ws, { recursive: true, force: true });
      await rm(socketDir, { recursive: true, force: true });
    }
  });

  th.test("linux sandbox: exit codes and workspace reads survive the wrapper", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-bwrap-"));
    try {
      expect(exec("exit 7", ws).code).toBe(7);
      const { writeFile } = await import("node:fs/promises");
      const file = path.join(ws, "readable.txt");
      await writeFile(file, "content\n", "utf8");
      const read = exec("cat readable.txt", ws);
      expect(read.code).toBe(0);
      expect(read.out.trim()).toBe("content");
      expect((await readFile(file, "utf8")).trim()).toBe("content");
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });
}
