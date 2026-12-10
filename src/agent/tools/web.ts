import { loadHarnessConfig } from "../config.ts";
import type { ImageAttachment, ToolDefinition } from "../types.ts";
import { shareArtifactTool } from "./sharing.ts";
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
  description:
    "Search the web using Tavily, Brave, Exa, SearXNG (configured in Settings -> Services), or free zero-key DuckDuckGo fallback.",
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
    const limit = Math.min(args.maxResults ?? 5, 10);
    const { config } = await loadHarnessConfig(ctx.workspaceDir);
    const engine = (config.searchProvider || process.env.HARNESS_SEARCH_PROVIDER || "duckduckgo").toLowerCase();
    const apiKey =
      config.searchApiKey ||
      (engine === "tavily"
        ? process.env.TAVILY_API_KEY
        : engine === "brave"
          ? process.env.BRAVE_API_KEY
          : engine === "exa"
            ? process.env.EXA_API_KEY
            : "") ||
      "";
    const results: Array<{ title: string; url: string; snippet: string }> = [];

    if (engine === "tavily" && apiKey) {
      const res = await fetch("https://api.tavily.com/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ api_key: apiKey, query: args.query, max_results: limit }),
        signal: ctx.signal,
      });
      if (!res.ok) return { content: `Tavily search failed (${res.status})`, isError: true };
      const data = (await res.json()) as { results?: Array<{ title?: string; url?: string; content?: string }> };
      for (const r of data.results ?? []) {
        if (r.title && r.url) results.push({ title: r.title, url: r.url, snippet: r.content ?? "" });
      }
    } else if (engine === "brave" && apiKey) {
      const res = await fetch(
        `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(args.query)}&count=${limit}`,
        { headers: { "X-Subscription-Token": apiKey, Accept: "application/json" }, signal: ctx.signal },
      );
      if (!res.ok) return { content: `Brave Search failed (${res.status})`, isError: true };
      const data = (await res.json()) as { web?: { results?: Array<{ title?: string; url?: string; description?: string }> } };
      for (const r of data.web?.results ?? []) {
        if (r.title && r.url) results.push({ title: r.title, url: r.url, snippet: r.description ?? "" });
      }
    } else if (engine === "exa" && apiKey) {
      const res = await fetch("https://api.exa.ai/search", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": apiKey },
        body: JSON.stringify({ query: args.query, numResults: limit, contents: { text: { maxCharacters: 300 } } }),
        signal: ctx.signal,
      });
      if (!res.ok) return { content: `Exa search failed (${res.status})`, isError: true };
      const data = (await res.json()) as { results?: Array<{ title?: string; url?: string; text?: string }> };
      for (const r of data.results ?? []) {
        if (r.url) results.push({ title: r.title || r.url, url: r.url, snippet: r.text ?? "" });
      }
    } else if (engine === "searxng" && (config.searxngUrl || process.env.SEARXNG_URL)) {
      const base = (config.searxngUrl || process.env.SEARXNG_URL || "").replace(/\/+$/, "");
      const res = await fetch(`${base}/search?q=${encodeURIComponent(args.query)}&format=json`, {
        signal: ctx.signal,
      });
      if (!res.ok) return { content: `SearXNG search failed (${res.status})`, isError: true };
      const data = (await res.json()) as { results?: Array<{ title?: string; url?: string; content?: string }> };
      for (const r of (data.results ?? []).slice(0, limit)) {
        if (r.title && r.url) results.push({ title: r.title, url: r.url, snippet: r.content ?? "" });
      }
    } else {
      // Zero-key DuckDuckGo fallback
      const endpoint = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(args.query)}`;
      const res = await fetch(endpoint, {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; my-harness/0.6)" },
        signal: ctx.signal,
      });
      if (!res.ok) {
        return { content: `Web search failed (HTTP ${res.status})`, isError: true };
      }
      const html = await res.text();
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
    }

    if (results.length === 0) {
      return { content: `No web results found for "${args.query}" (via ${engine}).` };
    }
    return {
      content:
        `Search results via ${engine}:\n\n` +
        results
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
        enum: [
          "html",
          "svg",
          "markdown",
          "code",
          "doc",
          "slides",
          "sheet",
          "design",
          "whiteboard",
          "tasks",
          "dashboard",
          "motion",
          "design-system",
        ],
        description: "Artifact render type.",
      },
      language: { type: "string", description: "Code language when kind='code'." },
      content: { type: "string", description: "Full artifact content (standalone HTML/SVG/Markdown/code)." },
    },
    required: ["title", "kind", "content"],
  },
  execute(args, ctx) {
    ctx.emit?.({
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

export interface DeepResearchHit {
  title: string;
  url: string;
  snippet: string;
  query: string;
}

export interface DeepResearchReport {
  topic: string;
  queries: string[];
  sources: DeepResearchHit[];
  markdown: string;
}

/**
 * Multi-helper parallel Deep Research: runs complementary search angles concurrently,
 * deduplicates sources by URL, and synthesizes a structured report with numbered citations.
 */
export async function runDeepResearch(
  topic: string,
  opts?: {
    subQueries?: string[];
    maxResultsPerQuery?: number;
    workspaceDir?: string;
    signal?: AbortSignal;
    searchRunner?: (query: string, limit: number) => Promise<Array<{ title: string; url: string; snippet: string }>>;
  },
): Promise<DeepResearchReport> {
  const cleanTopic = topic.trim();
  const queries =
    opts?.subQueries?.filter((q) => q.trim()).slice(0, 6) ?? [
      cleanTopic,
      `${cleanTopic} architecture benchmarks trade-offs`,
      `${cleanTopic} latest best practices documentation`,
    ];
  const limit = Math.max(1, Math.min(opts?.maxResultsPerQuery ?? 4, 8));

  const runner =
    opts?.searchRunner ??
    (async (q: string, lim: number) => {
      const res = await webSearchTool.execute(
        { query: q, maxResults: lim },
        {
          workspaceDir: opts?.workspaceDir ?? process.cwd(),
          sessionId: "deep-research",
          depth: 0,
          signal: opts?.signal,
          emit: () => {},
        },
      );
      const out = typeof res === "string" ? { content: res, metadata: undefined } : res;
      const rawResults = (out.metadata?.results as Array<{ title?: string; url?: string; snippet?: string }>) ?? [];
      if (rawResults.length > 0) {
        return rawResults.map((r) => ({
          title: String(r.title ?? q),
          url: String(r.url ?? ""),
          snippet: String(r.snippet ?? ""),
        }));
      }
      // Fallback: parse numbered markdown lines from tool content
      const hits: Array<{ title: string; url: string; snippet: string }> = [];
      for (const m of out.content.matchAll(/\d+\.\s+\*\*(.+?)\*\*\s*(?:—|-)\s*(https?:\/\/\S+)\s*\n\s*(.+)/g)) {
        hits.push({ title: m[1]!, url: m[2]!, snippet: m[3]! });
      }
      return hits;
    });

  const perQuery = await Promise.all(
    queries.map(async (q) => {
      try {
        const hits = await runner(q, limit);
        return { query: q, hits };
      } catch {
        return { query: q, hits: [] as Array<{ title: string; url: string; snippet: string }> };
      }
    }),
  );

  const seenUrls = new Set<string>();
  const sources: DeepResearchHit[] = [];
  const sections: string[] = [`# Deep Research: ${cleanTopic}`, ""];

  for (const { query, hits } of perQuery) {
    sections.push(`## Angle: ${query}`);
    if (hits.length === 0) {
      sections.push("- (No results returned for this angle)");
    }
    for (const h of hits) {
      const normUrl = h.url.trim().replace(/\/+$/, "");
      let citeIdx: number;
      if (normUrl && seenUrls.has(normUrl)) {
        citeIdx = sources.findIndex((s) => s.url.trim().replace(/\/+$/, "") === normUrl) + 1;
      } else {
        if (normUrl) seenUrls.add(normUrl);
        sources.push({ title: h.title, url: h.url, snippet: h.snippet, query });
        citeIdx = sources.length;
      }
      sections.push(`- **${h.title}** [${citeIdx}]: ${h.snippet}`);
    }
    sections.push("");
  }

  if (sources.length > 0) {
    sections.push("## Sources");
    sources.forEach((s, i) => {
      sections.push(`[${i + 1}] ${s.title} — ${s.url}`);
    });
  }

  return {
    topic: cleanTopic,
    queries,
    sources,
    markdown: sections.join("\n"),
  };
}

