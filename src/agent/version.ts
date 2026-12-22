// Version identity and semver ordering.
//
// APP_VERSION is duplicated from package.json on purpose: importing JSON with
// attributes works under Node 22 and Bun, but it adds a tsconfig surface and a
// bundler surface for one string. Instead tests/unit/version.ts asserts the two
// agree, so a bump that forgets one fails the gate rather than shipping a
// self-referential "you're up to date" forever.
export const APP_VERSION = "2026.12.21";

export const APP_RELEASE_CODENAME = "Prism";
export const APP_RELEASE_WAVELENGTH = "532nm";
export const APP_RELEASE_ACCENT = "#34d399";
export const APP_RELEASE_DISPLAY = `v${APP_VERSION} — ${APP_RELEASE_CODENAME} · ${APP_RELEASE_WAVELENGTH}`;

export const APP_NAME = "LightCode⁴";

/** Where releases come from. Overridable so tests and forks do not hit the real repo. */
export const GITHUB_REPO = process.env.LIGHTCODE_REPO || "lightcode4/incredible-harness";

export interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  pre: Array<string | number>;
}

/** `1.2.3`, `1.2.3-alpha.4`, `v1.2.3`. Returns null for anything else. */
export function parseVersion(raw: string): ParsedVersion | null {
  const text = String(raw || "").trim().replace(/^v/i, "");
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(text);
  if (!match) return null;
  const pre = (match[4] || "")
    .split(".")
    .filter(Boolean)
    .map((part) => (/^\d+$/.test(part) ? Number(part) : part));
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre,
  };
}

/**
 * Semver precedence: -1 when a < b, 0 when equal, 1 when a > b.
 * A prerelease sorts *below* the release it precedes (1.0.0-alpha < 1.0.0), and
 * numeric identifiers sort below alphanumeric ones, per semver §11.
 */
export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) {
    // Unparseable versions never claim to be newer; that fails closed.
    return left ? 1 : right ? -1 : 0;
  }
  for (const key of ["major", "minor", "patch"] as const) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  }
  if (!left.pre.length && !right.pre.length) return 0;
  if (!left.pre.length) return 1; // release > prerelease
  if (!right.pre.length) return -1;
  const len = Math.max(left.pre.length, right.pre.length);
  for (let i = 0; i < len; i += 1) {
    const l = left.pre[i];
    const r = right.pre[i];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    const lNum = typeof l === "number";
    const rNum = typeof r === "number";
    if (lNum && rNum && l !== r) return l < r ? -1 : 1;
    if (lNum !== rNum) return lNum ? -1 : 1; // numeric < alphanumeric
    if (String(l) !== String(r)) return String(l) < String(r) ? -1 : 1;
  }
  return 0;
}

export function isNewer(candidate: string, current: string = APP_VERSION): boolean {
  return compareVersions(candidate, current) > 0;
}

export type AssetPlatform = "darwin" | "win32" | "linux" | "unknown";

export interface ReleaseAsset {
  name: string;
  url: string;
  size: number;
  digest?: string;
  platform: AssetPlatform;
  arch: "arm64" | "x64" | "universal" | "unknown";
  kind: "app" | "installer" | "binary" | "archive" | "unknown";
}

function platformOf(name: string): AssetPlatform {
  const n = name.toLowerCase();
  if (/\.(dmg|pkg)$/.test(n) || /(^|[-_.])mac(os)?([-_.]|$)/.test(n)) return "darwin";
  if (/\.(exe|msi)$/.test(n) || /(^|[-_.])win(dows)?([-_.]|$)/.test(n)) return "win32";
  if (/\.(deb|rpm|appimage|pacman)$/.test(n)) return "linux";
  // A tarball names its platform only through the arch token: `…-x64.tar.gz` is
  // the Linux portable build, while `…-win-x64.zip` already matched above.
  if (/\.(tar\.gz|tgz)$/.test(n) && /(x64|x86_64|amd64|linux)/.test(n)) return "linux";
  if (/linux/.test(n)) return "linux";
  return "unknown";
}

function archOf(name: string): ReleaseAsset["arch"] {
  const n = name.toLowerCase();
  if (/arm64|aarch64/.test(n)) return "arm64";
  if (/x64|x86_64|amd64/.test(n)) return "x64";
  if (/universal/.test(n)) return "universal";
  return "unknown";
}

function kindOf(name: string): ReleaseAsset["kind"] {
  const n = name.toLowerCase();
  if (/\.dmg$/.test(n)) return "app";
  if (/\.(pkg|exe|msi|deb|rpm|pacman)$/.test(n)) return "installer";
  if (/\.(zip|tar\.gz|tgz)$/.test(n)) return "archive";
  if (/(^|[/\\])(harness|lightcode4|lightcode)(\.exe)?$/.test(n) || /-(macos|linux|windows)-/.test(n)) return "binary";
  return "unknown";
}

export function classifyAsset(name: string, url = "", size = 0, digest?: string): ReleaseAsset {
  return { name, url, size, digest, platform: platformOf(name), arch: archOf(name), kind: kindOf(name) };
}

/**
 * Best asset for this machine. Preference order per platform, because a user
 * who clicks "update" should get the thing they can actually run:
 *   darwin  .dmg > .pkg
 *   win32   setup .exe > .msi > .zip
 *   linux   .AppImage > .deb > .rpm > .pacman > .tar.gz > .zip
 * Arch matters when both arm64 and x64 builds exist; "universal" always fits.
 */
export function pickAsset(
  assets: ReleaseAsset[],
  platform: AssetPlatform = process.platform as AssetPlatform,
  arch: NodeJS.Architecture | string = process.arch,
): ReleaseAsset | null {
  const wantArch = arch === "arm64" ? "arm64" : "x64";
  const preference =
    platform === "darwin"
      ? [/\.dmg$/i, /\.pkg$/i]
      : platform === "win32"
        ? [/setup.*\.exe$/i, /\.msi$/i, /\.exe$/i, /\.zip$/i]
        : platform === "linux"
          ? [/\.appimage$/i, /\.deb$/i, /\.rpm$/i, /\.pacman$/i, /\.tar\.gz$/i, /\.zip$/i]
          : [];
  const candidates = assets.filter((a) => a.platform === platform);
  for (const pattern of preference) {
    const matching = candidates.filter((a) => pattern.test(a.name));
    if (!matching.length) continue;
    const exact = matching.find((a) => a.arch === wantArch);
    const universal = matching.find((a) => a.arch === "universal" || a.arch === "unknown");
    if (exact) return exact;
    if (universal) return universal;
    if (platform === "darwin") {
      // A single arch-less .dmg still beats "no update path at all"; note it.
      return matching[0] ?? null;
    }
  }
  return null;
}
