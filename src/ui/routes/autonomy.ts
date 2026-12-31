import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  AutonomyPolicyError,
  AUTONOMY_PROFILE_VERSION,
  normalizeAutonomyProfile,
  type AutonomyProfile,
} from "../../agent/autonomy.ts";

export interface AutonomyRouteDeps {
  workspaceDir?: string;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
}

export interface AutonomyProfileResponse {
  path: string;
  exists: boolean;
  raw: string | null;
  profile: AutonomyProfile | null;
  error?: string;
  code?: string;
  template: string;
  configPath: string;
  activeProfile?: string;
}

function resolveProfilePath(workspaceDir: string, requested?: string): string {
  const lexicalRoot = path.resolve(workspaceDir);
  const lexicalCandidate = requested
    ? path.resolve(lexicalRoot, requested)
    : path.join(lexicalRoot, ".harness", "autonomy.json");

  if (!lexicalCandidate.toLowerCase().endsWith(".json")) {
    throw new AutonomyPolicyError("AUTONOMY_INVALID_PATH", "Autonomy profile path must end with .json.");
  }

  const lexicalRelative = path.relative(lexicalRoot, lexicalCandidate);
  if (lexicalRelative.startsWith("..") || path.isAbsolute(lexicalRelative)) {
    throw new AutonomyPolicyError("AUTONOMY_PATH_OUTSIDE_WORKSPACE", "Autonomy profiles must remain inside the selected workspace.");
  }

  // macOS /tmp is a symlink to /private/tmp. Resolve only existing parent
  // directories, while retaining the lexical relative path for missing dirs.
  let realRoot = lexicalRoot;
  try {
    realRoot = realpathSync(lexicalRoot);
  } catch {
    // The root may not exist yet in a newly created workspace; lexical checks still apply.
  }

  let existingAncestor = path.join(realRoot, lexicalRelative);
  const missingSegments: string[] = [];
  while (!existsSync(existingAncestor)) {
    missingSegments.unshift(path.basename(existingAncestor));
    existingAncestor = path.dirname(existingAncestor);
  }

  const realExistingAncestor = realpathSync(existingAncestor);
  const candidate = path.join(realExistingAncestor, ...missingSegments);
  const containmentRelative = path.relative(realRoot, candidate);
  if (containmentRelative.startsWith("..") || path.isAbsolute(containmentRelative)) {
    throw new AutonomyPolicyError(
      "AUTONOMY_PATH_OUTSIDE_WORKSPACE",
      "Autonomy profiles must remain inside the selected workspace.",
    );
  }

  if (existsSync(candidate)) {
    if (lstatSync(candidate).isSymbolicLink()) {
      const realFile = realpathSync(candidate);
      const realFileRelative = path.relative(realRoot, realFile);
      if (realFileRelative.startsWith("..") || path.isAbsolute(realFileRelative)) {
        throw new AutonomyPolicyError(
          "AUTONOMY_PATH_OUTSIDE_WORKSPACE",
          "Autonomy profile symlinks must stay inside the selected workspace.",
        );
      }
    }
  }

  return candidate;
}

function templateProfile(workspaceDir: string): AutonomyProfile {
  return normalizeAutonomyProfile({
    version: AUTONOMY_PROFILE_VERSION,
    id: `aut_${randomBytes(6).toString("hex")}`,
    mode: "scoped",
    reason: "Review and narrow this policy before enabling autonomous runs.",
    workspaceRoot: workspaceDir,
    pathRoots: [workspaceDir],
    outOfScopePaths: "ask",
    autoApprove: {
      readOnly: true,
      mutations: false,
      shell: false,
      code: false,
      background: false,
      mcp: false,
      packageManagers: false,
    },
    budget: {
      maxToolCalls: 250,
      maxDurationMs: 3_600_000,
      maxTokens: 500_000,
      maxSpendUsd: 20,
    },
  });
}

function readProfile(filePath: string, workspaceDir: string): AutonomyProfileResponse {
  const template = JSON.stringify(templateProfile(workspaceDir), null, 2);
  const configPath = path.join(workspaceDir, "harness.config.json");
  const config = readWorkspaceConfig(workspaceDir);
  const activeProfile = typeof config.autonomyProfile === "string"
    ? config.autonomyProfile
    : undefined;
  const base = { configPath, activeProfile, template };
  if (!existsSync(filePath)) {
    return { ...base, path: filePath, exists: false, raw: null, profile: null };
  }

  const raw = readFileSync(filePath, "utf8");
  try {
    const parsed = JSON.parse(raw);
    const profile = normalizeAutonomyProfile(parsed);
    return {
      ...base,
      path: filePath,
      exists: true,
      raw: JSON.stringify(profile, null, 2),
      profile,
    };
  } catch (error) {
    return {
      ...base,
      path: filePath,
      exists: true,
      raw,
      profile: null,
      error: error instanceof Error ? error.message : "Invalid autonomy profile.",
      code: error instanceof AutonomyPolicyError ? error.code : "AUTONOMY_INVALID_JSON",
    };
  }
}