export const deepResearchTool: ToolDefinition<{
  topic: string;
  subQueries?: string[];
  maxResultsPerQuery?: number;
}> = {
  name: "deep_research",
  description:
    "Run parallel multi-angle web research on a topic, deduplicate sources, and synthesize a structured report with numbered citations.",
  readOnly: true,
  timeoutMs: 45_000,
  parameters: {
    type: "object",
    properties: {
      topic: { type: "string", description: "Main research question or topic." },
      subQueries: {
        type: "array",
        items: { type: "string" },
        description: "Optional 2-6 focused sub-queries to run in parallel (auto-generated if omitted).",
      },
      maxResultsPerQuery: { type: "integer", description: "Max results per sub-query (default 4)." },
    },
    required: ["topic"],
  },
  async execute(args, ctx) {
    const report = await runDeepResearch(args.topic, {
      subQueries: args.subQueries,
      maxResultsPerQuery: args.maxResultsPerQuery,
      workspaceDir: ctx.workspaceDir,
      signal: ctx.signal,
    });
    return {
      content: report.markdown,
      metadata: {
        queryCount: report.queries.length,
        sourceCount: report.sources.length,
        sources: report.sources,
      },
    };
  },
};

export function createClaudeAppTools(): ToolDefinition[] {
  return [
    fetchUrlTool as ToolDefinition,
    webSearchTool as ToolDefinition,
    deepResearchTool as ToolDefinition,
    createArtifactTool as ToolDefinition,
    shareArtifactTool as ToolDefinition,
  ];
}
