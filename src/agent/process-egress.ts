import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import type { EgressPolicy } from "./types.ts";
import { evaluateEgress } from "./egress-policy.ts";

export type ProcessEgressMode =
  | "disabled"
  | "kernel-proxy"
  | "namespace-proxy"
  | "advisory-proxy"
  | "blocked";

export interface ProcessEgressProxy {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly token: string;
  close: () => Promise<void>;
}

export interface StartProcessEgressOptions {
  policy: EgressPolicy;
  host?: string;
  port?: number;
  token?: string;
}

export interface ShellEgressPlan {
  mode: ProcessEgressMode;
  proxy?: ProcessEgressProxy;
  env?: NodeJS.ProcessEnv;
  sandboxNetwork?:
    | { kind: "block" }
    | { kind: "loopback-proxy"; port: number }
    | {
        kind: "namespace-proxy";
        port: number;
        token: string;
        policy: EgressPolicy;
        policyEncoded: string;
      };
  warning?: string;
}

const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
] as const;

const PACKAGE_MANAGER_BIN = "(?:\\/?[^/\\s]+/)*";
const PYTHON_PIP =
  "(?:python(?:3(?:\\.\\d+)?)?|py(?:-\\d+(?:\\.\\d+)?))\\s+-m\\s+pip(?:3)?";

/**
 * Start a loopback HTTP/CONNECT proxy that applies the same URL policy as the
 * built-in fetch tools. The proxy is only a policy enforcement point for
 * clients that honor proxy environment variables and whose direct traffic is
 * blocked by the OS sandbox.
 */
