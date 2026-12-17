/**
 * Cursor themes for the computer-use overlay.
 *
 * The OS pointer is invisible to a screen recording and gives no feedback while
 * an agent drives the machine, so the overlay draws its own cursor at true
 * pointer size (24–32 CSS px, matching the system arrow) and flashes on click.
 *
 * Each theme is a self-contained SVG so the overlay page needs no assets. The
 * glow is a real SVG filter rather than a box-shadow so it survives scaling and
 * looks the same on a Retina display.
 */

export interface CursorTheme {
  id: string;
  label: string;
  /** True pointer size in CSS pixels — the system arrow is 24–28. */
  size: number;
  /** Hotspot within the SVG, as a fraction of size. Arrow tips sit near 0,0. */
  hotspot: { x: number; y: number };
  /** Click flash colour. */
  glow: string;
  svg: string;
}

const GLOW_FILTER = (id: string, color: string) => `
  <filter id="${id}" x="-60%" y="-60%" width="220%" height="220%">
    <feGaussianBlur stdDeviation="2.2" result="blur"/>
    <feFlood flood-color="${color}" flood-opacity="0.95" result="color"/>
    <feComposite in="color" in2="blur" operator="in" result="glow"/>
    <feMerge>
      <feMergeNode in="glow"/>
      <feMergeNode in="glow"/>
      <feMergeNode in="SourceGraphic"/>
    </feMerge>
  </filter>`;

function arrowBody(fill: string, stroke: string): string {
  return `<path d="M4 2 L4 26 L10.2 20 L14.6 29 L19 27 L14.6 18 L22 18 Z"
    fill="${fill}" stroke="${stroke}" stroke-width="1.6" stroke-linejoin="round"/>`;
}


/** One mascot pointer: tinted arrow body, mascot ink outline, signature mark. */
interface MascotPointer {
  id: string;
  label: string;
  size: number;
  /** Arrow body fill. */
  fill: string;
  /** Outline / ink colour shared with the mascot's palette. */
  ink: string;
  /** Secondary fill for the signature mark. */
  mark: string;
  /** Glow and click-ring colour. */
  glow: string;
}

/** The 1–2 extra shapes that identify which mascot a pointer belongs to. */
const SIGNATURES: Record<string, string> = {
  sunny: `<circle cx="25.4" cy="6.6" r="2.1" fill="#e8946a" stroke="#5b4115" stroke-width="1"/>`,
  lumen: `<path d="M25 4.4 l1.1 2.8 2.8 1.1 -2.8 1.1 -1.1 2.8 -1.1-2.8 -2.8-1.1 2.8-1.1 z"
    fill="#fff6cc" stroke="#5c4314" stroke-width=".9" stroke-linejoin="round"/>`,
  nova: `<path d="M25.2 3.4 l1.5 3.6 3.6 1.5 -3.6 1.5 -1.5 3.6 -1.5-3.6 -3.6-1.5 3.6-1.5 z"
    fill="#ffe999" stroke="#5a3e10" stroke-width=".9" stroke-linejoin="round"/>`,
  byte: `<rect x="22.4" y="4.2" width="7" height="4.6" rx="1.1" fill="#0d1924" stroke="#1e2633" stroke-width="1"/>
    <circle cx="24.4" cy="6.5" r=".9" fill="#34d399"/>`,
  luna: `<path d="M26.6 3.6 a4.4 4.4 0 1 0 2.6 6.4 a3.5 3.5 0 1 1 -2.6-6.4 z"
    fill="#dce6ff" stroke="#3b4a75" stroke-width=".9" stroke-linejoin="round"/>`,
  comet: `<path d="M30 3.2 l-5.6 2.4 M30.2 6.4 l-4.4 1.9 M29.2 9.4 l-3 1.3"
    stroke="#6b4f12" stroke-width="1.3" stroke-linecap="round" fill="none"/>
    <circle cx="25.4" cy="5.6" r="1.5" fill="#ffffff" stroke="#6b4f12" stroke-width=".8"/>`,
  lux: `<circle cx="26" cy="6" r="1.5" fill="#dfbd69"/>`,
};

/**
 * Build the pointer for a mascot. `hotspot` is the arrow tip, so it stays at
 * (0.12, 0.07) of the box exactly like the system cursor.
 */