function readWorkspaceConfig(workspaceDir: string): Record<string, unknown> {
  const configPath = path.join(workspaceDir, "harness.config.json");
  if (!existsSync(configPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function relativeConfigPath(workspaceDir: string, profilePath: string): string {
  const relative = path.relative(workspaceDir, profilePath).split(path.sep).join("/");
  return relative || path.basename(profilePath);
}

function atomicWriteJson(filePath: string, value: unknown): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.autonomy.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, filePath);
    chmodSync(filePath, 0o600);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // The temporary file may never have been created.
    }
    throw error;
  }
}

function parseBody(body: unknown): { path?: string; raw?: string; profile?: unknown } {
  if (!body || typeof body !== "object") return {};
  const record = body as Record<string, unknown>;
  return {
    path: typeof record.path === "string" ? record.path : undefined,
    raw: typeof record.raw === "string" ? record.raw : undefined,
    profile: record.profile,
  };
}

export async function handleAutonomyRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: AutonomyRouteDeps,
): Promise<boolean> {
  if (!url.pathname.startsWith("/api/autonomy")) return false;

  let workspaceDir = path.resolve(deps.workspaceDir ?? process.cwd());
  try {
    workspaceDir = realpathSync(workspaceDir);
  } catch {
    // A not-yet-created workspace still supports lexical path validation and
    // atomic creation of its .harness directory.
  }
  const send = (status: number, body: unknown) => {
    deps.sendJson(res, status, body);
  };

  try {
    if (req.method === "GET" && url.pathname === "/api/autonomy/profile") {
      const filePath = resolveProfilePath(workspaceDir, url.searchParams.get("path") ?? undefined);
      send(200, readProfile(filePath, workspaceDir));
      return true;
    }

    if (req.method === "POST" && url.pathname === "/api/autonomy/activate") {
      const body = await deps.readJsonBody<unknown>(req);
      const parsed = parseBody(body);
      const filePath = resolveProfilePath(workspaceDir, parsed.path);
      if (!existsSync(filePath)) {
        throw new AutonomyPolicyError("AUTONOMY_PROFILE_NOT_FOUND", "Save the autonomy profile before activating it.");
      }
      normalizeAutonomyProfile(JSON.parse(readFileSync(filePath, "utf8")));
      const configPath = path.join(workspaceDir, "harness.config.json");
      const config = readWorkspaceConfig(workspaceDir);
      const autonomyProfile = relativeConfigPath(workspaceDir, filePath);
      config.autonomyProfile = autonomyProfile;
      atomicWriteJson(configPath, config);
      send(200, {
        ok: true,
        path: filePath,
        configPath,
        autonomyProfile,
        activeProfile: autonomyProfile,
      });
      return true;
    }

    if (req.method === "POST" && (url.pathname === "/api/autonomy/validate" || url.pathname === "/api/autonomy/save")) {
      const body = await deps.readJsonBody<unknown>(req);
      const parsed = parseBody(body);
      const filePath = resolveProfilePath(workspaceDir, parsed.path);
      const input = parsed.raw !== undefined ? JSON.parse(parsed.raw) : parsed.profile;
      const profile = normalizeAutonomyProfile(input);
      const normalizedRaw = JSON.stringify(profile, null, 2);

      if (url.pathname === "/api/autonomy/save") {
        atomicWriteJson(filePath, profile);
      }

      send(200, {
        ok: true,
        path: filePath,
        saved: url.pathname.endsWith("/save"),
        profile,
        raw: normalizedRaw,
      });
      return true;
    }

    send(405, { error: "Method not allowed" });
    return true;
  } catch (error) {
    const status = error instanceof AutonomyPolicyError
      ? error.code === "AUTONOMY_PATH_OUTSIDE_WORKSPACE" || error.code === "AUTONOMY_INVALID_PATH"
        ? 403
        : 400
      : error instanceof SyntaxError
        ? 400
        : 500;
    send(status, {
      error: error instanceof Error ? error.message : "Autonomy request failed.",
      code: error instanceof AutonomyPolicyError ? error.code : "AUTONOMY_REQUEST_FAILED",
    });
    return true;
  }
}
