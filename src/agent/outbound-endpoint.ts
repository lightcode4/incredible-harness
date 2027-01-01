import net from "node:net";

/** True for this machine and private-network addresses, where plain HTTP is acceptable. */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1") return true;
  if (net.isIPv4(host)) {
    const [a = 0, b = 0] = host.split(".").map(Number);
    return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
  }
  if (net.isIPv6(host)) return /^f[cd]/.test(host);
  return host.endsWith(".local");
}

/**
 * Validate a user-supplied service address. Keys and usage data go to these, so
 * anything outside the local network must be HTTPS.
 */
export function parseEndpoint(value: string, label: string): URL {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error(`${label} must be a full address such as https://example.com`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`${label} must start with https:// or http://`);
  }
  if (url.username || url.password) throw new Error(`${label} must not contain a user name or password.`);
  if (url.protocol === "http:" && !isPrivateHost(url.hostname)) {
    throw new Error(`${label} must use https:// outside your own network.`);
  }
  return url;
}

/** Join a path onto a base address, keeping any path the base already has. */
export function endpointPath(base: string, suffix: string): string {
  return `${base.trim().replace(/\/+$/, "")}${suffix}`;
}
