import type { ToolDefinition, ToolOutput } from "../types.ts";

/**
 * Design + Slides — generate self-contained HTML slide decks and visual designs
 * as artifacts (parity with Claude Design / Slides). The model supplies the
 * content; these tools own the layout, theming and (for decks) keyboard
 * navigation, so the output is a single portable HTML file with no CDN deps.
 */

export function escapeHtml(s: string): string {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export type DeckTheme = "dark" | "light" | "midnight" | "editorial";

export interface SlideSpec {
  title?: string;
  subtitle?: string;
  bullets?: string[];
  notes?: string;
}

export interface SlideDeckSpec {
  title: string;
  slides: SlideSpec[];
  theme?: DeckTheme;
}

const DECK_THEMES: Record<DeckTheme, { bg: string; fg: string; accent: string; dim: string }> = {
  dark: { bg: "#0f1115", fg: "#ececf1", accent: "#7c9cff", dim: "#9aa0ad" },
  light: { bg: "#fbfbfd", fg: "#16181d", accent: "#2f6bff", dim: "#6b7280" },
  midnight: { bg: "#07090f", fg: "#e6ecff", accent: "#8b5cf6", dim: "#8691ad" },
  editorial: { bg: "#f6f1e7", fg: "#1c1a17", accent: "#b5451b", dim: "#6f685c" },
};

/** Renders a slide deck spec to one self-contained, keyboard-navigable HTML page. */
export function renderSlideDeckHtml(spec: SlideDeckSpec): string {
  const theme = DECK_THEMES[spec.theme ?? "dark"] ?? DECK_THEMES.dark;
  const slides = spec.slides.length ? spec.slides : [{ title: spec.title }];
  const slidesHtml = slides
    .map((s, i) => {
      const bullets = (s.bullets ?? [])
        .map((b) => `<li>${escapeHtml(b)}</li>`)
        .join("");
      return `<section class="slide" data-i="${i}">
        ${s.title ? `<h2>${escapeHtml(s.title)}</h2>` : ""}
        ${s.subtitle ? `<p class="sub">${escapeHtml(s.subtitle)}</p>` : ""}
        ${bullets ? `<ul>${bullets}</ul>` : ""}
        ${s.notes ? `<aside class="notes">${escapeHtml(s.notes)}</aside>` : ""}
      </section>`;
    })
    .join("\n");

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${escapeHtml(spec.title)}</title>
<style>
  :root{--bg:${theme.bg};--fg:${theme.fg};--accent:${theme.accent};--dim:${theme.dim}}
  *{box-sizing:border-box}html,body{margin:0;height:100%}
  body{background:var(--bg);color:var(--fg);font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
  .deck{height:100vh;display:flex;align-items:center;justify-content:center}
  .slide{display:none;width:min(1000px,92vw);padding:6vh 6vw}
  .slide.active{display:block;animation:fade .25s ease}
  @keyframes fade{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
  h1{font-size:clamp(28px,6vw,64px);margin:0 0 .4em;line-height:1.05}
  h2{font-size:clamp(24px,4.5vw,44px);margin:0 0 .5em;line-height:1.1}
  .sub{color:var(--dim);font-size:clamp(15px,2vw,22px);margin:0 0 1em}
  ul{font-size:clamp(16px,2.4vw,26px);line-height:1.7;padding-left:1.1em}
  li{margin:.2em 0}li::marker{color:var(--accent)}
  .notes{margin-top:2em;padding-top:1em;border-top:1px solid color-mix(in srgb,var(--dim) 40%,transparent);color:var(--dim);font-size:14px;display:none}
  body.notes-on .notes{display:block}
  .bar{position:fixed;left:0;right:0;bottom:0;height:3px;background:color-mix(in srgb,var(--dim) 25%,transparent)}
  .bar>i{display:block;height:100%;background:var(--accent);transition:width .25s}
  .count{position:fixed;bottom:12px;right:16px;color:var(--dim);font-size:13px;font-variant-numeric:tabular-nums}
  .hint{position:fixed;bottom:12px;left:16px;color:var(--dim);font-size:12px}
</style></head>
<body>
  <main class="deck">
    <section class="slide title active"><h1>${escapeHtml(spec.title)}</h1></section>
    ${slidesHtml}
  </main>
  <div class="bar"><i id="bar"></i></div>
  <div class="count"><span id="cur">1</span> / <span id="tot">1</span></div>
  <div class="hint">← → navigate · N notes</div>
<script>
(function(){
  var slides=[].slice.call(document.querySelectorAll('.slide'));
  var i=0;document.getElementById('tot').textContent=slides.length;
  function show(n){i=Math.max(0,Math.min(slides.length-1,n));
    slides.forEach(function(s,k){s.classList.toggle('active',k===i)});
    document.getElementById('cur').textContent=i+1;
    document.getElementById('bar').style.width=((i+1)/slides.length*100)+'%';}
  document.addEventListener('keydown',function(e){
    if(e.key==='ArrowRight'||e.key==='PageDown'||e.key===' ')show(i+1);
    else if(e.key==='ArrowLeft'||e.key==='PageUp')show(i-1);
    else if(e.key==='Home')show(0);else if(e.key==='End')show(slides.length-1);
    else if(e.key==='n'||e.key==='N')document.body.classList.toggle('notes-on');});
  show(0);
})();
</script>
</body></html>`;
}

export type DesignLayout = "poster" | "hero" | "card";

export interface DesignSpec {
  headline: string;
  subhead?: string;
  body?: string;
  layout?: DesignLayout;
  accent?: string;
  bg?: string;
}

/** Renders a single visual design (poster / hero / card) to self-contained HTML. */
export function renderDesignHtml(spec: DesignSpec): string {
  const accent = spec.accent && /^#[0-9a-fA-F]{3,8}$/.test(spec.accent) ? spec.accent : "#6d5efc";
  const bg = spec.bg && /^#[0-9a-fA-F]{3,8}$/.test(spec.bg) ? spec.bg : "#0b0b12";
  const layout = spec.layout ?? "poster";
  const align = layout === "card" ? "flex-start" : "center";
  const maxw = layout === "card" ? "440px" : "900px";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${escapeHtml(spec.headline)}</title>
<style>
  *{box-sizing:border-box}html,body{margin:0;min-height:100%}
  body{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:6vmin;
    background:radial-gradient(1200px 600px at 20% -10%, ${accent}33, transparent), ${bg};
    color:#fff;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
  .wrap{max-width:${maxw};text-align:${layout === "card" ? "left" : "center"};display:flex;
    flex-direction:column;align-items:${align};gap:18px}
  .kicker{display:inline-block;padding:6px 12px;border-radius:999px;font-size:13px;letter-spacing:.08em;
    text-transform:uppercase;background:${accent};color:#0b0b12;font-weight:700}
  h1{font-size:clamp(34px,8vmin,96px);line-height:1.02;margin:0;font-weight:800;letter-spacing:-.02em}
  p.sub{font-size:clamp(16px,3vmin,28px);margin:0;color:#c9cbe0;max-width:38ch}
  p.body{font-size:clamp(14px,2vmin,18px);margin:0;color:#9aa0b8;line-height:1.6;max-width:52ch}
  .rule{height:4px;width:72px;border-radius:4px;background:${accent}}
</style></head>
<body><div class="wrap">
  <span class="kicker">${escapeHtml(layout)}</span>
  <h1>${escapeHtml(spec.headline)}</h1>
  <div class="rule"></div>
  ${spec.subhead ? `<p class="sub">${escapeHtml(spec.subhead)}</p>` : ""}
  ${spec.body ? `<p class="body">${escapeHtml(spec.body)}</p>` : ""}
</div></body></html>`;
}

export const createSlideDeckTool: ToolDefinition<SlideDeckSpec> = {
  name: "create_slide_deck",
  description:
    "Generate a self-contained, keyboard-navigable HTML slide deck as an artifact. Provide a title and an " +
    "array of slides (each with optional title, subtitle, bullets, speaker notes). Arrow keys navigate; N toggles notes.",
  category: "design",
  readOnly: false,
  parameters: {
    type: "object",
    properties: {
      title: { type: "string", description: "Deck title (also the opening slide)." },
      theme: { type: "string", description: "Theme.", enum: ["dark", "light", "midnight", "editorial"] },
      slides: {
        type: "array",
        description: "Ordered slides.",
        items: {
          type: "object",
          properties: {
            title: { type: "string" },
            subtitle: { type: "string" },
            bullets: { type: "array", items: { type: "string" } },
            notes: { type: "string", description: "Speaker notes (hidden until N)." },
          },
        },
      },
    },
    required: ["title", "slides"],
  },
  execute(args, ctx): ToolOutput {
    const html = renderSlideDeckHtml(args);
    const count = (args.slides?.length ?? 0) + 1;
    ctx.emit?.({
      type: "artifact_created",
      artifact: { id: `deck_${Date.now()}`, title: args.title, kind: "html", content: html },
    });
    return {
      content: `Created slide deck "${args.title}" with ${count} slide(s).`,
      metadata: { slideCount: count, theme: args.theme ?? "dark", kind: "slide_deck" },
    };
  },
};

export const createDesignTool: ToolDefinition<DesignSpec> = {
  name: "create_design",
  description:
    "Generate a single visual design (poster / hero / card) as a self-contained HTML artifact. Provide a headline " +
    "and optional subhead, body, layout, and accent/bg hex colors.",
  category: "design",
  readOnly: false,
  parameters: {
    type: "object",
    properties: {
      headline: { type: "string", description: "The main headline." },
      subhead: { type: "string" },
      body: { type: "string" },
      layout: { type: "string", enum: ["poster", "hero", "card"] },
      accent: { type: "string", description: "Accent hex color, e.g. #6d5efc." },
      bg: { type: "string", description: "Background hex color." },
    },
    required: ["headline"],
  },
  execute(args, ctx): ToolOutput {
    const html = renderDesignHtml(args);
    ctx.emit?.({
      type: "artifact_created",
      artifact: { id: `design_${Date.now()}`, title: args.headline, kind: "html", content: html },
    });
    return {
      content: `Created ${args.layout ?? "poster"} design "${args.headline}".`,
      metadata: { layout: args.layout ?? "poster", kind: "design" },
    };
  },
};

export function createDesignTools(): ToolDefinition[] {
  return [createSlideDeckTool as unknown as ToolDefinition, createDesignTool as unknown as ToolDefinition];
}
