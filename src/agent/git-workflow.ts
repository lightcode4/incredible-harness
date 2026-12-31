import { execFile } from "node:child_process";
import { readFile, writeFile, readdir, stat } from "node:fs/promises";
import { promisify } from "node:util";
import path from "node:path";

const execFileAsync = promisify(execFile);

export interface GitConfig {
  repoPath: string;
  branch: string;
  userEmail: string;
  userName: string;
}

export interface GitCommit {
  message: string;
  files: string[];
  author?: string;
  date?: number;
}

export interface GitDiff {
  added: string[];
  modified: string[];
  deleted: string[];
  content: Record<string, string>;
  summary: string;
}

export interface GitTestResult {
  passed: boolean;
  stdout: string;
  stderr: string;
  exitCode: number;
  coverage?: number;
}

export interface GitTestSuite {
  name: string;
  command: string;
  files?: string[];
  timeoutMs?: number;
}

export interface GitWorkflow {
  init(config: GitConfig): Promise<void>;
  checkout(branch: string): Promise<void>;
  add(paths: string[]): Promise<void>;
  commit(message: string, files?: string[]): Promise<void>;
  push(branch: string, remote?: string): Promise<void>;
  pull(branch: string, remote?: string): Promise<void>;
  diff(branch: string): Promise<GitDiff>;
  test(command: string): Promise<GitTestResult>;
  testSuite(suite: GitTestSuite): Promise<GitTestResult>;
  runTests(suites: GitTestSuite[]): Promise<GitTestResult[]>;
  status(): Promise<string>;
  log(limit?: number): Promise<string>;
  getChangedFiles(branch?: string): Promise<string[]>;
  getDiffSummary(branch?: string): Promise<string>;
}

export class GitWorkflow implements GitWorkflow {
  private config: GitConfig;

  constructor(config: GitConfig) {
    this.config = config;
  }

  async init(config: GitConfig): Promise<void> {
    const { repoPath, branch, userEmail, userName } = config;
    await execFileAsync("git", ["init"], { cwd: repoPath });
    await execFileAsync("git", ["config", "user.email", userEmail], { cwd: repoPath });
    await execFileAsync("git", ["config", "user.name", userName], { cwd: repoPath });
    await execFileAsync("git", ["checkout", "-b", branch], { cwd: repoPath });
  }

  async checkout(branch: string): Promise<void> {
    await execFileAsync("git", ["checkout", branch], { cwd: this.config.repoPath });
  }

  async add(paths: string[]): Promise<void> {
    await execFileAsync("git", ["add", ...paths], { cwd: this.config.repoPath });
  }

  async commit(message: string, files?: string[]): Promise<void> {
    const args = ["commit", "-m", message];
    if (files && files.length > 0) {
      args.unshift(...files);
    }
    await execFileAsync("git", args, { cwd: this.config.repoPath });
  }

  async push(branch: string, remote?: string): Promise<void> {
    const args = remote ? ["push", remote, branch] : ["push", branch];
    await execFileAsync("git", args, { cwd: this.config.repoPath });
  }

  async pull(branch: string, remote?: string): Promise<void> {
    const args = remote ? ["pull", remote, branch] : ["pull", branch];
    await execFileAsync("git", args, { cwd: this.config.repoPath });
  }

  async diff(branch: string): Promise<GitDiff> {
    const output = await execFileAsync("git", ["diff", branch], { cwd: this.config.repoPath });
    return parseGitDiff(output.stdout);
  }

  async test(command: string): Promise<GitTestResult> {
    try {
      const result = await execFileAsync("bash", ["-c", command], { cwd: this.config.repoPath });
      return {
        passed: result.status === 0,
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.status,
      };
    } catch (err) {
      const error = err as { stdout?: string; stderr?: string; code?: number };
      return {
        passed: false,
        stdout: error.stdout ?? "",
        stderr: error.stderr ?? String(err),
        exitCode: error.code ?? 1,
      };
    }
  }

  async testSuite(suite: GitTestSuite): Promise<GitTestResult> {
    const { name, command, files, timeoutMs } = suite;
    
    // Add test files if specified
    if (files && files.length > 0) {
      await this.add(files);
    }

    // Run with timeout
    const timeout = timeoutMs ?? 30000;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeout);