export async function startProcessEgressProxy(
  options: StartProcessEgressOptions,
): Promise<ProcessEgressProxy> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port;
  const token = options.token ?? randomBytes(24).toString("base64url");

  const authorize = (request: IncomingMessage): boolean => {
    const expected = `Basic ${Buffer.from(`lc:${token}`).toString("base64")}`;
    const actual = request.headers["proxy-authorization"];
    if (typeof actual !== "string") return false;
    const a = Buffer.from(actual);
    const b = Buffer.from(expected);
    return a.length === b.length && a.equals(b);
  };

  const deny = (response: ServerResponse, status: number, code: string, reason: string) => {
    if (response.headersSent) {
      response.destroy();
      return;
    }
    response.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "x-lightcode-egress-code": code,
    });
    response.end(JSON.stringify({ error: reason, code }));
  };

  const server = http.createServer((request, response) => {
    if (!authorize(request)) {
      deny(response, 407, "EGRESS_PROXY_UNAUTHORIZED", "Proxy authentication is required.");
      return;
    }

    let target: URL;
    try {
      if (!request.url || !/^https?:\/\//i.test(request.url)) {
        deny(response, 400, "EGRESS_INVALID_URL", "Proxy requires an absolute HTTP request URL.");
        return;
      }
      target = new URL(request.url);
    } catch {
      deny(response, 400, "EGRESS_INVALID_URL", "Proxy received an invalid URL.");
      return;
    }

    const decision = evaluateEgress(target.toString(), options.policy);
    if (!decision.allowed) {
      deny(response, 403, decision.code, decision.reason);
      return;
    }

    const upstream = http.request(
      {
        hostname: target.hostname,
        port: target.port || (target.protocol === "https:" ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method: request.method,
        headers: forwardRequestHeaders(request.headers),
      },
      (upstreamResponse) => {
        response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
        upstreamResponse.pipe(response);
      },
    );

    upstream.on("error", () => {
      if (!response.headersSent) {
        deny(response, 502, "EGRESS_UPSTREAM_ERROR", "The upstream request failed.");
      } else {
        response.destroy();
      }
    });
    request.pipe(upstream);
  });

  server.on("connect", (request, clientSocket, head) => {
    if (!authorize(request)) {
      clientSocket.write("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
      clientSocket.destroy();
      return;
    }

    const hostPort = request.url ?? "";
    const match = hostPort.match(/^(\[[^\]]+\]|[^:]+):(\d+)$/);
    if (!match) {
      clientSocket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      clientSocket.destroy();
      return;
    }

    const hostname = match[1]!.replace(/^\[|\]$/g, "");
    const port = Number(match[2]);
    const decision = evaluateEgress(`https://${hostname}:${port}`, options.policy);
    if (!decision.allowed) {
      clientSocket.write(
        `HTTP/1.1 403 Forbidden\r\nX-Lightcode-Egress-Code: ${decision.code}\r\n\r\n`,
      );
      clientSocket.destroy();
      return;
    }

    const upstreamSocket = net.connect(port, hostname, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) upstreamSocket.write(head);
      clientSocket.pipe(upstreamSocket);
      upstreamSocket.pipe(clientSocket);
    });

    const destroyBoth = () => {
      clientSocket.destroy();
      upstreamSocket.destroy();
    };
    clientSocket.on("error", destroyBoth);
    upstreamSocket.on("error", destroyBoth);
    clientSocket.on("close", () => upstreamSocket.destroy());
    upstreamSocket.on("close", () => clientSocket.destroy());
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port ?? 0, host, resolve);
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Egress proxy did not bind to a TCP address.");
  }

  return {
    host,
    port: address.port,
    token,
    url: `http://lc:${token}@${host}:${address.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

function forwardRequestHeaders(headers: IncomingMessage["headers"]): http.OutgoingHttpHeaders {
  const result: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (
      lower === "proxy-authorization" ||
      lower === "proxy-connection" ||
      lower === "connection" ||
      lower === "keep-alive" ||
      lower === "transfer-encoding" ||
      lower === "upgrade"
    ) {
      continue;
    }
    result[key] = value;
  }
  return result;
}

export type PackageManagerKind = "npm" | "pip" | "cargo" | undefined;

/** Best-effort detection of the package manager that will consume proxy config. */
export function detectPackageManager(command?: string): PackageManagerKind {
  if (!command) return undefined;

  const pythonPip = command.match(
    new RegExp(`(?:^|[;&|]\\s*)(?:sudo\\s+)?${PACKAGE_MANAGER_BIN}${PYTHON_PIP}\\b`),
  );
  if (pythonPip) return "pip";

  const match = command.match(
    new RegExp(
      `(?:^|[;&|]\\s*)(?:sudo\\s+)?(?:(?:npx|corepack)\\s+)?${PACKAGE_MANAGER_BIN}(npm|pnpm|yarn|pip3?|cargo)\\b`,
    ),
  );
  const bin = match?.[1]?.toLowerCase();
  if (bin === "npm" || bin === "pnpm" || bin === "yarn") return "npm";
  if (bin === "pip" || bin === "pip3") return "pip";
  if (bin === "cargo") return "cargo";
  return undefined;
}

function applyPackageManagerProxyVariables(
  env: NodeJS.ProcessEnv,
  proxyUrl: string,
  manager: PackageManagerKind,
): void {
  if (manager === "npm") {
    env.npm_config_proxy = proxyUrl;
    env.npm_config_https_proxy = proxyUrl;
    env.npm_config_noproxy = "";
  } else if (manager === "pip") {
    // PIP_PROXY is the documented Pip-specific proxy override. Bypass lists are
    // handled by the standard NO_PROXY/no_proxy variables below.
    env.PIP_PROXY = proxyUrl;
  } else if (manager === "cargo") {
    // Cargo maps http.proxy to CARGO_HTTP_PROXY. Cargo/libcurl also honor the
    // standard proxy variables and NO_PROXY; no separate CARGO_HTTP_NO_PROXY
    // configuration key is documented.
    env.CARGO_HTTP_PROXY = proxyUrl;
  }
}

/** Environment variables for proxy-aware command-line tools. */
export function buildEgressProxyEnvironment(
  proxyUrl: string,
  base: NodeJS.ProcessEnv = process.env,
  command?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of PROXY_ENV_KEYS) env[key] = proxyUrl;
  // An empty NO_PROXY forces every host through the policy proxy; explicit
  // local access is still governed by the egress policy and local-address flag.
  env.NO_PROXY = "";
  env.no_proxy = "";
  applyPackageManagerProxyVariables(env, proxyUrl, detectPackageManager(command));
  return env;
}

export function isRestrictiveEgressPolicy(policy: EgressPolicy | undefined): boolean {
  return Boolean(policy && policy.mode !== "unrestricted");
}

export function encodeEgressPolicy(policy: EgressPolicy): string {
  return Buffer.from(JSON.stringify(policy), "utf8").toString("base64url");
}

async function reserveLoopbackPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (!address || typeof address === "string") throw new Error("Could not reserve egress proxy port.");
  return address.port;
}

/**
 * Run a command inside a Linux network namespace with a proxy listening on
 * that namespace's loopback interface. The parent process is only a launcher;
 * the actual policy proxy is started in this process before exec.
 */
export async function runNamespaceEgressExec(
  targetArgv: string[],
  options: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
): Promise<number> {
  const env = options.env ?? process.env;
  const argv = targetArgv[0] === "--" ? targetArgv.slice(1) : targetArgv;
  const port = Number(env.LC4_EGRESS_PORT);
  const token = env.LC4_EGRESS_TOKEN;
  const encodedPolicy = env.LC4_EGRESS_POLICY_B64;
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || !token || !encodedPolicy) {
    throw new Error("Linux namespace egress launcher received incomplete proxy configuration.");
  }

  let policy: EgressPolicy;
  try {
    policy = JSON.parse(
      Buffer.from(encodedPolicy, "base64url").toString("utf8"),
    ) as EgressPolicy;
  } catch {
    throw new Error("Linux namespace egress policy could not be decoded.");
  }

  const proxy = await startProcessEgressProxy({ policy, host: "127.0.0.1", port, token });
  const childEnv = buildEgressProxyEnvironment(proxy.url, env, argv.join(" "));

  return await new Promise<number>((resolve, reject) => {
    if (argv.length === 0) {
      void proxy.close().finally(() => reject(new Error("No target command was supplied.")));
      return;
    }

    const child = spawn(argv[0]!, argv.slice(1), {
      cwd: options.cwd ?? process.cwd(),
      env: childEnv,
      stdio: "inherit",
    });

    const forwardSignal = (signal: NodeJS.Signals) => {
      if (!child.killed) child.kill(signal);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.removeListener(sig, forwardSignal);
      void proxy.close().finally(() => resolve(code ?? (signal ? 128 + Number(signal.slice(3)) : 1)));
    };

    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
      process.on(signal, forwardSignal);
    }
    child.once("error", (error) => {
      void proxy.close().finally(() => reject(error));
    });
    child.once("exit", onExit);
  });
}

/**
 * Decide how a shell call can be isolated. macOS Seatbelt can allow only the
 * loopback proxy while denying all other network. Linux bwrap currently uses
 * an isolated network namespace, so it can only deny all network unless a
 * namespace-local proxy and firewall are provisioned.
 */
export async function planShellEgress(input: {
  policy?: EgressPolicy;
  enforce?: boolean;
  sandboxEnabled?: boolean;
  platform?: NodeJS.Platform;
  linuxNamespaceProxy?: boolean;
  command?: string;
  startProxy?: typeof startProcessEgressProxy;
}): Promise<ShellEgressPlan> {
  if (!input.enforce || !isRestrictiveEgressPolicy(input.policy)) {
    return { mode: "disabled" };
  }

  const platform = input.platform ?? process.platform;
  const start = input.startProxy ?? startProcessEgressProxy;

  if (platform === "darwin" && input.sandboxEnabled) {
    const proxy = await start({ policy: input.policy! });
    return {
      mode: "kernel-proxy",
      proxy,
      env: buildEgressProxyEnvironment(proxy.url, process.env, input.command),
      sandboxNetwork: { kind: "loopback-proxy", port: proxy.port },
    };
  }

  if (platform === "linux" && input.sandboxEnabled) {
    const namespaceEnabled =
      input.linuxNamespaceProxy ?? process.env.HARNESS_LINUX_NAMESPACE_EGRESS === "1";
    if (namespaceEnabled) {
      const port = await reserveLoopbackPort();
      const token = randomBytes(24).toString("base64url");
      const policyEncoded = encodeEgressPolicy(input.policy!);
      const proxyUrl = `http://lc:${token}@127.0.0.1:${port}`;
      const env = buildEgressProxyEnvironment(proxyUrl, process.env, input.command);
      env.LC4_EGRESS_PORT = String(port);
      env.LC4_EGRESS_TOKEN = token;
      env.LC4_EGRESS_POLICY_B64 = policyEncoded;
      return {
        mode: "namespace-proxy",
        env,
        proxy: {
          host: "127.0.0.1",
          port,
          token,
          url: proxyUrl,
          close: async () => undefined,
        },
        sandboxNetwork: {
          kind: "namespace-proxy",
          port,
          token,
          policy: input.policy!,
          policyEncoded,
        },
        warning:
          "Linux egress uses an experimental in-namespace proxy. Verify loopback networking, the runtime entrypoint, and Bubblewrap behavior on the target kernel before relying on it for adversarial traffic.",
      };
    }

    return {
      mode: "blocked",
      sandboxNetwork: { kind: "block" },
      warning:
        "Linux command egress is blocked because an allowlist proxy cannot be reached from the isolated network namespace. Set HARNESS_LINUX_NAMESPACE_EGRESS=1 to use the experimental in-namespace proxy, or provision a namespace-local proxy/firewall/egress network.",
    };
  }

  const proxy = await start({ policy: input.policy! });
  return {
    mode: "advisory-proxy",
    proxy,
    env: buildEgressProxyEnvironment(proxy.url, process.env, input.command),
    warning:
      "Shell egress is advisory only: proxy-aware tools are routed through the policy proxy, but tools that ignore proxy variables or connect directly are not blocked. Enable the OS command sandbox for kernel enforcement.",
  };
}
