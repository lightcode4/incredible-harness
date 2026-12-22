import { ProviderKeyStore } from "../providers/registry.ts";
import type { ToolDefinition } from "../types.ts";

export interface DevPulseItem {
  source: "xai-live" | "github-issues" | "hackernews" | "npm";
  title: string;
  url?: string;
  snippet?: string;
  date?: string;
}

/**
 * Live Dev-Pulse Search Tool:
 * Queries real-time developer signals in parallel to diagnose library outages,
 * recent regressions, breaking API changes, and community workarounds:
 *   1. xAI Grok Live Search (X + Web) when an xAI API key is configured
 *   2. GitHub Issues / Releases search (zero-key public API)
 *   3. Hacker News Algolia Live Search (zero-key real-time tech discussions)
 *   4. Optional npm registry latest-version check when `packageName` is provided
 */
export const devPulseTool: ToolDefinition<{
  query: string;
  packageName?: string;
  repo?: string;
  limit?: number;
}> = {
  name: "dev_pulse",
  category: "research",
  description:
    "Check live developer pulse for recent library outages, breaking API changes, GitHub issues, Hacker News discussions, npm releases, and (when xAI key is set) real-time X/Twitter developer reports.",
  readOnly: true,
  timeoutMs: 25_000,
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Error message, library name, or topic (e.g. 'Next.js 16 hydration bug', 'Stripe API outage')." },
      packageName: { type: "string", description: "Optional npm package name to check latest release & publish date." },
      repo: { type: "string", description: "Optional GitHub owner/repo to scope issue search (e.g. 'vercel/next.js')." },
      limit: { type: "integer", description: "Max items per source (default 4, max 8)." },
    },
    required: ["query"],
  },
  async execute(args, ctx) {
    const limit = Math.max(1, Math.min(args.limit ?? 4, 8));
    const items: DevPulseItem[] = [];
    const savedKeys = await new ProviderKeyStore().readAll().catch(() => ({} as Record<string, { apiKey?: string }>));
    const xaiKey = process.env.XAI_API_KEY || savedKeys.xai?.apiKey || "";

    const tasks: Array<Promise<void>> = [];

    // 1. xAI Grok Live Search (real-time X + Web pulse)
    if (xaiKey) {
      tasks.push(
        (async () => {
          try {
            const res = await fetch("https://api.x.ai/v1/chat/completions", {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${xaiKey}` },
              body: JSON.stringify({
                model: "grok-3-mini",
                search_parameters: { mode: "on", max_search_results: limit },
                messages: [
                  {
                    role: "user",
                    content: `Summarize the most recent developer reports, outages, or workarounds on X and the web for: ${args.query}. Keep it to 4 concise bullet points with dates.`,
                  },
                ],
              }),
              signal: ctx.signal,
            });
            if (res.ok) {
              const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
              const txt = data.choices?.[0]?.message?.content?.trim();
              if (txt) {
                items.push({ source: "xai-live", title: "xAI Grok Live X + Web Pulse", snippet: txt });
              }
            }
          } catch {
            // non-fatal
          }
        })(),
      );
    }

    // 2. GitHub Issues Search (zero-key public API)
    tasks.push(
      (async () => {
        try {
          const q = args.repo ? `repo:${args.repo} ${args.query}` : args.query;
          const res = await fetch(
            `https://api.github.com/search/issues?q=${encodeURIComponent(q)}&sort=updated&order=desc&per_page=${limit}`,
            {
              headers: { "User-Agent": "LightCode4/2026.12.21", Accept: "application/vnd.github+json" },
              signal: ctx.signal,
            },
          );
          if (res.ok) {
            const data = (await res.json()) as {
              items?: Array<{ title?: string; html_url?: string; state?: string; updated_at?: string; body?: string }>;
            };
            for (const it of (data.items ?? []).slice(0, limit)) {
              items.push({
                source: "github-issues",
                title: `[${it.state || "open"}] ${it.title || "Issue"}`,
                url: it.html_url,
                date: it.updated_at?.slice(0, 10),
                snippet: (it.body || "").replace(/\s+/g, " ").slice(0, 180),
              });
            }
          }
        } catch {
          // non-fatal
        }
      })(),
    );

    // 3. Hacker News Algolia Live Search (zero-key)
    tasks.push(
      (async () => {
        try {
          const res = await fetch(
            `https://hn.algolia.com/api/v1/search_by_date?query=${encodeURIComponent(args.query)}&tags=story&hitsPerPage=${limit}`,
            { signal: ctx.signal },
          );
          if (res.ok) {
            const data = (await res.json()) as {
              hits?: Array<{ title?: string; url?: string; objectID?: string; created_at?: string; points?: number }>;
            };
            for (const h of (data.hits ?? []).slice(0, limit)) {
              items.push({
                source: "hackernews",
                title: `${h.title || "HN Story"}${h.points ? ` (${h.points} pts)` : ""}`,
                url: h.url || (h.objectID ? `https://news.ycombinator.com/item?id=${h.objectID}` : undefined),
                date: h.created_at?.slice(0, 10),
              });
            }
          }
        } catch {
          // non-fatal
        }
      })(),
    );

    // 4. Optional npm registry latest version check
    if (args.packageName?.trim()) {
      const pkg = args.packageName.trim();
      tasks.push(
        (async () => {
          try {
            const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(pkg)}/latest`, { signal: ctx.signal });
            if (res.ok) {
              const data = (await res.json()) as { name?: string; version?: string; description?: string; deprecated?: string };
              items.push({
                source: "npm",
                title: `npm ${data.name || pkg}@${data.version || "unknown"}${data.deprecated ? " [DEPRECATED]" : ""}`,
                url: `https://www.npmjs.com/package/${encodeURIComponent(pkg)}`,
                snippet: data.deprecated || data.description || "",
              });
            }
          } catch {
            // non-fatal
          }
        })(),
      );
    }

    await Promise.all(tasks);
    if (!items.length) {
      return { content: `No live developer pulse results found for "${args.query}".` };
    }

    const lines = [`Live Dev-Pulse for "${args.query}" (${items.length} signals):`, ""];
    for (const it of items) {
      lines.push(`- **[${it.source}]** ${it.title}${it.date ? ` (${it.date})` : ""}${it.url ? ` — ${it.url}` : ""}`);
      if (it.snippet) lines.push(`  ${it.snippet}`);
    }
    return { content: lines.join("\n"), metadata: { items } };
  },
};