function mascotPointer(m: MascotPointer): CursorTheme {
  // Keys are mascot names, ids are `mascot-<name>`.
  const sig = SIGNATURES[m.id.replace(/^mascot-/, "")] ?? "";
  return {
    id: m.id,
    label: m.label,
    size: m.size,
    hotspot: { x: 0.12, y: 0.07 },
    glow: m.glow,
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
      <defs>${GLOW_FILTER("g", m.glow)}</defs>
      <g filter="url(#g)">
        ${arrowBody(m.fill, m.ink)}
        <circle cx="12.4" cy="13.6" r="1.15" fill="${m.ink}"/>
        ${sig}
      </g>
    </svg>`,
  };
}

const MASCOT_POINTERS: MascotPointer[] = [
  { id: "mascot-lux", label: "Lux pointer", size: 28, fill: "#f3e2b4", ink: "#3a2f18", mark: "#dfbd69", glow: "#dfbd69" },
  { id: "mascot-sunny", label: "Sunny pointer", size: 28, fill: "#f0d895", ink: "#5b4115", mark: "#c99a3e", glow: "#e8c46a" },
  { id: "mascot-lumen", label: "Lumen pointer", size: 28, fill: "#fbe6a8", ink: "#5c4314", mark: "#fff6cc", glow: "#f4d06f" },
  { id: "mascot-nova", label: "Nova pointer", size: 30, fill: "#f9dd8b", ink: "#5a3e10", mark: "#ffe999", glow: "#f5cd5b" },
  { id: "mascot-byte", label: "Byte pointer", size: 28, fill: "#d3dae5", ink: "#1e2633", mark: "#34d399", glow: "#34d399" },
  { id: "mascot-luna", label: "Luna pointer", size: 28, fill: "#eaf0ff", ink: "#3b4a75", mark: "#dce6ff", glow: "#c4d6ff" },
  { id: "mascot-comet", label: "Comet pointer", size: 30, fill: "#fde68a", ink: "#6b4f12", mark: "#ffffff", glow: "#fde68a" },
];

export const CURSOR_THEMES: CursorTheme[] = [
  {
    id: "glow-arrow",
    label: "Glow arrow",
    size: 28,
    hotspot: { x: 0.12, y: 0.07 },
    glow: "#dfbd69",
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
      <defs>${GLOW_FILTER("g", "#dfbd69")}</defs>
      <g filter="url(#g)">${arrowBody("#f6e7bd", "#3a2f18")}</g>
    </svg>`,
  },
  // The mascot pointers. A pointer has to keep its arrow tip on the hotspot to
  // stay clickable, so each mascot contributes its own palette + signature mark
  // (sun, bulb, star, CRT LED, moon, comet trail) rather than a round avatar.
  ...MASCOT_POINTERS.map(mascotPointer),

  {
    id: "dot",
    label: "Minimal dot",
    size: 24,
    hotspot: { x: 0.5, y: 0.5 },
    glow: "#ffffff",
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">
      <defs>${GLOW_FILTER("g", "#ffffff")}</defs>
      <circle cx="12" cy="12" r="5.2" fill="#ffffff" stroke="#1b1b1b" stroke-width="1.6" filter="url(#g)"/>
    </svg>`,
  },
];

export const DEFAULT_CURSOR_THEME = "glow-arrow";

export function listCursorThemes(): Array<Pick<CursorTheme, "id" | "label" | "size">> {
  return CURSOR_THEMES.map(({ id, label, size }) => ({ id, label, size }));
}

/** Unknown ids fall back to the default rather than leaving the overlay blank. */
export function resolveCursorTheme(id?: string | null): CursorTheme {
  const key = (id ?? "").trim().toLowerCase();
  return CURSOR_THEMES.find((t) => t.id === key) ?? CURSOR_THEMES.find((t) => t.id === DEFAULT_CURSOR_THEME)!;
}

/** Click flash: how long the ring stays visible, and how far it expands. */
export interface ClickAnimation {
  durationMs: number;
  radius: number;
  ringWidth: number;
}

export function clickAnimation(theme: CursorTheme, button: "left" | "right" | "middle" = "left"): ClickAnimation {
  const scale = theme.size / 28;
  return {
    durationMs: button === "right" ? 420 : 300,
    radius: Math.round(22 * scale),
    ringWidth: button === "right" ? 3 : 2,
  };
}

/** The overlay page. Everything inline so it can load from a data: URL. */
export function buildCursorOverlayHtml(theme: CursorTheme, opts: { boxSize?: number } = {}): string {
  const box = opts.boxSize ?? Math.round(theme.size * 4);
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  html,body{margin:0;height:100%;overflow:hidden;background:transparent;
    -webkit-user-select:none;user-select:none;}
  #stage{position:fixed;inset:0;display:grid;place-items:center;}
  #ring{position:absolute;width:${theme.size}px;height:${theme.size}px;border-radius:50%;
    border:${clickAnimation(theme).ringWidth}px solid ${theme.glow};opacity:0;
    transform:scale(.4);transition:none;}
  #ring.go{animation:pulse ${clickAnimation(theme).durationMs}ms ease-out forwards;}
  @keyframes pulse{
    0%{opacity:.95;transform:scale(.35);}
    70%{opacity:.35;transform:scale(${(clickAnimation(theme).radius / theme.size).toFixed(2)});}
    100%{opacity:0;transform:scale(${(clickAnimation(theme).radius / theme.size).toFixed(2)});}
  }
  #cur{width:${theme.size}px;height:${theme.size}px;transition:transform 60ms linear;
    filter:drop-shadow(0 0 6px ${theme.glow}aa);}
  #cur.press{transform:scale(.9);}
  </style></head><body>
  <div id="stage">
    <div id="ring"></div>
    <div id="cur">${theme.svg}</div>
  </div>
  <script>
    const ring = document.getElementById("ring");
    const cur = document.getElementById("cur");
    window.__cursor = {
      update(msg){
        if (!msg) return;
        if (typeof msg.x === "number" && typeof msg.y === "number") {
          // The window itself is moved by the host; nothing to do here.
        }
        if (msg.pulse) {
          ring.classList.remove("go");
          void ring.offsetWidth;
          ring.style.borderColor = msg.pulse.color || "${theme.glow}";
          ring.classList.add("go");
        }
        if (msg.press === true) cur.classList.add("press");
        if (msg.press === false) cur.classList.remove("press");
      }
    };
    window.__size = ${box};
  </script></body></html>`;
}
