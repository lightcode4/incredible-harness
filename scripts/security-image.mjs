#!/usr/bin/env node
/**
 * One-command provisioning for the fixed LightCode⁴ Kali security image.
 *
 * Usage:
 *   npm run security:image
 *   npm run security:image -- --base-image kalilinux/kali-rolling@sha256:<digest>
 *   npm run security:image -- --allow-mutable-base --no-cache
 *
 * This builds only the container image. It does not run offensive tools or
 * change host networking. The generated Dockerfile lives under .harness and is
 * derived from the same package manifest used by SecurityToolRuntime.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildKaliDockerfile,
  kaliPackagesFromManifest,
} from "../src/agent/security-runtime.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const outputDir = path.join(repoRoot, ".harness", "security-image");
const outputFile = path.join(outputDir, "Dockerfile");
const defaultImage = "lightcode4/security-kali:1.0.0";

function parseArgs(argv) {
  const options = {
    baseImage: process.env.SECURITY_KALI_BASE_IMAGE || "",
    image: process.env.SECURITY_KALI_IMAGE || defaultImage,
    allowMutableBase: process.env.SECURITY_ALLOW_MUTABLE_BASE === "1",
    noCache: false,
    platform: process.env.SECURITY_DOCKER_PLATFORM || "",
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--allow-mutable-base") options.allowMutableBase = true;
    else if (arg === "--no-cache") options.noCache = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--base-image") options.baseImage = argv[++i] ?? "";
    else if (arg.startsWith("--base-image=")) options.baseImage = arg.slice("--base-image=".length);
    else if (arg === "--image") options.image = argv[++i] ?? "";
    else if (arg.startsWith("--image=")) options.image = arg.slice("--image=".length);
    else if (arg === "--platform") options.platform = argv[++i] ?? "";
    else if (arg.startsWith("--platform=")) options.platform = arg.slice("--platform=".length);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  });
  if (result.error) throw result.error;
  return result;
}

function printHelp() {
  console.log(`Build the LightCode⁴ security runtime image.

Options:
  --base-image <image>     Kali image with @sha256 digest. Defaults to kalilinux/kali-rolling;
                           a mutable tag requires --allow-mutable-base or SECURITY_ALLOW_MUTABLE_BASE=1.
  --image <name:tag>       Output image name. Default: ${defaultImage}
  --platform <platform>    Optional build platform, e.g. linux/amd64. Native platform is used otherwise.
  --no-cache               Pass --no-cache to docker build.
  -h, --help                Show this help.
`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }

  const dockerVersion = run("docker", ["--version"]);
  if (dockerVersion.status !== 0) {
    throw new Error("Docker is unavailable. Start Docker Desktop or install Docker Engine, then run npm run security:preflight.");
  }

  let baseImage = options.baseImage.trim();
  if (!baseImage) {
    baseImage = "kalilinux/kali-rolling";
    if (!options.allowMutableBase) {
      console.warn("No digest-pinned base image supplied. Attempting to resolve and pin the current Kali digest...");
      const pull = run("docker", ["pull", baseImage]);
      if (pull.status !== 0) {
        process.stderr.write(pull.stderr || pull.stdout);
        throw new Error("Could not pull Kali base image. Supply --base-image with an explicit digest.");
      }
      const inspect = run("docker", [
        "image",
        "inspect",
        baseImage,
        "--format",
        "{{range .RepoDigests}}{{.}}{{end}}",
      ]);
      if (inspect.status !== 0 || !inspect.stdout.includes("@sha256:")) {
        throw new Error("Could not resolve a Kali digest. Use --allow-mutable-base only for an explicitly audited local build.");
      }
      baseImage = inspect.stdout.trim().split(/\s+/)[0];
    }
  }

  if (!baseImage.includes("@sha256:") && !options.allowMutableBase) {
    throw new Error(
      `Refusing mutable base image ${baseImage}. Pin it by digest or pass --allow-mutable-base for a local audit build.`,
    );
  }

  mkdirSync(outputDir, { recursive: true });
  const dockerfile = buildKaliDockerfile({
    baseImage,
    packages: kaliPackagesFromManifest(),
    allowMutableBase: options.allowMutableBase,
  });
  writeFileSync(outputFile, dockerfile + "\n", { mode: 0o644 });

  const buildArgs = [
    "build",
    "--file",
    outputFile,
    "--tag",
    options.image,
  ];
  if (options.platform) buildArgs.push("--platform", options.platform);
  if (options.noCache) buildArgs.push("--no-cache");
  buildArgs.push(outputDir);

  console.log(`Building ${options.image} from ${baseImage}`);
  const build = spawnSync("docker", buildArgs, {
    cwd: repoRoot,
    stdio: "inherit",
  });
  if (build.status !== 0) process.exit(build.status ?? 1);

  console.log(`\nSecurity image ready: ${options.image}`);
  console.log(`Generated Dockerfile: ${path.relative(repoRoot, outputFile)}`);
  console.log("Next: wire this image into SecurityToolRuntime with defaultImage, or run a fixed argv profile through the approved tool API.");
}

main().catch((error) => {
  console.error(`\nsecurity:image failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
