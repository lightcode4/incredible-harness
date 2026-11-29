import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const GH_BIN_CANDIDATES = [
  "/opt/homebrew/bin/gh",
  "/usr/local/bin/gh",
  "/usr/bin/gh",
  "gh",
];

export async function findGhCliBinary(): Promise<string | null> {
  for (const bin of GH_BIN_CANDIDATES) {
    if (bin.includes("/")) {
      try {
        await access(bin);
        return bin;
      } catch {
        continue;
      }
    } else {
      const ok = await new Promise<boolean>((resolve) => {
        execFile(bin, ["--version"], { timeout: 2500 }, (err) => resolve(!err));
      });
      if (ok) return bin;
    }
  }
  return null;
}

export async function readGhCliToken(): Promise<string | null> {
  const gh = await findGhCliBinary();
  if (!gh) return null;
  return new Promise<string | null>((resolve) => {
    execFile(gh, ["auth", "token"], { timeout: 3000 }, (err, out) => {
      const tok = !err ? out.trim() : "";
      resolve(tok || null);
    });
  });
}

export async function readGitCredentialHelper(): Promise<{ username?: string; password: string } | null> {
  return new Promise((resolve) => {
    const child = execFile("git", ["credential", "fill"], { timeout: 3500 }, (err, out) => {
      if (err || !out) return resolve(null);
      const passMatch = out.match(/^password=(.+)$/m);
      if (!passMatch?.[1]?.trim()) return resolve(null);
      const userMatch = out.match(/^username=(.+)$/m);
      resolve({
        username: userMatch?.[1]?.trim() || undefined,
        password: passMatch[1].trim(),
      });
    });
    child.stdin?.end("protocol=https\nhost=github.com\n\n");
  });
}

export interface LocalGitHubAuthCapabilities {
  ghCliInstalled: boolean;
  ghCliAvailable: boolean;
  gitCredentialAvailable: boolean;
  gitCredentialUser?: string;
  hasEnvToken: boolean;
}

export async function detectLocalGitHubAuth(): Promise<LocalGitHubAuthCapabilities> {
  const [ghBin, gitCred] = await Promise.all([
    findGhCliBinary(),
    readGitCredentialHelper(),
  ]);
  let ghCliAvailable = false;
  if (ghBin) {
    const tok = await readGhCliToken();
    ghCliAvailable = Boolean(tok);
  }
  return {
    ghCliInstalled: Boolean(ghBin),
    ghCliAvailable,
    gitCredentialAvailable: Boolean(gitCred?.password),
    gitCredentialUser: gitCred?.username,
    hasEnvToken: Boolean(process.env.GITHUB_TOKEN || process.env.GH_TOKEN),
  };
}

export interface BrowserLoginSessionState {
  id: string;
  status: "starting" | "pending" | "connected" | "error" | "cancelled";
  userCode?: string;
  verificationUri?: string;
  expiresAt?: number;
  user?: GitHubUserProfile;
  error?: string;
}

/**
 * Runs official `gh auth login --web` in the background, captures the 8-character
 * GitHub one-time device code, and completes sign-in automatically once authorized.
 */
export class GhWebLoginManager {
  private active: {
    id: string;
    state: BrowserLoginSessionState;
    child?: ChildProcess;
  } | null = null;

  getState(id?: string): BrowserLoginSessionState | null {
    if (!this.active) return null;
    if (id && this.active.id !== id) return null;
    return { ...this.active.state };
  }

  cancel(): void {
    if (!this.active) return;
    try {
      this.active.child?.kill("SIGTERM");
    } catch {}
    this.active.state.status = "cancelled";
    this.active = null;
  }