    try {
      const result = await execFileAsync("bash", ["-c", command], {
        cwd: this.config.repoPath,
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
      return {
        passed: result.status === 0,
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.status,
      };
    } catch (err) {
      clearTimeout(timeoutId);
      const error = err as { stdout?: string; stderr?: string; code?: number };
      return {
        passed: false,
        stdout: error.stdout ?? "",
        stderr: error.stderr ?? String(err),
        exitCode: error.code ?? 1,
      };
    }
  }

  async runTests(suites: GitTestSuite[]): Promise<GitTestResult[]> {
    const results: GitTestResult[] = [];
    for (const suite of suites) {
      results.push(await this.testSuite(suite));
    }
    return results;
  }

  async status(): Promise<string> {
    const output = await execFileAsync("git", ["status", "--short"], { cwd: this.config.repoPath });
    return output.stdout;
  }

  async log(limit?: number): Promise<string> {
    const args = ["log", "-10"];
    if (limit) args.push(`-${limit}`);
    const output = await execFileAsync("git", args, { cwd: this.config.repoPath });
    return output.stdout;
  }

  async getChangedFiles(branch?: string): Promise<string[]> {
    const args = branch ? ["diff", "--name-only", branch] : ["diff", "--name-only", "HEAD", "--"];
    const output = await execFileAsync("git", args, { cwd: this.config.repoPath });
    return output.stdout.trim().split("\n").filter(Boolean);
  }

  async getDiffSummary(branch?: string): Promise<string> {
    const files = await this.getChangedFiles(branch);
    const summary: string[] = [];
    
    for (const file of files) {
      const content = await readFile(path.join(this.config.repoPath, file), "utf-8");
      const lines = content.split("\n");
      const nonEmptyLines = lines.filter(l => l.trim()).length;
      summary.push(`${file}: ${nonEmptyLines} lines`);
    }

    return summary.join("\n");
  }
}

function parseGitDiff(output: string): GitDiff {
  const diff: GitDiff = {
    added: [],
    modified: [],
    deleted: [],
    content: {},
    summary: "",
  };

  const lines = output.split("\n");
  let currentFile: string | null = null;
  let fileContent: string[] = [];

  for (const line of lines) {
    if (line.startsWith("diff --git")) {
      // Save previous file
      if (currentFile && fileContent.length > 0) {
        diff.content[currentFile] = fileContent.join("\n");
      }
      // Extract file path
      const match = line.match(/diff --git a\/(.+) b\/(.+)/);
      if (match) {
        currentFile = match[1].replace("a/", "");
        fileContent = [];
      }
    } else if (line.startsWith("+++ b/")) {
      const match = line.match(/+++ b\/(.+)/);
      if (match) {
        currentFile = match[1].replace("b/", "");
      }
    } else if (line.startsWith("index")) {
      // New file
      if (!currentFile) {
        currentFile = "new_file";
      }
    } else if (line.startsWith("deleted file")) {
      if (currentFile) {
        diff.deleted.push(currentFile);
        currentFile = null;
      }
    } else if (line.startsWith("new file")) {
      if (currentFile) {
        diff.added.push(currentFile);
        currentFile = null;
      }
    } else if (line.startsWith("modified file")) {
      if (currentFile) {
        diff.modified.push(currentFile);
        currentFile = null;
      }
    } else if (line.startsWith(" ")) {
      // Added/unchanged line
      if (currentFile) {
        fileContent.push(line);
      }
    } else if (line.startsWith("-")) {
      // Deleted line
      if (currentFile) {
        fileContent.push(line);
      }
    } else if (line.startsWith("+")) {
      // Added line
      if (currentFile) {
        fileContent.push(line);
      }
    }
  }

  // Save last file
  if (currentFile && fileContent.length > 0) {
    diff.content[currentFile] = fileContent.join("\n");
  }

  // Generate summary
  diff.summary = `${diff.added.length} added, ${diff.modified.length} modified, ${diff.deleted.length} deleted`;

  return diff;
}

export function createGitWorkflow(config: GitConfig): GitWorkflow {
  return new GitWorkflow(config);
}