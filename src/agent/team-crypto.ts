import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * At-rest sealing for shared team state.
 *
 * `.harness/team.json` is meant to be committed / rsynced so a LAN team shares one feed.
 * That makes every message plaintext in git history forever. Messages are therefore sealed
 * with AES-256-GCM under a workspace key that never leaves the machine.
 *
 * What this does and does not do:
 *  - protects the *file* (git, backups, a shared folder, someone else's clone),
 *  - does not protect against a process on this machine that can read `.harness/team.key`,
 *  - the key file is created 0600 and excluded from git by `.gitignore`.
 *
 * Envelopes are versioned so a future key rotation or a stronger cipher can be introduced
 * without guessing what old records mean.
 */

export interface SealedEnvelope {
  v: 1;
  alg: "aes-256-gcm";
  /** base64 12-byte nonce. */
  iv: string;
  /** base64 16-byte GCM auth tag. */
  tag: string;
  /** base64 ciphertext. */
  ct: string;
  /** Fingerprint of the key that sealed it, so a rotated key is diagnosable. */
  kid: string;
}

const ALG = "aes-256-gcm";
const IV_BYTES = 12;

export class TeamCrypto {
  private readonly keyFile: string;
  private key?: Buffer;

  constructor(workspaceDir: string) {
    this.keyFile = path.join(path.resolve(workspaceDir), ".harness", "team.key");
  }

  private async loadKey(): Promise<Buffer> {
    if (this.key) return this.key;
    try {
      const raw = (await readFile(this.keyFile, "utf8")).trim();
      const buf = Buffer.from(raw, "base64");
      if (buf.byteLength !== 32) throw new Error(`team.key must decode to 32 bytes, got ${buf.byteLength}`);
      this.key = buf;
      return buf;
    } catch {
      // First use: create the key with restrictive permissions before writing anything.
      await mkdir(path.dirname(this.keyFile), { recursive: true });
      const key = randomBytes(32);
      await writeFile(this.keyFile, key.toString("base64") + "\n", { encoding: "utf8", mode: 0o600 });
      await chmod(this.keyFile, 0o600).catch(() => {});
      this.key = key;
      return key;
    }
  }

  async keyId(): Promise<string> {
    const key = await this.loadKey();
    return createHash("sha256").update(key).digest("hex").slice(0, 16);
  }

  async seal(plaintext: string): Promise<SealedEnvelope> {
    const key = await this.loadKey();
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALG, key, iv);
    const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      v: 1,
      alg: ALG,
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      ct: ct.toString("base64"),
      kid: await this.keyId(),
    };
  }

  async open(envelope: SealedEnvelope): Promise<string> {
    const key = await this.loadKey();
    const iv = Buffer.from(envelope.iv, "base64");
    const tag = Buffer.from(envelope.tag, "base64");
    if (iv.byteLength !== IV_BYTES) throw new Error("sealed envelope has a malformed IV");
    if (tag.byteLength !== 16) throw new Error("sealed envelope has a malformed auth tag");
    const decipher = createDecipheriv(ALG, key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(Buffer.from(envelope.ct, "base64")), decipher.final()]).toString("utf8");
  }
}

export function isSealedEnvelope(value: unknown): value is SealedEnvelope {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<SealedEnvelope>;
  return v.v === 1 && v.alg === ALG && typeof v.iv === "string" && typeof v.tag === "string" && typeof v.ct === "string";
}

const registry = new Map<string, TeamCrypto>();

export function getTeamCrypto(workspaceDir: string): TeamCrypto {
  const key = path.resolve(workspaceDir);
  const existing = registry.get(key);
  if (existing) return existing;
  const created = new TeamCrypto(key);
  registry.set(key, created);
  return created;
}
