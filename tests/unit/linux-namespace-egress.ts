import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { expect, type TestHarness } from "../../src/testing/harness.ts";
import { buildKernelSandboxArgv } from "../../src/agent/tools/builtins.ts";
import {
  planShellEgress,
  startProcessEgressProxy,
  type EgressPolicy,
} from "../../src/agent/process-egress.ts";

/**
 * Linux namespace egress, routed over a unix socket.
 *
 * A network namespace has no route to the host, which used to leave the Linux
 * allowlist leg with no honest answer: a proxy bound inside the namespace has no
 * upstream, and a proxy bound on the host is unreachable. The route that does
 * work is a unix socket in the shared filesystem — the policy stays outside the
 * sandbox, the sandboxed process runs a dumb loopback relay, and neither needs
 * CAP_NET_ADMIN.
 *
 * The planning half runs on every OS (it is argv and env, which is the contract).
 * The execution half needs real Linux with `unshare`, so it is skipped elsewhere
 * and can be run alone on a Linux host:
 *
 *   node --experimental-strip-types tests/run.ts "linux namespace egress"
 */

const POLICY: EgressPolicy = {
  mode: "allowlist",
  allowedDomains: ["127.0.0.1"],
  allowLocal: true,
} as EgressPolicy;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error("no port"))));
    });
  });
}

function canUnshare(): boolean {
  if (process.platform !== "linux") return false;
  const probe = spawnSync("unshare", ["-Urn", "true"], { stdio: "ignore" });
  return probe.status === 0;
}

