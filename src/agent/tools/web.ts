import type { ImageAttachment, ToolDefinition } from "../types.ts";
import { extractPdfPages } from "./pdf.ts";

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

export const fetchUrlTool: ToolDefinition<{ url: string; maxChars?: number }> = {
  name: "fetch_url",
  description: "Fetch a web page or JSON endpoint over HTTP/HTTPS and return readable text.",
  readOnly: true,
  timeoutMs: 15_000,
  parameters: {
    type: "object",
    properties: {
      url: { type: "string", description: "Full http:// or https:// URL to fetch." },
      maxChars: { type: "integer", description: "Max characters to return (default 8000)." },
    },
    required: ["url"],
  },
  async execute(args, ctx) {
    let parsed: URL;
    try {
      parsed = new URL(args.url);
    } catch {
      return { content: `Invalid URL: "${args.url}"`, isError: true };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { content: "Only http:// and https:// URLs are allowed.", isError: true };
    }

    const res = await fetch(parsed.toString(), {
      headers: { "User-Agent": "my-harness/0.3 (+local-agent)" },
      signal: ctx.signal,
    });
    if (!res.ok) {
      return { content: `HTTP ${res.status} ${res.statusText} fetching ${args.url}`, isError: true };
    }
    const contentType = res.headers.get("content-type") ?? "";
    const limit = Math.min(args.maxChars ?? 8000, 32_000);
    if (contentType.toLowerCase().includes("pdf") || parsed.pathname.toLowerCase().endsWith(".pdf")) {
      const buf = Buffer.from(await res.arrayBuffer());
      const pdf = await extractPdfPages(buf);
      const textOut =
        pdf.text.slice(0, limit) + (pdf.text.length > limit ? "\n... [truncated]" : "");
      const att: ImageAttachment | undefined =
        buf.byteLength <= 10 * 1024 * 1024
          ? {
              kind: "pdf",
              mimeType: "application/pdf",
              dataBase64: pdf.base64,
              textContent: textOut,
              name: parsed.pathname.split("/").pop() || "remote.pdf",
            }
          : undefined;
      return {
        content: `PDF (${pdf.pageCount} page(s)) from ${args.url}:\n\n${textOut}`,
        metadata: { status: res.status, contentType, pageCount: pdf.pageCount, attachment: att },
      };
    }
    const raw = await res.text();
    const cleaned = contentType.includes("html") ? stripHtml(raw) : raw;
    return {
      content: cleaned.slice(0, limit) + (cleaned.length > limit ? "\n... [truncated]" : ""),
      metadata: { status: res.status, contentType },
    };
  },
};

export const webSearchTool: ToolDefinition<{ query: string; maxResults?: number }> = {
  name: "web_search",
  description: "Search the web (zero-key DuckDuckGo HTML search) and return top titles, URLs, and snippets.",
  readOnly: true,
  timeoutMs: 15_000,
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Search query." },
      maxResults: { type: "integer", description: "Max search results (default 5)." },
    },
    required: ["query"],
  },
  async execute(args, ctx) {
    const endpoint = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(args.query)}`;
    const res = await fetch(endpoint, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; my-harness/0.3)" },
      signal: ctx.signal,
    });
    if (!res.ok) {
      return { content: `Web search failed (HTTP ${res.status})`, isError: true };
    }
    const html = await res.text();
    const limit = Math.min(args.maxResults ?? 5, 10);
    const results: Array<{ title: string; url: string; snippet: string }> = [];

    const linkRe = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    const snipRe = /<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>|<div[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/div>/gi;

    const links = Array.from(html.matchAll(linkRe));
    const snips = Array.from(html.matchAll(snipRe));

    for (let i = 0; i < Math.min(links.length, limit); i++) {
      let href = links[i]?.[1] ?? "";
      const uddg = href.match(/[?&]uddg=([^&]+)/);
      if (uddg?.[1]) href = decodeURIComponent(uddg[1]);
      const title = stripHtml(links[i]?.[2] ?? "");
      const snippet = stripHtml(snips[i]?.[1] ?? snips[i]?.[2] ?? "");
      if (title && href) results.push({ title, url: href, snippet });
    }

    if (results.length === 0) {
      return { content: `No web results found for "${args.query}".` };
    }
    return {
      content: results
        .map((r, idx) => `${idx + 1}. **${r.title}**\n   ${r.url}\n   ${r.snippet}`)
        .join("\n\n"),
    };
  },
};

export const createArtifactTool: ToolDefinition<{
  title: string;
  kind: "html" | "svg" | "markdown" | "code";
  language?: string;
  content: string;
}> = {
  name: "create_artifact",
  description:
    "Create a live interactive Artifact (HTML/JS app, SVG diagram, Markdown document, or code snippet) displayed side-by-side in the UI.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      title: { type: "string", description: "Short title for the artifact." },
      kind: {
        type: "string",
        enum: ["html", "svg", "markdown", "code"],
        description: "Artifact render type.",
      },
      language: { type: "string", description: "Code language when kind='code'." },
      content: { type: "string", description: "Full artifact content (standalone HTML/SVG/Markdown/code)." },
    },
    required: ["title", "kind", "content"],
  },
  execute(args, ctx) {
    ctx.emit({
      type: "artifact_created",
      artifact: {
        id: `art_${Date.now()}`,
        title: args.title,
        kind: args.kind,
        language: args.language,
        content: args.content,
      },
    });
    return {
      content: `Published live ${args.kind} artifact "${args.title}" (${args.content.length} chars).`,
      metadata: { artifact: args },
    };
  },
};

export function createClaudeAppTools(): ToolDefinition[] {
  return [
    fetchUrlTool as ToolDefinition,
    webSearchTool as ToolDefinition,
    createArtifactTool as ToolDefinition,
  ];
}
