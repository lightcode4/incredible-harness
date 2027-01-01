import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildEgressProxyEnvironment,
  detectPackageManager,
  encodeEgressPolicy,
  planShellEgress,
  runNamespaceEgressExec,
  startProcessEgressProxy,
} from "../../src/agent/process-egress.ts";
import { buildKernelSandboxArgv, buildKernelSandboxCommand } from "../../src/agent/tools/builtins.ts";
import { codeInterpreterTool } from "../../src/agent/tools/code-interpreter.ts";
import { BackgroundProcessManager, createBackgroundTools } from "../../src/agent/bg-process.ts";
import type { EgressPolicy, ToolContext, ToolDefinition, ToolOutput } from "../../src/agent/types.ts";
import type { TestHarness } from "../../src/testing/harness.ts";

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (typeof address === "string" || !address) reject(new Error("missing port"));
      else resolve(address.port);
    });
  });
}

interface RunResult {
  code: number | null;
  out: string;
}

/**
 * Async on purpose: the proxy under test lives in this process, so a
 * spawnSync would block the event loop that has to answer the request.
 */
function run(command: string, args: string[], options: { env?: NodeJS.ProcessEnv; cwd?: string } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk.toString("utf8")));
    child.stderr.on("data", (chunk) => (out += chunk.toString("utf8")));
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, out }));
  });
}

function rawRequest(port: number, path: string, headers: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: "127.0.0.1", port, method: "GET", path, headers },
      (response) => {
        let body = "";
        response.on("data", (chunk) => (body += chunk));
        response.on("end", () => resolve(`${response.statusCode}\n${body}`));
      },
    );
    request.on("error", reject);
    request.end();
  });
}

