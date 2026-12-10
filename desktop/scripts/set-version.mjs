// Rewrites the "version" field of the root and desktop package.json files from a
// release tag, so installer names and app metadata always match the tag that
// triggered the build. Called by the Electron build workflows on v* tags.
//
// Reads the tag from the VERSION env var (e.g. GitHub's github.ref_name, like
// "v1.0.0-alpha.7"); a single leading "v" is stripped. If VERSION is empty the
// script is a no-op, so branch builds keep whatever is committed.

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(DESKTOP, "..");

const raw = (process.env.VERSION || "").trim();
if (!raw) {
  console.log("[set-version] VERSION not set; leaving package.json versions unchanged");
  process.exit(0);
}
const version = raw.replace(/^v/, "");

/* The runtime's own version (src/agent/version.ts) is what the update checker
   compares against GitHub, so it has to move with the tag too — otherwise a
   tagged build would consider itself up to date forever. */
{
  const file = path.join(ROOT, "src/agent/version.ts");
  const text = readFileSync(file, "utf8");
  const pattern = /(export const APP_VERSION = ")[^"]*(")/;
  const next = text.replace(pattern, `$1${version}$2`);
  if (!pattern.test(text)) {
    console.warn(`[set-version] warning: APP_VERSION not found in ${path.relative(ROOT, file)}`);
  } else {
    writeFileSync(file, next);
    console.log(`[set-version] ${path.relative(ROOT, file)}: APP_VERSION -> ${version}`);
  }
}

for (const file of [path.join(ROOT, "package.json"), path.join(DESKTOP, "package.json")]) {
  const text = readFileSync(file, "utf8");
  const pkg = JSON.parse(text);
  const prev = pkg.version;
  pkg.version = version;
  writeFileSync(file, JSON.stringify(pkg, null, 2) + "\n");
  console.log(`[set-version] ${path.relative(ROOT, file)}: ${prev} -> ${version}`);
}
