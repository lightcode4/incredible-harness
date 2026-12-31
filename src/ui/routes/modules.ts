import type { IncomingMessage, ServerResponse } from "node:http";
import type { ModuleServices } from "../module-services.ts";
import { isModuleName, publicModuleSettings } from "../module-settings.ts";

/**
 * HTTP surface of the seven modules (`/api/modules/*`): billing, cloud inference,
 * OpenAI API, sync, file jail, native sandbox, computer access.
 * The whole prefix is admin-only in rbac.ts.
 */
export interface ModuleRouteDeps {
  services: ModuleServices;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: <T>(req: IncomingMessage) => Promise<T>;
}

const need = (value: unknown, message: string): string => {
  if (typeof value !== "string" || !value.trim()) throw new Error(message);
  return value;
};

export async function handleModuleRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: ModuleRouteDeps,
): Promise<boolean> {
  if (url.pathname !== "/api/modules" && !url.pathname.startsWith("/api/modules/")) return false;
  const { sendJson } = deps;
  // Leaving the page stops whatever it asked for: a cloud call, a recording, a sandbox run.
  const gone = new AbortController();
  res.once("close", () => gone.abort());
  try {
    const result = await dispatch(req, res, url, deps, gone.signal);
    if (result !== HANDLED) sendJson(res, result === undefined ? 404 : 200, result ?? { error: "Not found" });
  } catch (error) {
    if (gone.signal.aborted) return true;
    const message = error instanceof Error ? error.message : String(error);
    if (res.headersSent) res.end(`data: ${JSON.stringify({ type: "error", error: message })}\n\n`);
    else sendJson(res, 400, { error: message });
  }
  return true;
}

const HANDLED = Symbol("handled");

