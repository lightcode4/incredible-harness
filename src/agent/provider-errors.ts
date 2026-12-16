/**
 * Readable provider errors.
 *
 * Provider 4xx bodies are meant for developers, not for the transcript. The one
 * that bit us: a preset carrying a server-side tool (`openrouter:shell`) was
 * called over `chat/completions`, which cannot express server tools, so the
 * whole turn died with a JSON dump. The message now names the tool and says what
 * to do about it, and the raw body stays available for logs.
 */

export interface ApiErrorDetail {
  status: number;
  /** One sentence a user can act on. */
  summary: string;
  /** Server-side tool the provider refused, when that is the cause. */
  tool?: string;
  /** Concrete next step, when we know one. */
  hint?: string;
  /** Raw provider body, for logs and the debug panel. */
  raw: string;
}

/** `Tool 'openrouter:shell' is not available for the 'chat-completions' API. It is only supported for: responses, anthropic-messages.` */
const SERVER_TOOL_RE =
  /Tool\s+['"]([^'"]+)['"]\s+is not available for the\s+['"]([^'"]+)['"]\s+API\.?\s*(?:It is only supported for:\s*([^."]+))?/i;

const CONTEXT_RE = /context[_ ]length|maximum context|too many tokens|prompt is too long|exceeds the context/i;
const IMAGE_RE = /does not support image|image input|vision.*not supported|multimodal/i;
const KEY_RE = /invalid[_ ]api[_ ]key|incorrect api key|unauthori[sz]ed|authentication/i;
const CREDIT_RE = /insufficient[_ ](quota|credits?)|exceeded your current quota|billing/i;
const MODEL_RE = /model[_ ]not[_ ]found|no such model|does not exist|unknown model/i;

/** Best-effort extraction of the human sentence inside a provider error body. */
function providerMessage(body: string): string {
  const text = (body || "").trim();
  if (!text) return "";
  try {
    const parsed = JSON.parse(text) as {
      error?: { message?: string } | string;
      message?: string;
    };
    if (typeof parsed.error === "string") return parsed.error;
    if (parsed.error && typeof parsed.error.message === "string") return parsed.error.message;
    if (typeof parsed.message === "string") return parsed.message;
  } catch {
    /* not JSON: fall through to the raw text */
  }
  return text;
}

function shorten(text: string, max = 240): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
}

export function describeApiError(status: number, body: string): ApiErrorDetail {
  const raw = (body || "").trim();
  const message = providerMessage(raw);

  const tool = SERVER_TOOL_RE.exec(message) || SERVER_TOOL_RE.exec(raw);
  if (tool) {
    const [, name, api, supported] = tool;
    return {
      status,
      tool: name,
      summary: `“${name}” is a server-side tool, so it only works over ${(supported || "responses")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .join(" or ")} — not ${api}.`,
      hint: `Remove “${name}” from the preset on the provider's site, or point this fallback at a preset that only uses function tools.`,
      raw,
    };
  }

  if (CONTEXT_RE.test(message)) {
    return {
      status,
      summary: "The request is longer than the model's context window.",
      hint: "Trim the conversation, drop attachments, or pick a model with a larger window.",
      raw,
    };
  }
  if (IMAGE_RE.test(message)) {
    return {
      status,
      summary: "This model can't read images, but the turn included one.",
      hint: "Detach the image or switch to a vision model.",
      raw,
    };
  }
  if (status === 401 || status === 403 || KEY_RE.test(message)) {
    return {
      status,
      summary: `The provider rejected the credentials (HTTP ${status}).`,
      hint: "Check the API key for this provider in Settings → Models.",
      raw,
    };
  }
  if (status === 402 || CREDIT_RE.test(message)) {
    return {
      status,
      summary: "The provider account is out of credit or over quota.",
      hint: "Top up the account or switch to another model/provider.",
      raw,
    };
  }
  if (status === 429) {
    return {
      status,
      summary: "The provider is rate limiting this key.",
      hint: "Wait a moment, or raise the limit on the provider's side.",
      raw,
    };
  }
  if (status === 404 || MODEL_RE.test(message)) {
    return {
      status,
      summary: "The provider doesn't recognise that model id.",
      hint: "Re-pick the model — the slug may have been renamed or retired.",
      raw,
    };
  }
  if (status >= 500) {
    return {
      status,
      summary: `The provider failed on its side (HTTP ${status}).`,
      hint: "Retry in a moment; nothing on this machine to fix.",
      raw,
    };
  }

  return {
    status,
    summary: message ? shorten(message) : `The provider returned HTTP ${status} with no message.`,
    raw,
  };
}

/** True when the body is the "server tool on the wrong API" rejection. */
export function isServerToolRejection(status: number, body: string): boolean {
  if (status !== 400 && status !== 422) return false;
  return SERVER_TOOL_RE.test(body || "");
}

/** Error that carries the parsed detail, so callers don't re-parse the message. */
export class ProviderApiError extends Error {
  readonly status: number;
  readonly detail: ApiErrorDetail;

  constructor(status: number, body: string, providerLabel = "provider") {
    const detail = describeApiError(status, body);
    super(`${providerLabel} error (${status}): ${detail.summary}${detail.hint ? ` — ${detail.hint}` : ""}`);
    this.name = "ProviderApiError";
    this.status = status;
    this.detail = detail;
  }
}

/**
 * Whether a failed cloud call is worth retrying on a *different* provider.
 *
 * A preset carrying a server tool, a retired model slug, a dead key or an empty
 * account are all "this target is the wrong target" — the next candidate may
 * well work. Timeouts and 5xx are different: the next provider would probably
 * fail the same way, so the turn should stop instead of walking the chain.
 */
export function shouldTryNextFallback(status: number, body: string): boolean {
  if (isServerToolRejection(status, body)) return true;
  const message = providerMessage(body);
  if (status === 401 || status === 402 || status === 403 || status === 404 || status === 429) return true;
  if (MODEL_RE.test(message) || CREDIT_RE.test(message) || KEY_RE.test(message)) return true;
  return false;
}