export function register(th: TestHarness): void {
  th.test("linux namespace egress: the plan routes the proxy over a unix socket", async () => {
    const plan = await planShellEgress({
      policy: POLICY,
      enforce: true,
      sandboxEnabled: true,
      platform: "linux",
      linuxNamespaceProxy: true,
      command: "curl https://127.0.0.1/",
    });

    expect(plan.mode).toBe("namespace-relay");
    const relay = plan.sandboxNetwork;
    expect(relay?.kind).toBe("namespace-relay");
    if (relay?.kind !== "namespace-relay") return;

    // The sandboxed side is told where the socket and the relay port are, and is
    // told nothing about the policy: there is no policy to subvert in there.
    expect(plan.env?.LC4_EGRESS_UPSTREAM_SOCKET).toBe(relay.upstreamPath);
    expect(plan.env?.LC4_EGRESS_PORT).toBe(String(relay.port));
    expect(plan.env?.LC4_EGRESS_POLICY_B64 === undefined).toBe(true);
    expect(relay.upstreamPath.startsWith(relay.socketDir)).toBe(true);

    // The advertised proxy URL points at the relay, not at the socket.
    expect(plan.proxy?.url.includes(`127.0.0.1:${relay.port}`)).toBe(true);

    // The socket exists and the proxy is really listening on it.
    const probe = spawnSync("sh", ["-c", `test -S '${relay.upstreamPath}' && echo yes`], {
      encoding: "utf8",
    });
    expect(probe.stdout.trim()).toBe("yes");

    await plan.proxy?.close();
  });

  th.test("linux namespace egress: bwrap argv re-binds the socket after the /tmp tmpfs", async () => {
    const plan = await planShellEgress({
      policy: POLICY,
      enforce: true,
      sandboxEnabled: true,
      platform: "linux",
      linuxNamespaceProxy: true,
    });
    const relay = plan.sandboxNetwork;
    if (relay?.kind !== "namespace-relay") throw new Error("expected a relay plan");

    const argv = buildKernelSandboxArgv(["/bin/sh", "-c", "true"], "/workspace", {
      platform: "linux",
      bwrapPath: "/usr/bin/bwrap",
      fileExists: () => true,
      network: relay,
      runtime: { execPath: "/usr/bin/node", entry: "/app/src/cli.ts" },
    });

    const setenv = (key: string) => {
      const i = argv.indexOf(key);
      return i > 0 && argv[i - 1] === "--setenv" ? argv[i + 1] : undefined;
    };
    expect(setenv("LC4_EGRESS_UPSTREAM_SOCKET")).toBe(relay.upstreamPath);
    expect(setenv("LC4_EGRESS_POLICY_B64") === undefined).toBe(true);

    // `--tmpfs /tmp` hides the socket directory, so the socket dir must be bound
    // back afterwards. Order is the whole assertion: before the tmpfs it would be
    // hidden again by it.
    const tmpfsIndex = argv.lastIndexOf("/tmp");
    const bindIndex = argv.findIndex(
      (arg, i) => arg === "--ro-bind" && argv[i + 1] === relay.socketDir,
    );
    expect(bindIndex > tmpfsIndex).toBe(true);
    expect(argv.includes("__egress-exec")).toBe(true);

    await plan.proxy?.close();
  });

  if (!canUnshare()) {
    th.skip(
      "linux namespace egress: a sandboxed process reaches an allowed host and only it (needs Linux with a working `unshare -Urn`)",
      () => undefined,
    );
    return;
  }

  th.test("linux namespace egress: a sandboxed process reaches an allowed host and only it", async () => {
    // The upstream the sandbox is allowed to reach. It lives on the host, which
    // is precisely the place the sandbox cannot route to on its own.
    const marker = "allowed-upstream-bytes";
    const upstream = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end(`${marker}\n`);
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as net.AddressInfo).port;

    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-egress-test-"));
    const socketPath = path.join(dir, "egress.sock");
    const token = "test-token";
    const proxy = await startProcessEgressProxy({ policy: POLICY, token, listenPath: socketPath });
    await chmod(socketPath, 0o777);

    // A runner that does what `harness __egress-exec` does in relay mode, without
    // needing the full CLI's dependencies installed.
    const runner = path.join(dir, "relay-runner.ts");
    await writeFile(
      runner,
      [
        'import { runNamespaceEgressRelayExec } from "../../src/agent/process-egress.ts";',
        "process.exitCode = await runNamespaceEgressRelayExec(process.argv.slice(2));",
        "",
      ]
        .join("\n")
        .replace("../../src", path.join(import.meta.dirname, "../../src")),
      "utf8",
    );

    const runInside = (command: string, env: Record<string, string>, port: number) => {
      const child = spawn("unshare", ["-Urn", "sh", "-c", `ip link set lo up && ${command}`], {
        env: {
          ...process.env,
          PATH: process.env.PATH,
          LC4_EGRESS_PORT: String(port),
          LC4_EGRESS_TOKEN: token,
          LC4_EGRESS_UPSTREAM_SOCKET: socketPath,
          ...env,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", (chunk) => (output += String(chunk)));
      child.stderr.on("data", (chunk) => (output += String(chunk)));
      return new Promise<{ code: number | null; output: string }>((resolve) => {
        child.on("close", (code) => resolve({ code, output }));
      });
    };

    const relayCommand = (args: string) =>
      `${process.execPath} --experimental-strip-types ${runner} curl -sS ${args}`;

    try {
      const allowedPort = await freePort();
      const allowed = await runInside(relayCommand(`http://127.0.0.1:${upstreamPort}/marker`), {}, allowedPort);
      expect(allowed.code).toBe(0);
      expect(allowed.output.includes(marker)).toBe(true);

      // Same relay, a host outside the allowlist: the decision is made outside the
      // sandbox and the refusal comes back through the socket.
      const deniedPort = await freePort();
      const denied = await runInside(
        relayCommand("-s -w '%{http_code}' http://blocked.example.test/"),
        {},
        deniedPort,
      );
      expect(denied.output.includes("403")).toBe(true);
      expect(denied.output.includes("EGRESS_DENIED")).toBe(true);
      expect(denied.output.includes(marker)).toBe(false);

      // Without the relay there is no route at all — the namespace is not
      // "open by default with a proxy sitting somewhere".
      const controlPort = await freePort();
      const control = await runInside(
        `curl -sS --max-time 3 http://127.0.0.1:${upstreamPort}/marker || echo "unreachable:$?"`,
        {},
        controlPort,
      );
      expect(control.output.includes("unreachable")).toBe(true);
      expect(control.output.includes(marker)).toBe(false);

      // The relay is not the authorizer: a client that fakes the token is refused
      // by the proxy on the far side of the socket. `--proxy` without credentials
      // makes curl send only the forged header, so this really is a wrong token.
      const forgedPort = await freePort();
      const forged = await runInside(
        relayCommand(
          `-s -w '%{http_code}' --proxy-header 'proxy-authorization: Basic bGM6d3Jvbmc=' --proxy http://127.0.0.1:${forgedPort} http://127.0.0.1:${upstreamPort}/marker`,
        ),
        {},
        forgedPort,
      );
      expect(forged.output.includes("407")).toBe(true);
      expect(forged.output.includes("EGRESS_PROXY_UNAUTHORIZED")).toBe(true);
      expect(forged.output.includes(marker)).toBe(false);
    } finally {
      await proxy.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });
}