  async start(store: GitHubAuthStore): Promise<BrowserLoginSessionState> {
    this.cancel();
    const gh = await findGhCliBinary();
    if (!gh) {
      return {
        id: "",
        status: "error",
        error: "GitHub CLI (gh) is not installed. Run `brew install gh` or connect via your Mac Git credentials.",
      };
    }

    const id = `ghweb_${randomUUID().slice(0, 8)}`;
    const state: BrowserLoginSessionState = {
      id,
      status: "starting",
      verificationUri: "https://github.com/login/device",
      expiresAt: Date.now() + 15 * 60_000,
    };

    const child = spawn(
      gh,
      [
        "auth",
        "login",
        "--hostname",
        "github.com",
        "--git-protocol",
        "https",
        "--scopes",
        "repo,read:user,gist,workflow",
        "--web",
      ],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          GH_BROWSER: "/usr/bin/true",
          BROWSER: "/usr/bin/true",
          NO_COLOR: "1",
          TERM: "dumb",
        },
      },
    );

    this.active = { id, state, child };

    let rawLog = "";
    let sentEnter = false;
    let resolvedInitial = false;

    const finishInitial = (resolve: (s: BrowserLoginSessionState) => void) => {
      if (resolvedInitial) return;
      resolvedInitial = true;
      resolve({ ...state });
    };

    return new Promise<BrowserLoginSessionState>((resolve) => {
      const initTimeout = setTimeout(() => {
        if (!state.userCode && state.status === "starting") {
          state.status = "error";
          state.error = rawLog.trim().slice(-240) || "Timed out waiting for GitHub login code.";
          try { child.kill("SIGTERM"); } catch {}
        }
        finishInitial(resolve);
      }, 12_000);

      const handleChunk = (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        rawLog += text;

        const codeMatch = rawLog.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/);
        const urlMatch = rawLog.match(/(https:\/\/github\.com\/login\/device[^\s]*)/i);
        if (urlMatch?.[1]) state.verificationUri = urlMatch[1];

        if (codeMatch?.[1] && !state.userCode) {
          state.userCode = codeMatch[1];
          state.status = "pending";
          if (!sentEnter) {
            sentEnter = true;
            try { child.stdin?.write("\n"); } catch {}
          }
          clearTimeout(initTimeout);
          finishInitial(resolve);
        } else if (!sentEnter && /press enter/i.test(rawLog)) {
          sentEnter = true;
          try { child.stdin?.write("\n"); } catch {}
        }
      };

      child.stdout?.on("data", handleChunk);
      child.stderr?.on("data", handleChunk);

      child.on("error", (err) => {
        clearTimeout(initTimeout);
        state.status = "error";
        state.error = err.message;
        finishInitial(resolve);
      });

      child.on("close", async (code) => {
        clearTimeout(initTimeout);
        if (state.status === "cancelled") {
          finishInitial(resolve);
          return;
        }
        if (code === 0) {
          const tok = await readGhCliToken();
          if (tok) {
            const verified = await store.verifyAndSaveToken(tok);
            if (verified.ok && verified.user) {
              state.status = "connected";
              state.user = verified.user;
              finishInitial(resolve);
              return;
            }
            state.status = "error";
            state.error = verified.error || "GitHub verified login, but failed to load profile.";
            finishInitial(resolve);
            return;
          }
        }
        if (state.status !== "connected") {
          state.status = "error";
          state.error = rawLog.trim().slice(-220) || `GitHub login exited with code ${code ?? -1}.`;
        }
        finishInitial(resolve);
      });
    });
  }
}

export interface GitHubUserProfile {
  login: string;
  name: string;
  avatarUrl: string;
  htmlUrl: string;
  email?: string;
  plan?: string;
}

export interface GitHubRepoSummary {
  fullName: string;
  name: string;
  private: boolean;
  htmlUrl: string;
  cloneUrl: string;
  defaultBranch: string;
  description: string;
  language: string;
  updatedAt: string;
}

interface StoredGitHubAuth {
  token?: string;
  user?: GitHubUserProfile;
  savedAt?: number;
  oauthClientId?: string;
}

export interface GitHubAuthStatus {
  connected: boolean;
  user: GitHubUserProfile | null;
  tokenHint?: string;
  hasEnvToken: boolean;
  hasOAuthClientId: boolean;
  oauthClientIdHint?: string;
}

function maskToken(token: string): string {
  if (token.length <= 10) return "••••";
  return `${token.slice(0, 4)}…${token.slice(-4)}`;
}

/**
 * Private persistent GitHub authentication store (~/.harness/github.json, chmod 0600).
 * Supports Personal Access Tokens, GitHub OAuth Device Flow, and env/gh CLI import.
 */
export class GitHubAuthStore {
  private readonly filePath: string;
  private readonly fetchImpl: typeof fetch;

  constructor(
    filePath: string = path.join(os.homedir(), ".harness", "github.json"),
    fetchImpl: typeof fetch = fetch,
  ) {
    this.filePath = filePath;
    this.fetchImpl = fetchImpl;
  }

