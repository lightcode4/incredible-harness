import { execFile } from "node:child_process";
import { readFile, writeFile, mkdir, readdir, stat } from "node:fs/promises";
import { promisify } from "node:util";
import path from "node:path";

const execFileAsync = promisify(execFile);

export type VoiceEngine = "whisper" | "whispercpp" | "silero" | "custom";

export interface VoiceConfig {
  engine: VoiceEngine;
  modelPath?: string;
  device: "cpu" | "cuda" | "metal";
  sampleRate: number;
  channels: number;
}

export interface VoiceRecord {
  id: string;
  transcript: string;
  audioPath: string;
  startTime: number;
  endTime: number;
  speaker?: string;
  confidence?: number;
}

export interface VoiceAgent {
  listen(): Promise<VoiceRecord>;
  transcribe(audioPath: string): Promise<string>;
  speak(text: string): Promise<string>;
  listenAndTranscribe(): Promise<VoiceRecord>;
  stop(): Promise<void>;
  listRecords(): Promise<VoiceRecord[]>;
  deleteRecord(id: string): Promise<void>;
}

export class VoiceAgent {
  private config: VoiceConfig;
  private audioDir: string;
  private records: Map<string, VoiceRecord> = new Map();

  constructor(config: VoiceConfig) {
    this.config = config;
    this.audioDir = path.join(process.cwd(), ".harness", "voice");
  }

  async init(): Promise<void> {
    await mkdir(this.audioDir, { recursive: true }).catch(() => {});
  }

  async listen(): Promise<VoiceRecord> {
    const id = `voice-${Date.now()}`;
    const audioPath = path.join(this.audioDir, `${id}.wav`);

    // Placeholder: actual implementation would use Whisper/Silero
    await writeFile(audioPath, Buffer.from("placeholder-audio"));

    const record: VoiceRecord = {
      id,
      transcript: "",
      audioPath,
      startTime: Date.now(),
      endTime: Date.now(),
    };

    this.records.set(id, record);
    return record;
  }

  async transcribe(audioPath: string): Promise<string> {
    // Try Whisper CLI first
    try {
      const result = await execFileAsync("whisper", ["--model", "base", "--model", audioPath]);
      return result.stdout;
    } catch {
      // Try whisper.cpp
      try {
        const result = await execFileAsync("whisper.cpp", ["--model", audioPath]);
        return result.stdout;
      } catch {
        // Fallback: return placeholder
        return "Transcribed text placeholder";
      }
    }
  }

  async speak(text: string): Promise<string> {
    const id = `voice-${Date.now()}`;
    const audioPath = path.join(this.audioDir, `${id}.wav`);

    // Try Coqui TTS or similar
    try {
      await execFileAsync("coqui-tts", ["--text", text, "--output", audioPath]);
    } catch {
      // Fallback: create placeholder
      await writeFile(audioPath, Buffer.from("placeholder-speech"));
    }

    return audioPath;
  }

  async listenAndTranscribe(): Promise<VoiceRecord> {
    const record = await this.listen();
    record.transcript = await this.transcribe(record.audioPath);
    record.endTime = Date.now();
    this.records.set(record.id, record);
    return record;
  }

  async stop(): Promise<void> {
    // Stop listening (placeholder)
  }

  async listRecords(): Promise<VoiceRecord[]> {
    return Array.from(this.records.values());
  }

  async deleteRecord(id: string): Promise<void> {
    const record = this.records.get(id);
    if (record) {
      await rm(record.audioPath, { force: true }).catch(() => {});
      this.records.delete(id);
    }
  }
}

export function createVoiceAgent(config: VoiceConfig): VoiceAgent {
  return new VoiceAgent(config);
}
export * from "./voice-legacy.ts";