async function dispatch(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  { services, readJsonBody }: ModuleRouteDeps,
  signal: AbortSignal,
): Promise<unknown> {
  const route = `${req.method} ${url.pathname.slice("/api/modules".length) || "/"}`;
  const body = async (): Promise<Record<string, unknown>> => {
    const value = await readJsonBody<unknown>(req);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  };

  switch (route) {
    case "GET /":
      return { settings: publicModuleSettings(services.getSettings()), platform: process.platform };
    case "POST /settings": {
      const { module, settings } = await body();
      if (!isModuleName(module)) throw new Error("Unknown module.");
      if (!settings || typeof settings !== "object") throw new Error("settings is required.");
      await services.updateSettings(module, settings as Record<string, unknown>);
      return { ok: true, settings: publicModuleSettings(services.getSettings())[module] };
    }

    case "GET /billing":
      return { enabled: Boolean(services.billing), status: (await services.billing?.getStatus()) ?? null };
    case "POST /billing/report": {
      if (!services.billing) throw new Error("Billing is turned off.");
      return { ok: true, ...(await services.billing.sendBillingReport()) };
    }

    case "GET /cloud": {
      const { cloud } = services;
      return {
        enabled: Boolean(cloud),
        localUp: cloud ? await cloud.isLocalAvailable() : null,
        next: cloud ? await cloud.selectProvider() : null,
        history: cloud?.getUsageHistory() ?? [],
      };
    }
    case "POST /cloud/run": {
      if (!services.cloud) throw new Error("Cloud inference is turned off.");
      const { prompt } = await body();
      const { response, ...where } = await services.cloud.executeHybrid(need(prompt, "Enter a prompt."), [], signal);
      return { ok: true, text: response.content, usage: response.usage, ...where };
    }

    case "GET /openai/models":
      await services.assertReachable(new URL(services.openai.endpoint));
      return { models: await services.openai.listModels() };
    case "POST /openai/chat": {
      const { prompt } = await body();
      const text = need(prompt, "Enter a prompt.");
      await services.assertReachable(new URL(services.openai.endpoint));
      const stream = services.openai.chatStream([{ role: "user", content: text }], [], signal);
      // Wait for the first part before promising a stream, so that errors get a proper status.
      let step = await stream.next();
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" });
      while (!step.done) {
        if (step.value.type === "text_delta") res.write(`data: ${JSON.stringify(step.value)}\n\n`);
        step = await stream.next();
      }
      await services.recordUsage(step.value.usage, "openai-api", services.getSettings().openai.model ?? "");
      res.end(`data: ${JSON.stringify({ type: "done", usage: step.value.usage })}\n\n`);
      return HANDLED;
    }
    case "POST /openai/complete": {
      const { prompt } = await body();
      await services.assertReachable(new URL(services.openai.endpoint));
      const result = await services.openai.completions(need(prompt, "Enter a prompt."), signal);
      await services.recordUsage(result.usage, "openai-api", services.getSettings().openai.model ?? "");
      return { ok: true, ...result };
    }
    case "POST /openai/embeddings": {
      const { input } = await body();
      const texts = (Array.isArray(input) ? input : [input]).map((t) => need(t, "Enter a text."));
      await services.assertReachable(new URL(services.openai.endpoint));
      const result = await services.openai.embeddings(texts, signal);
      await services.recordUsage(result.usage, "openai-api", result.model);
      return { ok: true, ...result };
    }

    case "GET /sync":
      return services.syncStatus();
    case "POST /sync/now": {
      if (!services.sync) throw new Error("Sync is not running. Turn it on and check its settings.");
      return { ok: true, report: await services.sync.sync() };
    }
    case "POST /sync/resolve": {
      if (!services.sync) throw new Error("Sync is not running.");
      const { id, keep } = await body();
      if (keep !== "local" && keep !== "remote") throw new Error("keep must be local or remote.");
      return { ok: true, report: await services.sync.resolveConflict(need(id, "id is required."), keep) };
    }
    case "POST /sync/hub/start": {
      const { port, lan } = await body();
      const wanted = port === undefined || port === "" ? undefined : Number(port);
      if (wanted !== undefined && !(Number.isInteger(wanted) && wanted >= 0 && wanted <= 65_535)) {
        throw new Error("The port must be a number from 0 to 65535.");
      }
      const hub = await services.startHub({ port: wanted, lan: lan === true });
      return { ok: true, url: hub.url, lanUrls: hub.lanUrls, key: hub.token };
    }
    case "POST /sync/hub/stop":
      await services.stopHub();
      return { ok: true };

    case "GET /jails": {
      const ids = await services.listJails();
      const jails = await Promise.all(
        ids.map(async (id) => {
          const jail = services.jail(id);
          const [usedBytes, usedFiles] = await Promise.all([jail.getUsedBytes(), jail.getUsedFiles()]);
          return { id, path: jail.jailPath, usedBytes, usedFiles, maxBytes: jail.maxSizeBytes, maxFiles: jail.maxFileCount };
        }),
      );
      return { jails };
    }
    case "POST /jails": {
      const id = need((await body()).id, "Enter a name.");
      if ((await services.listJails()).includes(id)) throw new Error(`A jail named "${id}" already exists.`);
      return { ok: true, id, path: await services.jail(id).create() };
    }

    case "GET /sandbox":
      return {
        enabled: Boolean(services.sandbox),
        probe: await services.sandboxProbe(url.searchParams.get("refresh") === "1"),
        running: services.sandbox?.getProcessList() ?? [],
      };
    case "POST /sandbox/run": {
      const { command, jail } = await body();
      return {
        ok: true,
        result: await services.runInSandbox(need(command, "Enter a command."), need(jail, "Choose a jail."), signal),
      };
    }
    case "POST /sandbox/stop":
      return { ok: services.sandbox?.unsandboxProcess(need((await body()).id, "id is required.")) ?? false };

    case "GET /computer":
      return { enabled: Boolean(services.computer), info: await services.computerInfo() };
    case "POST /computer/screenshot": {
      const image = await requireComputer(services).captureScreen({ delayMs: Number((await body()).delayMs) || 0 });
      return { ok: true, mimeType: image.mimeType, dataBase64: image.dataBase64 };
    }
    case "POST /computer/record": {
      const wav = await requireComputer(services).captureAudio(Number((await body()).durationMs) || 5_000);
      return { ok: true, mimeType: "audio/wav", dataBase64: wav.toString("base64") };
    }
    case "POST /computer/play": {
      const audio = need((await body()).dataBase64, "Choose a WAV file.");
      await requireComputer(services).playAudio(Buffer.from(audio, "base64"));
      return { ok: true };
    }
    case "POST /computer/run": {
      const { command, args } = await body();
      const list = Array.isArray(args) ? args : [];
      if (!list.every((a): a is string => typeof a === "string")) throw new Error("args must be a list of texts.");
      return { ok: true, result: await requireComputer(services).executeSystemCommand(need(command, "Enter a command."), list) };
    }
  }

  // /jails/<id>, /jails/<id>/files, /jails/<id>/file?path=…
  const match = /^\/api\/modules\/jails\/([^/]+)(?:\/(files|file))?$/.exec(url.pathname);
  if (match) {
    const id = decodeURIComponent(match[1]!);
    if (!match[2] && req.method === "DELETE") {
      await services.destroyJail(id);
      return { ok: true };
    }
    const jail = await services.existingJail(id);
    if (match[2] === "files" && req.method === "GET") return { files: await jail.listFiles() };
    if (match[2] === "file") {
      const file = need(url.searchParams.get("path"), "path is required.");
      if (req.method === "GET") {
        const data = await jail.readFile(file);
        const text = new TextDecoder("utf-8", { fatal: true });
        try {
          return { path: file, sizeBytes: data.byteLength, content: text.decode(data) };
        } catch {
          return { path: file, sizeBytes: data.byteLength, content: null, dataBase64: data.toString("base64") };
        }
      }
      if (req.method === "PUT") {
        const { content, dataBase64 } = await body();
        if (typeof content !== "string" && typeof dataBase64 !== "string") throw new Error("content is required.");
        const data = typeof content === "string" ? content : Buffer.from(dataBase64 as string, "base64");
        return { ok: true, file: await jail.writeFile(file, data) };
      }
      if (req.method === "DELETE") {
        await jail.deleteFile(file);
        return { ok: true };
      }
    }
  }
  return undefined;
}

function requireComputer(services: ModuleServices): NonNullable<ModuleServices["computer"]> {
  if (!services.computer) throw new Error("Computer access is turned off.");
  return services.computer;
}
