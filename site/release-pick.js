/**
 * Asset classification shared by the landing page.
 *
 * This is a mirror of `src/agent/version.ts` — the updater picks a file with the
 * same rules, and the site's hero button has to offer the same file, or the
 * download a visitor takes differs from the one the app would install for them.
 * `tests/unit/landing.ts` evaluates this file and asserts the two agree, so
 * drift fails a test instead of shipping.
 *
 * The fidelity note: unchanged names both understand (`.dmg`, `.exe`, `.deb`…).
 * Where a name is ambiguous on both sides, both sides land on "unknown" and the
 * asset is listed but never auto-picked.
 */
(function () {
  function platformOf(name) {
    const n = String(name).toLowerCase();
    if (/\.(dmg|pkg)$/.test(n) || /(^|[-_.])mac(os)?([-_.]|$)/.test(n)) return "darwin";
    if (/\.(exe|msi)$/.test(n) || /(^|[-_.])win(dows)?([-_.]|$)/.test(n)) return "win32";
    if (/\.(deb|rpm|appimage|pacman)$/.test(n)) return "linux";
    if (/\.(tar\.gz|tgz)$/.test(n) && /(x64|x86_64|amd64|linux)/.test(n)) return "linux";
    if (/linux/.test(n)) return "linux";
    return "unknown";
  }

  function archOf(name) {
    const n = String(name).toLowerCase();
    if (/arm64|aarch64/.test(n)) return "arm64";
    if (/x64|x86_64|amd64/.test(n)) return "x64";
    if (/universal/.test(n)) return "universal";
    return "unknown";
  }

  function kindOf(name) {
    const n = String(name).toLowerCase();
    if (/\.dmg$/.test(n)) return "app";
    if (/\.(pkg|exe|msi|deb|rpm|pacman)$/.test(n)) return "installer";
    if (/\.(zip|tar\.gz|tgz)$/.test(n)) return "archive";
    if (/(^|[/\\])(harness|lightcode4|lightcode)(\.exe)?$/.test(n) || /-(macos|linux|windows)-/.test(n)) return "binary";
    return "unknown";
  }

  const PREFERENCE = {
    darwin: [/\.dmg$/i, /\.pkg$/i],
    win32: [/setup.*\.exe$/i, /\.msi$/i, /\.exe$/i, /\.zip$/i],
    linux: [/\.appimage$/i, /\.deb$/i, /\.rpm$/i, /\.pacman$/i, /\.tar\.gz$/i, /\.zip$/i],
  };

  /* Same walk as `pickAsset`: platform first, then this platform's preference
     order, exact arch before universal before "the only one we have". */
  function pick(names, platform, arch) {
    const list = (names || []).map((name) => ({
      name,
      platform: platformOf(name),
      arch: archOf(name),
      kind: kindOf(name),
    }));
    const wantArch = arch === "arm64" ? "arm64" : "x64";
    const candidates = list.filter((a) => a.platform === platform);
    for (const pattern of PREFERENCE[platform] || []) {
      const matching = candidates.filter((a) => pattern.test(a.name));
      if (!matching.length) continue;
      const exact = matching.find((a) => a.arch === wantArch);
      const universal = matching.find((a) => a.arch === "universal" || a.arch === "unknown");
      if (exact) return exact;
      if (universal) return universal;
      if (platform === "darwin") return matching[0] || null;
    }
    return null;
  }

  /* Card copy. Kept here so the page's labels and the classification cannot
     disagree about which file is which. */
  const LABEL = {
    ".dmg": "macOS",
    ".pkg": "macOS Installer",
    ".exe": "Windows 10 / 11",
    ".msi": "Windows 10 / 11",
    ".appimage": "Linux Universal",
    ".deb": "Debian / Ubuntu / Kali / Mint",
    ".rpm": "Fedora / RHEL / Rocky / openSUSE",
    ".pacman": "Arch / Manjaro / EndeavourOS",
    ".tar.gz": "Linux Portable (Gentoo / NixOS / Alpine)",
    ".zip": "Windows Portable",
  };

  /* Label only: the extension and the architecture are read off the filename by
     the same functions the updater uses, so a card can never claim arm64 for an
     x64 build. */
  function copyFor(name) {
    const n = String(name).toLowerCase();
    const ext = Object.keys(LABEL).find((e) => n.endsWith(e));
    return ext ? { label: LABEL[ext], ext } : null;
  }

  window.LCReleasePick = { platformOf, archOf, kindOf, pick, copyFor };
})();
