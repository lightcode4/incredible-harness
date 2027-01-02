import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { APP_VERSION } from "./version.ts";

/**
 * FR-H05 · The log, and the one thing that makes it useful in a bug report.
 *
 * A log without the version on every line cannot be trusted: a user pastes 40
 * lines of a crash, and the first question is "which build was this?" — or worse,
 * the file has been appended to by three builds and nobody can tell where one
 * ends. So the version is not a header here, it is part of every line.
 *
 * The second thing is redaction, and it is not optional either. Commands carry
 * tokens (`curl -H "Authorization: Bearer …"`, `gh auth login --with-token`),
 * and a log that faithfully records them is a credential leak with a timestamp.
 * Redaction happens at write time and again at read time, because a log line
 * written by an older build is still on disk.
 */

export type LogLevel = "DEBUG" | "INFO" | "WARN" | "ERROR";

export interface LogFields {
  [key: string]: string | number | boolean | null | undefined;
}

export interface LogLine {
  ts: string;
  version: string;
  level: LogLevel;
  event: string;
  fields: LogFields;
  text: string;
}

const SECRET_PATTERNS: Array<{ re: RegExp; to: string }> = [
  // Authorization headers, any scheme's worth of token.
  { re: /\b(bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, to: "$1 [redacted]" },
  // Provider keys that announce themselves.
  { re: /\bsk-[A-Za-z0-9_-]{10,}/g, to: "sk-[redacted]" },
  { re: /\bgh[pousr]_[A-Za-z0-9]{16,}/g, to: "gh[redacted]" },
  { re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, to: "xox[redacted]" },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, to: "AKIA[redacted]" },
  // LC4's own Local API token and anything shaped like it.
  { re: /\blc4?_[a-f0-9]{12,}/gi, to: "lc4_[redacted]" },
  // `?token=` / `api_key=` / `password=` in a URL or a flag.
  {
    re: /((?:[?&]|\b)(?:token|api[_-]?key|apikey|access[_-]?token|password|passwd|secret)=)([^\s&"']+)/gi,
    to: "$1[redacted]",
  },
  // PEM bodies would otherwise flood the log with the key itself.
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, to: "[redacted private key]" },
];

/** Mask credentials in free text. Applied to every field and to the rendered line. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const { re, to } of SECRET_PATTERNS) out = out.replace(re, to);
  return out;
}

function renderFields(fields: LogFields): string {
  return Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => {
      const raw = typeof v === "string" ? v : String(v);
      // A field with spaces would break a line-oriented reader; quote it.
      const safe = /\s/.test(raw) ? JSON.stringify(redactSecrets(raw)) : redactSecrets(raw);
      return `${k}=${safe}`;
    })
    .join(" ");
}

/** One line: timestamp, version, level, event, then k=v fields. */
export function formatLogLine(input: {
  ts?: string;
  version?: string;
  level: LogLevel;
  event: string;
  fields?: LogFields;
  detail?: string;
}): string {
  const ts = input.ts ?? new Date().toISOString();
  const version = input.version ?? APP_VERSION;
  const parts = [ts, `v${version}`, input.level, input.event];
  const rendered = renderFields(input.fields ?? {});
  if (rendered) parts.push(rendered);
  if (input.detail) parts.push(`— ${redactSecrets(input.detail)}`);
  return redactSecrets(parts.join(" "));
}

export interface RunLogOptions {
  dir: string;
  version?: string;
  /** Hard cap so an unattended loop cannot fill the disk. */
  maxBytes?: number;
}

const LOG_FILE = "harness.log";

/**
 * Append-only text log under `<workspace>/.harness/logs`. Appending is the point:
 * the crash you are chasing happened before the process restarted, and a log that
 * is truncated on start would have thrown it away.
 */
export class RunLog {
  readonly dir: string;
  readonly file: string;
  private readonly version: string;
  private readonly maxBytes: number;

  constructor(options: RunLogOptions) {
    this.dir = options.dir;
    this.file = path.join(options.dir, LOG_FILE);
    this.version = options.version ?? APP_VERSION;
    this.maxBytes = options.maxBytes ?? 4 * 1024 * 1024;
  }

  append(level: LogLevel, event: string, fields: LogFields = {}, detail?: string): LogLine {
    const ts = new Date().toISOString();
    const text = formatLogLine({ ts, version: this.version, level, event, fields, detail });
    const safeFields: LogFields = {};
    for (const [k, v] of Object.entries(fields)) {
      safeFields[k] = typeof v === "string" ? redactSecrets(v) : v;
    }
    try {
      mkdirSync(this.dir, { recursive: true });
      appendFileSync(this.file, `${text}\n`, "utf8");
      this.capIfNeeded();
    } catch {
      // Logging must never take the run down with it.
    }
    return { ts, version: this.version, level, event, fields: safeFields, text };
  }

  /** Keep the newest `maxBytes`: drop whole old lines, never a partial one. */
  private capIfNeeded(): void {
    try {
      if (!existsSync(this.file)) return;
      const raw = readFileSync(this.file, "utf8");
      if (raw.length <= this.maxBytes) return;
      const lines = raw.split("\n").filter(Boolean);
      const kept: string[] = [];
      let size = 0;
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (size + line.length + 1 > this.maxBytes && kept.length > 0) break;
        kept.unshift(line);
        size += line.length + 1;
      }
      // Rewrite through the same append-only shape: a marker line, then the kept tail.
      const marker = formatLogLine({
        version: this.version,
        level: "WARN",
        event: "log.capped",
        fields: { droppedLines: lines.length - kept.length, keptLines: kept.length },
      });
      const trimmed = [marker, ...kept].join("\n") + "\n";
      // Truncate once, then continue appending.
      // (A rename-based rotate would split the file the reader is tailing.)
      writeFileSync(this.file, trimmed, "utf8");
    } catch {
      /* a log that cannot be capped is still a log */
    }
  }

  /** Newest-last tail, redacted again at read time (old lines may predate patterns). */
  tail(limit = 200): LogLine[] {
    try {
      if (!existsSync(this.file)) return [];
      const raw = readFileSync(this.file, "utf8");
      const lines = raw.split("\n").filter(Boolean);
      return lines.slice(-Math.max(1, limit)).map((line) => parseLogLine(line));
    } catch {
      return [];
    }
  }
}

/** Parse a rendered line back into its parts; unknown shapes are kept as text. */
export function parseLogLine(line: string): LogLine {
  const redacted = redactSecrets(line);
  const m = /^(\S+)\s+v(\S+)\s+(DEBUG|INFO|WARN|ERROR)\s+(\S+)(?:\s+(.*))?$/.exec(redacted);
  if (!m) return { ts: "", version: "", level: "INFO", event: "line", fields: {}, text: redacted };
  const fields: LogFields = {};
  const rest = m[5] ?? "";
  for (const token of rest.split(/\s+/)) {
    const eq = token.indexOf("=");
    if (eq > 0) fields[token.slice(0, eq)] = token.slice(eq + 1);
  }
  return { ts: m[1], version: m[2], level: m[3] as LogLevel, event: m[4], fields, text: redacted };
}

const logs = new Map<string, RunLog>();

export function runLogFor(workspaceDir: string): RunLog {
  const dir = path.join(workspaceDir, ".harness", "logs");
  let log = logs.get(dir);
  if (!log) {
    log = new RunLog({ dir });
    logs.set(dir, log);
  }
  return log;
}