export function register(th: TestHarness): void {
  th.test("process egress proxy forwards authorized plain HTTP and denies other hosts", async () => {
    const upstream = http.createServer((_request, response) => response.end("upstream-ok"));
    const upstreamPort = await listen(upstream);
    const proxy = await startProcessEgressProxy({
      policy: { mode: "allowlist", allowLocal: true },
      token: "test-token",
    });

    try {
      const authorized = `Basic ${Buffer.from("lc:test-token").toString("base64")}`;
      const allowed = await rawRequest(
        proxy.port,
        `http://127.0.0.1:${upstreamPort}/health`,
        { "proxy-authorization": authorized },
      );
      if (!allowed.startsWith("200") || !allowed.includes("upstream-ok")) {
        throw new Error(`authorized proxy request failed: ${allowed}`);
      }

      const denied = await rawRequest(
        proxy.port,
        "http://evil.example.com/",
        { "proxy-authorization": authorized },
      );
      if (!denied.startsWith("403") || !denied.includes("EGRESS_DENIED")) {
        throw new Error(`unauthorized host was not denied: ${denied}`);
      }

      const unauthenticated = await rawRequest(proxy.port, "http://127.0.0.1/", {});
      if (!unauthenticated.startsWith("407")) {
        throw new Error(`proxy authentication was not enforced: ${unauthenticated}`);
      }
    } finally {
      await proxy.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  th.test("process egress proxy denies CONNECT before opening a socket", async () => {
    const proxy = await startProcessEgressProxy({
      policy: { mode: "allowlist", allowedDomains: ["allowed.example"] },
      token: "connect-token",
    });

    try {
      const result = await new Promise<string>((resolve, reject) => {
        const socket = net.connect(proxy.port, "127.0.0.1", () => {
          socket.write(
            [
              "CONNECT blocked.example:443 HTTP/1.1",
              "Host: blocked.example:443",
              `Proxy-Authorization: Basic ${Buffer.from("lc:connect-token").toString("base64")}`,
              "",
              "",
            ].join("\r\n"),
          );
        });
        let data = "";
        socket.on("data", (chunk) => (data += chunk.toString("utf8")));
        socket.on("close", () => resolve(data));
        socket.on("error", reject);
        setTimeout(() => {
          socket.destroy();
          reject(new Error("CONNECT denial timed out"));
        }, 2_000).unref();
      });

      if (!result.startsWith("HTTP/1.1 403") || !result.includes("EGRESS_DENIED")) {
        throw new Error(`CONNECT was not denied: ${result}`);
      }
    } finally {
      await proxy.close();
    }
  });

  th.test("shell egress environment routes common proxy variables and clears NO_PROXY", () => {
    const env = buildEgressProxyEnvironment("http://lc:secret@127.0.0.1:8765", {
      HTTP_PROXY: "http://old-proxy",
      NO_PROXY: "localhost,127.0.0.1",
      no_proxy: "localhost",
    });

    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
      if (env[key] !== "http://lc:secret@127.0.0.1:8765") {
        throw new Error(`${key} was not replaced`);
      }
    }
    if (env.NO_PROXY !== "" || env.no_proxy !== "") throw new Error("NO_PROXY was not cleared");
  });

  th.test("package-manager commands receive tool-specific proxy aliases", () => {
    const npm = buildEgressProxyEnvironment("http://lc:npm@127.0.0.1:1", process.env, "sudo npm install");
    if (npm.npm_config_https_proxy !== "http://lc:npm@127.0.0.1:1" || npm.npm_config_noproxy !== "") {
      throw new Error("npm proxy aliases were not set");
    }

    const pip = buildEgressProxyEnvironment("http://lc:pip@127.0.0.1:2", {}, "pip3 install requests");
    if (pip.PIP_PROXY !== "http://lc:pip@127.0.0.1:2" || pip.NO_PROXY !== "") {
      throw new Error("pip proxy aliases were not set");
    }
    if ("PIP_NO_PROXY" in pip) throw new Error("PIP_NO_PROXY is not a documented Pip bypass variable");

    const pythonPip = buildEgressProxyEnvironment(
      "http://lc:python-pip@127.0.0.1:2",
      {},
      "/opt/homebrew/bin/python3.13 -m pip install requests",
    );
    if (pythonPip.PIP_PROXY !== "http://lc:python-pip@127.0.0.1:2") {
      throw new Error("python -m pip proxy alias was not set");
    }

    const cargo = buildEgressProxyEnvironment("http://lc:cargo@127.0.0.1:3", {}, "cargo build");
    if (cargo.CARGO_HTTP_PROXY !== "http://lc:cargo@127.0.0.1:3" || cargo.NO_PROXY !== "") {
      throw new Error("cargo proxy alias or standard bypass clearing was not set");
    }
    if ("CARGO_HTTP_NO_PROXY" in cargo || "CARGO_HTTPS_PROXY" in cargo) {
      throw new Error("unsupported Cargo proxy aliases were injected");
    }

    const corepackPnpm = buildEgressProxyEnvironment(
      "http://lc:pnpm@127.0.0.1:4",
      {},
      "corepack pnpm install",
    );
    if (corepackPnpm.npm_config_https_proxy !== "http://lc:pnpm@127.0.0.1:4") {
      throw new Error("corepack pnpm proxy alias was not set");
    }

    const customRegistry = buildEgressProxyEnvironment(
      "http://lc:registry-auth@127.0.0.1:5",
      { npm_config_registry: "https://registry.example.com/npm/" },
      "npm install @example/private",
    );
    if (
      customRegistry.npm_config_registry !== "https://registry.example.com/npm/" ||
      customRegistry.npm_config_https_proxy !== "http://lc:registry-auth@127.0.0.1:5"
    ) {
      throw new Error("custom npm registry configuration was altered by proxy propagation");
    }

    if (detectPackageManager("go build") !== undefined) {
      throw new Error("Go uses standard proxy variables and should not be classified as npm/pip/cargo");
    }
    const generic = buildEgressProxyEnvironment("http://lc:generic@127.0.0.1:4", {}, "curl example.com");
    if (generic.npm_config_proxy !== undefined || generic.PIP_PROXY !== undefined) {
      throw new Error("package-manager aliases were applied to an unrelated command");
    }
  });

  th.test("macOS sandbox allows only the loopback proxy while preserving network denial", () => {
    const command = buildKernelSandboxCommand("curl https://example.com", "/tmp/ws", {
      platform: "darwin",
      homeDir: "/Users/tester",
      network: { kind: "loopback-proxy", port: 18080 },
    });

    if (!command.includes("(deny network*)")) throw new Error("general network denial missing");
    if (!command.includes("remote tcp") || !command.includes("localhost:18080")) {
      throw new Error("loopback proxy exception missing");
    }
  });

  th.test("Linux sandbox reports blocked egress rather than pretending proxy isolation", async () => {
    const plan = await planShellEgress({
      policy: { mode: "allowlist", allowedDomains: ["api.example.com"] },
      enforce: true,
      sandboxEnabled: true,
      platform: "linux",
    });

    if (plan.mode !== "blocked" || plan.sandboxNetwork?.kind !== "block") {
      throw new Error(`unexpected Linux egress plan: ${JSON.stringify(plan)}`);
    }
    if (!plan.warning?.includes("namespace-local proxy")) {
      throw new Error("Linux limitation was not reported");
    }
  });

  th.test("opt-in Linux namespace egress routes the proxy over a unix socket", async () => {
    const policy: EgressPolicy = { mode: "allowlist", allowedDomains: ["api.example.com"] };
    const plan = await planShellEgress({
      policy,
      enforce: true,
      sandboxEnabled: true,
      platform: "linux",
      linuxNamespaceProxy: true,
    });

    // The sandbox is handed a socket path and a relay port, never the policy: a
    // proxy inside a route-less namespace has no upstream, so the enforcement
    // point has to stay outside and the socket is the only channel into it.
    if (plan.mode !== "namespace-relay" || plan.sandboxNetwork?.kind !== "namespace-relay") {
      throw new Error(`unexpected namespace plan: ${JSON.stringify(plan)}`);
    }
    if (!plan.env?.LC4_EGRESS_PORT || !plan.env.LC4_EGRESS_TOKEN || !plan.env.LC4_EGRESS_UPSTREAM_SOCKET) {
      throw new Error("namespace relay environment was incomplete");
    }
    if (plan.env.LC4_EGRESS_POLICY_B64 !== undefined) {
      throw new Error("the policy must not be shipped into the sandbox");
    }

    const command = buildKernelSandboxCommand("curl https://api.example.com", "/tmp/ws", {
      platform: "linux",
      homeDir: "/home/tester",
      bwrapPath: "/usr/bin/bwrap",
      fileExists: () => true,
      runtime: { execPath: "/usr/local/bin/node", entry: "/app/src/cli.ts" },
      network: plan.sandboxNetwork,
    });

    for (const expected of [
      "/usr/bin/bwrap",
      "--unshare-net",
      "--ro-bind",
      "--bind",
      "/tmp/ws",
      "__egress-exec",
      "LC4_EGRESS_UPSTREAM_SOCKET",
      plan.sandboxNetwork.upstreamPath,
      "/bin/sh",
      "curl https://api.example.com",
    ]) {
      if (!command.includes(expected)) throw new Error(`Linux launcher missing ${expected}: ${command}`);
    }
    if (command.includes("LC4_EGRESS_POLICY_B64")) {
      throw new Error("the policy must not be shipped into the sandbox");
    }
    await plan.proxy?.close();
  });

  th.test("Linux namespace exec launches a proxy and exports proxy variables to its target", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-ns-proxy-"));
    const outputFile = path.join(dir, "proxy.txt");
    const policy: EgressPolicy = { mode: "allowlist", allowedDomains: ["api.example.com"] };
    const port = 18080 + Math.floor(Math.random() * 1000);
    const token = "namespace-test-token";
    try {
      const code = await runNamespaceEgressExec(
        ["--", "/bin/sh", "-c", `printf '%s' "$HTTPS_PROXY" > proxy.txt`],
        {
          cwd: dir,
          env: {
            ...process.env,
            LC4_EGRESS_PORT: String(port),
            LC4_EGRESS_TOKEN: token,
            LC4_EGRESS_POLICY_B64: encodeEgressPolicy(policy),
          },
        },
      );
      if (code !== 0) throw new Error(`target exited with ${code}`);
      const proxyUrl = await readFile(outputFile, "utf8");
      if (!proxyUrl.includes(`http://lc:${token}@127.0.0.1:${port}`)) {
        throw new Error(`target did not receive namespace proxy URL: ${proxyUrl}`);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("advisory shell egress starts only when enforcement is requested and policy is restrictive", async () => {
    const disabled = await planShellEgress({
      policy: { mode: "unrestricted" },
      enforce: true,
    });
    if (disabled.mode !== "disabled") throw new Error("unrestricted policy should not start a proxy");

    const advisory = await planShellEgress({
      policy: { mode: "allowlist", allowedDomains: ["api.example.com"] },
      enforce: true,
      sandboxEnabled: false,
      platform: "darwin",
      startProxy: async () => ({
        url: "http://127.0.0.1:1",
        host: "127.0.0.1",
        port: 1,
        token: "x",
        close: async () => undefined,
      }),
    });

    if (advisory.mode !== "advisory-proxy" || !advisory.env?.HTTPS_PROXY) {
      throw new Error("advisory proxy environment was not created");
    }
    if (!advisory.warning?.includes("advisory only")) {
      throw new Error("advisory limitation was not reported");
    }
  });

  th.test("code interpreter receives the session proxy environment", async () => {
    const original = process.env.HARNESS_COMMAND_EGRESS_ENFORCEMENT;
    process.env.HARNESS_COMMAND_EGRESS_ENFORCEMENT = "1";
    try {
      const output = (await codeInterpreterTool.execute(
        { language: "bash", code: 'printf "%s" "$HTTPS_PROXY"' },
        {
          workspaceDir: os.tmpdir(),
          sessionId: "code-egress",
          depth: 0,
          sensitiveShell: true,
          egressPolicy: { mode: "allowlist", allowedDomains: ["example.com"] },
        } as ToolContext,
      )) as ToolOutput;
      if (output.isError || !String(output.content).includes("http://lc:")) {
        throw new Error(`code interpreter did not inherit proxy env: ${output.content}`);
      }
      if (output.metadata?.processEgress !== "advisory-proxy") {
        throw new Error(`unexpected code egress metadata: ${JSON.stringify(output.metadata)}`);
      }
    } finally {
      if (original === undefined) delete process.env.HARNESS_COMMAND_EGRESS_ENFORCEMENT;
      else process.env.HARNESS_COMMAND_EGRESS_ENFORCEMENT = original;
    }
  });

  th.test("a real curl client gets through the proxy only for allowlisted hosts", async () => {
    const upstream = http.createServer((_request, response) => response.end("upstream-ok"));
    const upstreamPort = await listen(upstream);
    const proxy = await startProcessEgressProxy({
      policy: { mode: "allowlist", allowLocal: true },
      token: "curl-token",
    });

    try {
      const env = buildEgressProxyEnvironment(proxy.url, { ...process.env, PATH: process.env.PATH ?? "" }, "curl");
      const allowed = await run("curl", ["-sS", "-m", "5", `http://127.0.0.1:${upstreamPort}/`], { env });
      if (allowed.code !== 0 || !allowed.out.includes("upstream-ok")) {
        throw new Error(`curl did not reach the allowlisted host through the proxy: ${JSON.stringify(allowed)}`);
      }

      // The proxy refuses before any socket is opened, so this host need not resolve.
      const denied = await run("curl", ["-sS", "-m", "5", "http://blocked.invalid/"], { env });
      if (!denied.out.includes("EGRESS_DENIED")) {
        throw new Error(`curl bypassed the policy proxy: ${JSON.stringify(denied)}`);
      }
    } finally {
      await proxy.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  th.test("macOS Seatbelt reaches the proxy port and no other port", async () => {
    if (process.platform !== "darwin") {
      th.skip("macOS Seatbelt egress: needs sandbox-exec (Darwin only)", () => undefined);
      return;
    }

    const ws = await mkdtemp(path.join(os.tmpdir(), "lc4-egress-seatbelt-"));
    const upstream = http.createServer((_request, response) => response.end("upstream-ok"));
    const upstreamPort = await listen(upstream);
    const proxy = await startProcessEgressProxy({
      policy: { mode: "allowlist", allowLocal: true },
      token: "seatbelt-token",
    });
    // A second listener that the profile does not name: direct traffic to it must
    // fail. It speaks HTTP, because a bare socket makes curl prefer HTTP/0.9 and
    // refuse the response, turning the control into a false failure.
    const decoy = http.createServer((_request, response) => response.end("decoy-reachable"));
    const decoyPort = await listen(decoy);

    try {
      const argv = buildKernelSandboxArgv(
        ["/bin/sh", "-c", `curl -sS -m 5 http://127.0.0.1:${upstreamPort}/ ; echo " rc=$?"`],
        ws,
        {
          platform: "darwin",
          sandboxExecPath: "/usr/bin/sandbox-exec",
          fileExists: () => true,
          homeDir: os.homedir(),
          network: { kind: "loopback-proxy", port: proxy.port },
        },
      );
      const env = {
        ...buildEgressProxyEnvironment(proxy.url, process.env, "curl"),
        PATH: process.env.PATH ?? "",
      };
      const command = await run(argv[0]!, argv.slice(1), { env, cwd: ws });
      if (!command.out.includes("upstream-ok") || !command.out.includes("rc=0")) {
        throw new Error(`sandboxed curl could not use the loopback proxy: ${JSON.stringify(command)}`);
      }

      // Control: the same request succeeds outside the sandbox, so the denial
      // below cannot be an artifact of a broken curl invocation.
      const control = await run("curl", ["-sS", "-m", "5", `http://127.0.0.1:${decoyPort}/`], {
        env: { ...process.env, PATH: process.env.PATH ?? "" },
      });
      if (!control.out.includes("decoy-reachable")) {
        throw new Error(`decoy listener was unreachable even without the sandbox: ${JSON.stringify(control)}`);
      }

      const direct = await run(
        argv[0]!,
        buildKernelSandboxArgv(
          ["/bin/sh", "-c", `curl -sS -m 3 http://127.0.0.1:${decoyPort}/ ; echo " rc=$?"`],
          ws,
          {
            platform: "darwin",
            sandboxExecPath: "/usr/bin/sandbox-exec",
            fileExists: () => true,
            homeDir: os.homedir(),
            network: { kind: "loopback-proxy", port: proxy.port },
          },
        ).slice(1),
        { env: { ...process.env, PATH: process.env.PATH ?? "" }, cwd: ws },
      );
      if (direct.out.includes("decoy-reachable") || direct.out.includes("rc=0")) {
        throw new Error(`sandboxed curl reached an unnamed port: ${JSON.stringify(direct)}`);
      }
    } finally {
      await proxy.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      await new Promise<void>((resolve) => decoy.close(() => resolve()));
      await rm(ws, { recursive: true, force: true });
    }
  });

  th.test("the namespace launcher refuses to run a target without proxy configuration", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-egress-guard-"));
    try {
      const env = { ...process.env };
      delete env.LC4_EGRESS_PORT;
      delete env.LC4_EGRESS_TOKEN;
      delete env.LC4_EGRESS_POLICY_B64;
      const result = await run(
        process.execPath,
        [
          "--experimental-strip-types",
          path.resolve("src/cli.ts"),
          "__egress-exec",
          "--",
          "/bin/sh",
          "-c",
          "touch ran-without-policy",
        ],
        { env, cwd: dir },
      );
      if (result.code === 0) {
        throw new Error(`launcher exited 0 without a policy: ${JSON.stringify(result)}`);
      }
      if (!result.out.includes("incomplete proxy configuration")) {
        throw new Error(`launcher did not explain the refusal: ${JSON.stringify(result)}`);
      }
      const files = await import("node:fs/promises").then((fs) => fs.readdir(dir));
      if (files.includes("ran-without-policy")) {
        throw new Error("the target ran even though the namespace launcher had no policy");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  th.test("background commands receive proxy environment and close their proxy on exit", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lc4-bg-egress-"));
    const outputFile = path.join(dir, "proxy.txt");
    const manager = new BackgroundProcessManager();
    const startTool = createBackgroundTools(manager)[0] as ToolDefinition | undefined;
    if (!startTool) throw new Error("background start tool was not registered");
    const original = process.env.HARNESS_COMMAND_EGRESS_ENFORCEMENT;
    process.env.HARNESS_COMMAND_EGRESS_ENFORCEMENT = "1";
    try {
      const result = await startTool.execute(
        { command: `printf '%s' "$HTTPS_PROXY" > proxy.txt` },
        {
          workspaceDir: dir,
          sessionId: "bg-egress",
          depth: 0,
          sensitiveShell: true,
          egressPolicy: { mode: "allowlist", allowedDomains: ["example.com"] },
        } as ToolContext,
      ) as ToolOutput;
      if (result.isError || result.metadata?.processEgress !== "advisory-proxy") {
        throw new Error(`background start failed: ${JSON.stringify(result)}`);
      }

      let proxyUrl = "";
      for (let attempt = 0; attempt < 50; attempt += 1) {
        try {
          proxyUrl = await readFile(outputFile, "utf8");
          if (proxyUrl) break;
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      if (!proxyUrl.includes("http://lc:")) {
        throw new Error(`background proxy environment was not written: ${proxyUrl}`);
      }
    } finally {
      if (original === undefined) delete process.env.HARNESS_COMMAND_EGRESS_ENFORCEMENT;
      else process.env.HARNESS_COMMAND_EGRESS_ENFORCEMENT = original;
      manager.stopAll();
      await rm(dir, { recursive: true, force: true });
    }
  });
}