  private async readStored(): Promise<StoredGitHubAuth | null> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<StoredGitHubAuth>;
      if (parsed && typeof parsed === "object") {
        return parsed as StoredGitHubAuth;
      }
      return null;
    } catch {
      return null;
    }
  }

  private async writeStored(data: StoredGitHubAuth): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(data, null, 2), "utf8");
    try {
      await chmod(this.filePath, 0o600);
    } catch {
      // ignore chmod on unsupported filesystems
    }
  }

  async getOAuthClientId(): Promise<string | undefined> {
    const stored = await this.readStored();
    const cid = stored?.oauthClientId?.trim() || process.env.GITHUB_OAUTH_CLIENT_ID?.trim();
    return cid || undefined;
  }

  async saveOAuthClientId(rawClientId: string): Promise<void> {
    const cid = rawClientId.trim();
    const cur = (await this.readStored()) ?? {};
    const next: StoredGitHubAuth = { ...cur };
    if (cid) next.oauthClientId = cid;
    else delete next.oauthClientId;
    await this.writeStored(next);
  }

  async getToken(): Promise<string | undefined> {
    const stored = await this.readStored();
    if (stored?.token) return stored.token;
    return process.env.GITHUB_TOKEN || process.env.GH_TOKEN || undefined;
  }

  async getStatus(): Promise<GitHubAuthStatus> {
    const stored = await this.readStored();
    const hasEnvToken = Boolean(process.env.GITHUB_TOKEN || process.env.GH_TOKEN);
    const effectiveClientId = stored?.oauthClientId?.trim() || process.env.GITHUB_OAUTH_CLIENT_ID?.trim() || "";
    const hasOAuthClientId = Boolean(effectiveClientId);
    const oauthClientIdHint = effectiveClientId ? maskToken(effectiveClientId) : undefined;
    if (!stored?.token || !stored.user?.login) {
      return {
        connected: false,
        user: null,
        hasEnvToken,
        hasOAuthClientId,
        oauthClientIdHint,
      };
    }
    return {
      connected: true,
      user: stored.user,
      tokenHint: maskToken(stored.token),
      hasEnvToken,
      hasOAuthClientId,
      oauthClientIdHint,
    };
  }

  async verifyAndSaveToken(
    rawToken: string,
  ): Promise<{ ok: boolean; user?: GitHubUserProfile; error?: string }> {
    const token = rawToken.trim();
    if (!token) return { ok: false, error: "Please paste a GitHub token." };

    try {
      const res = await this.fetchImpl("https://api.github.com/user", {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "LightCode4",
        },
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        return {
          ok: false,
          error: `GitHub rejected token (${res.status}): ${text.slice(0, 180) || res.statusText}`,
        };
      }
      const d = (await res.json()) as {
        login?: string;
        name?: string | null;
        avatar_url?: string;
        html_url?: string;
        email?: string | null;
        plan?: { name?: string };
      };
      if (!d.login) {
        return { ok: false, error: "Unexpected response from GitHub /user." };
      }
      const user: GitHubUserProfile = {
        login: d.login,
        name: (d.name && d.name.trim()) || d.login,
        avatarUrl: d.avatar_url || "",
        htmlUrl: d.html_url || `https://github.com/${d.login}`,
        email: d.email || undefined,
        plan: d.plan?.name || undefined,
      };
      const existing = (await this.readStored()) ?? {};
      await this.writeStored({ ...existing, token, user, savedAt: Date.now() });
      return { ok: true, user };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * 1-Click local sign-in: checks official GitHub CLI (`gh`), system Git Credential
   * Manager / macOS Keychain (`git credential fill`), and environment tokens in order.
   */
  async connectLocalAuth(): Promise<{
    ok: boolean;
    source?: "gh_cli" | "git_keychain" | "env";
    user?: GitHubUserProfile;
    error?: string;
  }> {
    const ghTok = await readGhCliToken();
    if (ghTok) {
      const r = await this.verifyAndSaveToken(ghTok);
      if (r.ok && r.user) return { ok: true, source: "gh_cli", user: r.user };
    }
    const gitCred = await readGitCredentialHelper();
    if (gitCred?.password) {
      const r = await this.verifyAndSaveToken(gitCred.password);
      if (r.ok && r.user) return { ok: true, source: "git_keychain", user: r.user };
    }
    const envTok = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "").trim();
    if (envTok) {
      const r = await this.verifyAndSaveToken(envTok);
      if (r.ok && r.user) return { ok: true, source: "env", user: r.user };
    }
    return { ok: false, error: "No existing local GitHub credentials found." };
  }

  async listRepos(
    limit = 20,
  ): Promise<{ ok: boolean; repos: GitHubRepoSummary[]; error?: string }> {
    const token = await this.getToken();
    if (!token) return { ok: false, repos: [], error: "Not signed into GitHub." };
    try {
      const res = await this.fetchImpl(
        `https://api.github.com/user/repos?sort=updated&per_page=${Math.min(50, Math.max(1, limit))}`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json",
            "User-Agent": "LightCode4",
          },
        },
      );
      if (!res.ok) {
        return { ok: false, repos: [], error: `GitHub repos error (${res.status})` };
      }
      const rows = (await res.json()) as Array<{
        full_name?: string;
        name?: string;
        private?: boolean;
        html_url?: string;
        clone_url?: string;
        default_branch?: string;
        description?: string | null;
        language?: string | null;
        updated_at?: string;
      }>;
      const repos: GitHubRepoSummary[] = rows.map((r) => ({
        fullName: r.full_name || r.name || "",
        name: r.name || "",
        private: Boolean(r.private),
        htmlUrl: r.html_url || "",
        cloneUrl: r.clone_url || "",
        defaultBranch: r.default_branch || "main",
        description: r.description || "",
        language: r.language || "",
        updatedAt: r.updated_at || "",
      }));
      return { ok: true, repos };
    } catch (err) {
      return { ok: false, repos: [], error: err instanceof Error ? err.message : String(err) };
    }
  }

  async startDeviceFlow(clientId?: string): Promise<{
    ok: boolean;
    deviceCode?: string;
    userCode?: string;
    verificationUri?: string;
    expiresIn?: number;
    interval?: number;
    error?: string;
  }> {
    const cid = (clientId?.trim() || (await this.getOAuthClientId()) || "").trim();
    if (!cid) {
      return {
        ok: false,
        error:
          "Enter your GitHub OAuth App Client ID once (with Device Flow enabled) to generate login codes.",
      };
    }
    try {
      const res = await this.fetchImpl("https://github.com/login/device/code", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": "LightCode4",
        },
        body: new URLSearchParams({ client_id: cid, scope: "repo read:user gist" }).toString(),
      });
      const data = (await res.json()) as {
        device_code?: string;
        user_code?: string;
        verification_uri?: string;
        expires_in?: number;
        interval?: number;
        error_description?: string;
        error?: string;
      };
      if (!res.ok || !data.device_code || !data.user_code) {
        return {
          ok: false,
          error: data.error_description || data.error || `GitHub device flow error (${res.status})`,
        };
      }
      // Remember the working OAuth Client ID so future logins are 1-click!
      await this.saveOAuthClientId(cid);
      return {
        ok: true,
        deviceCode: data.device_code,
        userCode: data.user_code,
        verificationUri: data.verification_uri || "https://github.com/login/device",
        expiresIn: data.expires_in ?? 900,
        interval: data.interval ?? 5,
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async pollDeviceFlow(
    clientId: string | undefined,
    deviceCode: string,
  ): Promise<{
    status: "pending" | "slow_down" | "expired" | "denied" | "connected" | "error";
    interval?: number;
    user?: GitHubUserProfile;
    error?: string;
  }> {
    const cid = (clientId?.trim() || (await this.getOAuthClientId()) || "").trim();
    if (!cid) return { status: "error", error: "Missing GitHub OAuth Client ID." };
    try {
      const res = await this.fetchImpl("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": "LightCode4",
        },
        body: new URLSearchParams({
          client_id: cid,
          device_code: deviceCode.trim(),
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        }).toString(),
      });
      const data = (await res.json()) as {
        access_token?: string;
        error?: string;
        error_description?: string;
        interval?: number;
      };
      if (data.access_token) {
        const verified = await this.verifyAndSaveToken(data.access_token);
        if (verified.ok && verified.user) {
          return { status: "connected", user: verified.user };
        }
        return { status: "error", error: verified.error || "Failed to verify GitHub token." };
      }
      if (data.error === "authorization_pending") return { status: "pending" };
      if (data.error === "slow_down") {
        return { status: "slow_down", interval: typeof data.interval === "number" ? data.interval : undefined };
      }
      if (data.error === "expired_token") return { status: "expired", error: "Authorization code expired. Generate a new code." };
      if (data.error === "access_denied") return { status: "denied", error: "Authorization was cancelled in GitHub." };
      return { status: "error", error: data.error_description || data.error || "OAuth error" };
    } catch (err) {
      return { status: "error", error: err instanceof Error ? err.message : String(err) };
    }
  }

  async logout(): Promise<void> {
    const existing = await this.readStored();
    if (existing?.oauthClientId) {
      await this.writeStored({ oauthClientId: existing.oauthClientId });
    } else {
      await rm(this.filePath, { force: true });
    }
  }

  private async authHeaders(): Promise<Record<string, string>> {
    const token = await this.getToken();
    const h: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "LightCode4",
    };
    if (token) h.Authorization = `Bearer ${token}`;
    return h;
  }

  async lookupUser(
    username: string,
  ): Promise<{ ok: boolean; user?: GitHubUserProfile & { bio?: string }; error?: string }> {
    const clean = username.trim().replace(/^@/, "");
    if (!clean) return { ok: false, error: "Username is required." };
    try {
      const res = await this.fetchImpl(`https://api.github.com/users/${encodeURIComponent(clean)}`, {
        headers: await this.authHeaders(),
      });
      if (!res.ok) {
        return { ok: false, error: res.status === 404 ? `GitHub user "@${clean}" not found.` : `GitHub error (${res.status})` };
      }
      const d = (await res.json()) as {
        login?: string;
        name?: string | null;
        avatar_url?: string;
        html_url?: string;
        email?: string | null;
        bio?: string | null;
      };
      if (!d.login) return { ok: false, error: "Unexpected GitHub user payload." };
      return {
        ok: true,
        user: {
          login: d.login,
          name: (d.name && d.name.trim()) || d.login,
          avatarUrl: d.avatar_url || "",
          htmlUrl: d.html_url || `https://github.com/${d.login}`,
          email: d.email || undefined,
          bio: d.bio || undefined,
        },
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async searchUsers(
    query: string,
    limit = 8,
  ): Promise<{ ok: boolean; users: Array<GitHubUserProfile & { bio?: string }>; error?: string }> {
    const q = query.trim().replace(/^@/, "");
    if (!q) return { ok: true, users: [] };
    try {
      const headers = await this.authHeaders();
      const users: Array<GitHubUserProfile & { bio?: string }> = [];
      const seen = new Set<string>();

      // Try exact username lookup first when query looks like a single handle
      if (/^[a-zA-Z0-9-]{1,39}$/.test(q)) {
        const exact = await this.lookupUser(q);
        if (exact.ok && exact.user) {
          seen.add(exact.user.login.toLowerCase());
          users.push(exact.user);
        }
      }

      const res = await this.fetchImpl(
        `https://api.github.com/search/users?q=${encodeURIComponent(q)}&per_page=${Math.min(12, Math.max(1, limit))}`,
        { headers },
      );
      if (res.ok) {
        const data = (await res.json()) as {
          items?: Array<{ login?: string; avatar_url?: string; html_url?: string }>;
        };
        for (const item of data.items ?? []) {
          if (!item.login || seen.has(item.login.toLowerCase())) continue;
          seen.add(item.login.toLowerCase());
          users.push({
            login: item.login,
            name: item.login,
            avatarUrl: item.avatar_url || "",
            htmlUrl: item.html_url || `https://github.com/${item.login}`,
          });
        }
      } else if (users.length === 0) {
        return { ok: false, users: [], error: `GitHub search error (${res.status})` };
      }

      return { ok: true, users: users.slice(0, limit) };
    } catch (err) {
      return { ok: false, users: [], error: err instanceof Error ? err.message : String(err) };
    }
  }

  async listRepoCollaborators(
    fullName: string,
  ): Promise<{ ok: boolean; users: GitHubUserProfile[]; error?: string }> {
    const clean = fullName.trim().replace(/^\/+|\/+$/g, "");
    if (!clean.includes("/")) return { ok: false, users: [], error: "Repository must be in owner/name format." };
    try {
      const res = await this.fetchImpl(
        `https://api.github.com/repos/${clean}/collaborators?per_page=30`,
        { headers: await this.authHeaders() },
      );
      if (!res.ok) {
        return { ok: false, users: [], error: `Could not fetch collaborators (${res.status}). Sign into GitHub with repo scope.` };
      }
      const rows = (await res.json()) as Array<{
        login?: string;
        avatar_url?: string;
        html_url?: string;
      }>;
      return {
        ok: true,
        users: rows
          .filter((r) => Boolean(r.login))
          .map((r) => ({
            login: r.login!,
            name: r.login!,
            avatarUrl: r.avatar_url || "",
            htmlUrl: r.html_url || `https://github.com/${r.login}`,
          })),
      };
    } catch (err) {
      return { ok: false, users: [], error: err instanceof Error ? err.message : String(err) };
    }
  }
}

/* ── GitHub Pull Request Activity Watcher & Notifications ────────────── */

export interface WatchedPr {
  id: string;
  repo: string;
  number: number;
  title?: string;
  htmlUrl?: string;
  state?: string;
  merged?: boolean;
  draft?: boolean;
  headSha?: string;
  commentsCount?: number;
  reviewCommentsCount?: number;
  reviewsCount?: number;
  lastCheckedAt?: number;
  addedAt: number;
}

export interface PrNotification {
  id: string;
  watchId: string;
  repo: string;
  number: number;
  kind: "state_change" | "new_commit" | "new_comment" | "new_review";
  summary: string;
  htmlUrl?: string;
  ts: number;
}

/**
 * Watches GitHub Pull Requests (`owner/repo#123`) and emits structured activity notifications
 * whenever PR state, commits, comments, or reviews change. Persisted in `.harness/pr-watches.json`.
 */
export class PrWatcher {
  private readonly filePath: string;
  private readonly auth: GitHubAuthStore;
  private readonly apiBase: string;
  private readonly fetchImpl: typeof fetch;
  private readonly onNotification?: (n: PrNotification) => void;
  private watches: WatchedPr[] = [];
  private notifications: PrNotification[] = [];

  constructor(opts: {
    workspaceDir: string;
    auth: GitHubAuthStore;
    apiBase?: string;
    fetchImpl?: typeof fetch;
    onNotification?: (n: PrNotification) => void;
  }) {
    this.filePath = path.join(path.resolve(opts.workspaceDir), ".harness", "pr-watches.json");
    this.auth = opts.auth;
    this.apiBase = (opts.apiBase ?? "https://api.github.com").replace(/\/+$/, "");
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.onNotification = opts.onNotification;
  }

  async load(): Promise<void> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as { watches?: WatchedPr[]; notifications?: PrNotification[] };
      this.watches = Array.isArray(parsed.watches) ? parsed.watches : [];
      this.notifications = Array.isArray(parsed.notifications) ? parsed.notifications : [];
    } catch {
      this.watches = [];
      this.notifications = [];
    }
  }

  private async save(): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await writeFile(
      this.filePath,
      JSON.stringify({ watches: this.watches, notifications: this.notifications.slice(0, 100) }, null, 2) + "\n",
      "utf8",
    );
  }

  listWatches(): WatchedPr[] {
    return this.watches.map((w) => ({ ...w }));
  }

  listNotifications(): PrNotification[] {
    return this.notifications.map((n) => ({ ...n }));
  }

  static parsePrRef(input: string): { repo: string; number: number } | null {
    const s = input.trim();
    const urlMatch = s.match(/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/i);
    if (urlMatch) return { repo: urlMatch[1]!, number: Number(urlMatch[2]) };
    const hashMatch = s.match(/^([^/\s#]+\/[^/\s#]+)#(\d+)$/);
    if (hashMatch) return { repo: hashMatch[1]!, number: Number(hashMatch[2]) };
    return null;
  }

  async addWatch(refOrRepo: string, prNumber?: number): Promise<{ ok: boolean; watch?: WatchedPr; error?: string }> {
    let repo = refOrRepo.trim();
    let num = prNumber ?? 0;
    if (!num) {
      const parsed = PrWatcher.parsePrRef(refOrRepo);
      if (!parsed) {
        return { ok: false, error: "Pass 'owner/repo#123' or a GitHub PR URL." };
      }
      repo = parsed.repo;
      num = parsed.number;
    }
    const id = `${repo.toLowerCase()}#${num}`;
    const existing = this.watches.find((w) => w.id === id);
    if (existing) return { ok: true, watch: existing };
    const watch: WatchedPr = { id, repo, number: num, addedAt: Date.now() };
    this.watches.push(watch);
    await this.save();
    await this.pollWatch(id).catch(() => {});
    return { ok: true, watch: this.watches.find((w) => w.id === id) ?? watch };
  }

  async removeWatch(id: string): Promise<boolean> {
    const before = this.watches.length;
    this.watches = this.watches.filter((w) => w.id !== id);
    if (this.watches.length !== before) {
      await this.save();
      return true;
    }
    return false;
  }

  private async headers(): Promise<Record<string, string>> {
    const token = await this.auth.getToken();
    return {
      Accept: "application/vnd.github+json",
      "User-Agent": "LightCode4",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  }

  async pollWatch(id: string): Promise<{ ok: boolean; newNotifications: PrNotification[]; error?: string }> {
    const watch = this.watches.find((w) => w.id === id);
    if (!watch) return { ok: false, newNotifications: [], error: `Watch "${id}" not found.` };
    const headers = await this.headers();
    try {
      const [prRes, revRes] = await Promise.all([
        this.fetchImpl(`${this.apiBase}/repos/${watch.repo}/pulls/${watch.number}`, { headers }),
        this.fetchImpl(`${this.apiBase}/repos/${watch.repo}/pulls/${watch.number}/reviews`, { headers }).catch(() => null),
      ]);
      if (!prRes.ok) {
        return { ok: false, newNotifications: [], error: `GitHub API returned ${prRes.status} for ${watch.repo}#${watch.number}` };
      }
      const pr = (await prRes.json()) as {
        title?: string;
        html_url?: string;
        state?: string;
        merged?: boolean;
        draft?: boolean;
        comments?: number;
        review_comments?: number;
        head?: { sha?: string };
      };
      let reviewsCount = watch.reviewsCount ?? 0;
      if (revRes && revRes.ok) {
        const revs = (await revRes.json()) as unknown[];
        if (Array.isArray(revs)) reviewsCount = revs.length;
      }

      const nextState = pr.merged ? "merged" : (pr.state ?? "open");
      const nextSha = pr.head?.sha ?? "";
      const nextComments = (pr.comments ?? 0) + (pr.review_comments ?? 0);
      const emitted: PrNotification[] = [];

      const pushNotif = (kind: PrNotification["kind"], summary: string) => {
        const n: PrNotification = {
          id: `prn_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          watchId: watch.id,
          repo: watch.repo,
          number: watch.number,
          kind,
          summary,
          htmlUrl: pr.html_url ?? watch.htmlUrl,
          ts: Date.now(),
        };
        emitted.push(n);
        this.notifications.unshift(n);
        this.onNotification?.(n);
      };

      if (watch.lastCheckedAt) {
        if (watch.state && watch.state !== nextState) {
          pushNotif("state_change", `${watch.repo}#${watch.number} changed state: ${watch.state} -> ${nextState}`);
        }
        if (watch.headSha && nextSha && watch.headSha !== nextSha) {
          pushNotif("new_commit", `${watch.repo}#${watch.number} received new commit ${nextSha.slice(0, 7)}`);
        }
        if (typeof watch.commentsCount === "number" && nextComments > watch.commentsCount) {
          const delta = nextComments - watch.commentsCount;
          pushNotif("new_comment", `${watch.repo}#${watch.number} has ${delta} new comment(s)`);
        }
        if (typeof watch.reviewsCount === "number" && reviewsCount > watch.reviewsCount) {
          const delta = reviewsCount - watch.reviewsCount;
          pushNotif("new_review", `${watch.repo}#${watch.number} received ${delta} new review(s)`);
        }
      }

      watch.title = pr.title ?? watch.title;
      watch.htmlUrl = pr.html_url ?? watch.htmlUrl;
      watch.state = nextState;
      watch.merged = Boolean(pr.merged);
      watch.draft = Boolean(pr.draft);
      watch.headSha = nextSha;
      watch.commentsCount = nextComments;
      watch.reviewCommentsCount = pr.review_comments ?? 0;
      watch.reviewsCount = reviewsCount;
      watch.lastCheckedAt = Date.now();
      await this.save();
      return { ok: true, newNotifications: emitted };
    } catch (err) {
      return { ok: false, newNotifications: [], error: err instanceof Error ? err.message : String(err) };
    }
  }

  async pollAll(): Promise<{ checked: number; newNotifications: PrNotification[] }> {
    const all: PrNotification[] = [];
    for (const w of this.watches) {
      const r = await this.pollWatch(w.id);
      all.push(...r.newNotifications);
    }
    return { checked: this.watches.length, newNotifications: all };
  }
}
