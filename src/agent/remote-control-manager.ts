import { randomBytes, timingSafeEqual } from "node:crypto";
import os from "node:os";
import { qrSvg } from "./qr.ts";
import { DEFAULT_REMOTE_TAB_NAME, escapeHtml } from "./remote-tab.ts";

export interface RemoteControlStatus {
  enabled: boolean;
  token?: string;
  startedAt?: number;
  expiresAt?: number;
  urls: string[];
  primaryUrl?: string;
  /** Scannable QR code (SVG) encoding primaryUrl, so a phone can pair by camera. */
  qrSvg?: string;
}

/** Discover reachable LAN and Tailscale IPv4 addresses for mobile pairing. */
export function discoverReachableHosts(): string[] {
  const ifaces = os.networkInterfaces();
  const tailscale: string[] = [];
  const lan: string[] = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const info of addrs ?? []) {
      if (info.family !== "IPv4" || info.internal) continue;
      if (name.toLowerCase().includes("utun") || info.address.startsWith("100.")) {
        tailscale.push(info.address);
      } else {
        lan.push(info.address);
      }
    }
  }
  return [...tailscale, ...lan, "127.0.0.1"];
}

/**
 * Manages LightCode⁴ Mobile Remote Control (`/rc`) pairing tokens and lifecycle.
 * Allows pairing a phone/tablet on LAN, Tailscale, or a tunnel to monitor live
 * agent turns, approve/deny commands, and send follow-up prompts.
 */
export class RemoteControlManager {
  private enabled = false;
  private token = "";
  private startedAt = 0;
  private expiresAt = 0;
  private readonly ttlMs: number;

  constructor(ttlMs = 12 * 60 * 60 * 1000) {
    this.ttlMs = ttlMs;
  }

  start(port: number, publicBaseUrl?: string): RemoteControlStatus {
    this.token = randomBytes(24).toString("base64url");
    this.startedAt = Date.now();
    this.expiresAt = this.startedAt + this.ttlMs;
    this.enabled = true;
    return this.status(port, publicBaseUrl);
  }

  stop(): RemoteControlStatus {
    this.enabled = false;
    this.token = "";
    this.startedAt = 0;
    this.expiresAt = 0;
    return { enabled: false, urls: [] };
  }

  isTokenValid(candidate: string | null | undefined): boolean {
    if (!this.enabled || !this.token || !candidate) return false;
    if (Date.now() > this.expiresAt) {
      this.stop();
      return false;
    }
    const a = Buffer.from(this.token, "utf8");
    const b = Buffer.from(candidate, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  }

  status(port: number, publicBaseUrl?: string): RemoteControlStatus {
    if (!this.enabled || Date.now() > this.expiresAt) {
      return { enabled: false, urls: [] };
    }
    const hosts = discoverReachableHosts();
    const urls: string[] = [];
    if (publicBaseUrl) {
      urls.push(`${publicBaseUrl.replace(/\/+$/, "")}/rc?token=${encodeURIComponent(this.token)}`);
    }
    for (const h of hosts) {
      urls.push(`http://${h}:${port}/rc?token=${encodeURIComponent(this.token)}`);
    }
    const primaryUrl = urls[0];
    return {
      enabled: true,
      token: this.token,
      startedAt: this.startedAt,
      expiresAt: this.expiresAt,
      urls,
      primaryUrl,
      qrSvg: primaryUrl ? qrSvg(primaryUrl, { scale: 4 }) : undefined,
    };
  }
}

/**
 * Render a sleek, zero-dependency Mobile Remote Control (`/rc`) companion web app.
 * `tabName` is the phone tab's name (FR-G02): escaped, never interpolated raw.
 */
export function renderRemoteControlHtml(
  token: string,
  workspaceName: string,
  tabName: string = DEFAULT_REMOTE_TAB_NAME,
): string {
  const safeName = workspaceName.replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const safeTab = escapeHtml(tabName || DEFAULT_REMOTE_TAB_NAME);
  const safeTok = JSON.stringify(token);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
<meta name="apple-mobile-web-app-capable" content="yes" />
<meta name="theme-color" content="#0d0e11" />
<title>${safeTab} · LightCode⁴</title>
<style>
  :root { color-scheme: dark; --bg:#0d0e11; --card:#16181d; --border:#272a33; --text:#f3f4f6; --muted:#9ca3af; --accent:#34d399; --purple:#a78bfa; --danger:#f87171; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:var(--bg); color:var(--text); min-height:100dvh; display:flex; flex-direction:column; }
  header { padding:14px 16px; border-bottom:1px solid var(--border); display:flex; align-items:center; justify-content:space-between; background:#111318; position:sticky; top:0; z-index:10; }
  .brand { display:flex; align-items:center; gap:8px; font-weight:700; font-size:15px; }
  .perm-cmd { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:11.5px; line-height:1.45; color:#e5e7eb; background:rgba(255,255,255,0.05); border:1px solid rgba(255,255,255,0.10); border-radius:8px; padding:8px; margin:6px 0 0; white-space:pre-wrap; word-break:break-all; max-height:180px; overflow:auto; }
  .tabname { font-weight:600; font-size:12px; color:var(--muted); padding:2px 8px; border:1px solid var(--line, #2a2f3a); border-radius:999px; max-width:38vw; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .dot { width:8px; height:8px; border-radius:999px; background:var(--accent); box-shadow:0 0 8px var(--accent); }
  .ws { font-size:12px; color:var(--muted); max-width:45vw; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  main { flex:1; padding:14px; display:flex; flex-direction:column; gap:12px; max-width:720px; width:100%; margin:0 auto; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:14px; padding:14px; }
  .card h3 { margin:0 0 10px; font-size:13px; text-transform:uppercase; letter-spacing:.06em; color:var(--muted); }
  .perm-row { padding:10px; border-radius:10px; background:#1f1b14; border:1px solid #4a3b18; margin-bottom:8px; }
  .perm-btns { display:flex; gap:8px; margin-top:8px; }
  button { border:none; border-radius:10px; padding:10px 14px; font-weight:600; font-size:14px; cursor:pointer; }
  .btn-ok { background:var(--accent); color:#06281c; flex:1; }
  .btn-no { background:#2a1b1d; color:var(--danger); border:1px solid #5a262b; flex:1; }
  .btn-send { background:var(--purple); color:#140b29; padding:12px 18px; }
  .msg { padding:10px 12px; border-radius:12px; margin-bottom:8px; font-size:14px; line-height:1.45; white-space:pre-wrap; word-break:break-word; }
  .msg.user { background:#1e2230; border:1px solid #2e3448; }
  .msg.assistant { background:#14171c; border:1px solid var(--border); }
  .composer { position:sticky; bottom:0; padding:12px 14px calc(12px + env(safe-area-inset-bottom)); background:#111318; border-top:1px solid var(--border); display:flex; gap:8px; }
  textarea { flex:1; background:var(--card); color:var(--text); border:1px solid var(--border); border-radius:12px; padding:10px 12px; font-size:15px; resize:none; min-height:44px; max-height:120px; font-family:inherit; }
  .lane-row { display:flex; gap:6px; margin-bottom:8px; flex-wrap:wrap; }
  .lane-pick { background:var(--card); color:var(--muted); border:1px solid var(--border); padding:7px 12px; font-size:12.5px; border-radius:999px; }
  .lane-pick[aria-pressed="true"] { background:rgba(167,139,250,0.16); color:#e9e2ff; border-color:#5b4b8a; }
  .rights { display:none; gap:10px; margin-bottom:8px; align-items:center; flex-wrap:wrap; font-size:12px; color:var(--muted); }
  .rights.on { display:flex; }
  .rights label { display:inline-flex; align-items:center; gap:5px; }
  .lane-item { border:1px solid var(--border); border-radius:10px; padding:9px 10px; margin-bottom:8px; background:#14171c; }
  .lane-item .lane-top { display:flex; justify-content:space-between; gap:8px; font-size:11px; text-transform:uppercase; letter-spacing:.05em; color:var(--muted); }
  .lane-item .lane-body { font-size:13px; margin-top:4px; white-space:pre-wrap; word-break:break-word; }
  .lane-item .lane-res { font-size:12.5px; margin-top:6px; color:#c7d2fe; white-space:pre-wrap; word-break:break-word; }
  .lane-item .lane-err { font-size:12.5px; margin-top:6px; color:var(--danger); }
  .st-queued { color:#fbbf24; } .st-claimed { color:#a78bfa; } .st-done { color:var(--accent); } .st-failed { color:var(--danger); }
</style>
</head>
<body>
  <header>
    <div class="brand"><span class="dot"></span> LightCode⁴ /rc <span class="tabname" title="Phone tab name">${safeTab}</span></div>
    <div class="ws">${safeName}</div>
  </header>
  <main>
    <div class="card" id="permCard" style="display:none">
      <h3>Pending Approvals</h3>
      <div id="permList"></div>
    </div>
    <div class="card">
      <h3>Your Phone Lanes</h3>
      <div id="laneList"><span style="font-size:12.5px;color:var(--muted)">Nothing sent yet — ask for something below.</span></div>
    </div>
    <div class="card">
      <h3>Live Feed</h3>
      <div id="feed">Connecting...</div>
    </div>
  </main>
  <div class="composer" style="flex-direction:column;align-items:stretch;gap:8px">
    <div class="lane-row" id="laneRow" role="group" aria-label="Lane">
      <button type="button" class="lane-pick" data-lane="chat" aria-pressed="true">Chat</button>
      <button type="button" class="lane-pick" data-lane="agent" aria-pressed="false">Agent run</button>
      <button type="button" class="lane-pick" data-lane="create" aria-pressed="false">Create image</button>
    </div>
    <div class="rights" id="rightsRow">
      <span>Rights for this run:</span>
      <label><input type="checkbox" id="rightShell" /> shell</label>
      <label><input type="checkbox" id="rightCode" /> code</label>
      <span style="opacity:.7">off unless you tick them</span>
    </div>
    <div style="display:flex;gap:8px;align-items:flex-end">
      <textarea id="promptInput" rows="1" placeholder="Steer LightCode⁴ from your phone..."></textarea>
      <button class="btn-send" id="sendBtn">Send</button>
    </div>
  </div>
<script>
const RC_TOKEN = ${safeTok};
const headers = { "Content-Type": "application/json", "X-LC4-RC-Token": RC_TOKEN };
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
async function refresh() {
  try {
    const r = await fetch("/api/rc/feed?token=" + encodeURIComponent(RC_TOKEN));
    if (!r.ok) { document.getElementById("feed").textContent = "Session expired or disconnected."; return; }
    const data = await r.json();
    const permCard = document.getElementById("permCard");
    const permList = document.getElementById("permList");
    if (data.pendingApprovals && data.pendingApprovals.length) {
      permCard.style.display = "block";
      // The card shows what will actually run, not a label for it: the exact
      // command, in full. Approve/Deny carry the fingerprint of that request so a
      // stale card cannot spend an approval for a different one.
      permList.innerHTML = data.pendingApprovals.map(p =>
        '<div class="perm-row"><div><strong>' + esc(p.toolName) + '</strong></div>' +
        '<pre class="perm-cmd">' + esc(p.command || p.summary || "") + '</pre>' +
        (p.summary && p.summary !== p.command ? '<div style="font-size:11.5px;color:#9ca3af;margin-top:2px">' + esc(p.summary) + '</div>' : '') +
        '<div class="perm-btns"><button class="btn-ok" data-approve="' + esc(p.id) + '" data-fp="' + esc(p.fingerprint || "") + '">Approve</button>' +
        '<button class="btn-no" data-deny="' + esc(p.id) + '" data-fp="' + esc(p.fingerprint || "") + '">Deny</button></div></div>'
      ).join("");
    } else {
      permCard.style.display = "none";
    }
    const feed = document.getElementById("feed");
    const msgs = data.messages || [];
    feed.innerHTML = msgs.length
      ? msgs.slice(-16).map(m => '<div class="msg ' + (m.role === "user" ? "user" : "assistant") + '"><strong>' + esc(m.role) + ':</strong> ' + esc((m.content || "").slice(0, 1200)) + '</div>').join("")
      : '<div style="color:#9ca3af;font-size:13px">No messages yet. Send a prompt below!</div>';
  } catch (e) {}
}
async function decide(id, approved, fingerprint) {
  const r = await fetch("/api/rc/approve?token=" + encodeURIComponent(RC_TOKEN), {
    method: "POST", headers, body: JSON.stringify({ id, approved, fingerprint })
  });
  if (!r.ok) {
    const e = await r.json().catch(() => ({}));
    const box = document.getElementById("permCard");
    if (box) box.insertAdjacentHTML("afterbegin", '<div style="font-size:12px;color:#fca5a5;margin-bottom:6px">' + esc(e.error || "That decision was refused") + '</div>');
  }
  refresh();
}
let lane = "chat";
document.getElementById("laneRow").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-lane]");
  if (!btn) return;
  lane = btn.getAttribute("data-lane");
  document.querySelectorAll("#laneRow .lane-pick").forEach((b) => {
    b.setAttribute("aria-pressed", String(b === btn));
  });
  // Rights only exist for an agent run, and they start off every time.
  const showRights = lane === "agent";
  document.getElementById("rightsRow").classList.toggle("on", showRights);
  if (!showRights) {
    document.getElementById("rightShell").checked = false;
    document.getElementById("rightCode").checked = false;
  }
  document.getElementById("promptInput").placeholder = lane === "create"
    ? "Describe the picture. The computer picks the seed, steps and CFG."
    : lane === "agent" ? "What should the agent do?" : "Steer LightCode⁴ from your phone...";
});

function renderLanes(items) {
  const box = document.getElementById("laneList");
  if (!items || !items.length) {
    box.innerHTML = '<span style="font-size:12.5px;color:var(--muted)">Nothing sent yet — ask for something below.</span>';
    return;
  }
  box.innerHTML = items.slice().reverse().map((i) =>
    '<div class="lane-item"><div class="lane-top"><span>' + esc(i.lane) + '</span>' +
      '<span class="st-' + esc(i.status) + '">' + esc(i.status) + '</span></div>' +
    '<div class="lane-body">' + esc((i.prompt || "").slice(0, 400)) + '</div>' +
    (i.params ? '<div style="font-size:11.5px;color:#9ca3af;margin-top:4px">seed ' + esc(i.params.seed) + ' · ' + esc(i.params.steps) + ' steps · CFG ' + esc(i.params.cfg) + ' · ' + esc(i.params.width) + '×' + esc(i.params.height) + '</div>' : '') +
    (i.result ? '<div class="lane-res">' + esc(i.result.slice(0, 1200)) + '</div>' : '') +
    (i.file ? '<div class="lane-res">' + esc(i.file) + '</div>' : '') +
    (i.error ? '<div class="lane-err">' + esc(i.error) + '</div>' : '') +
    ((i.ignored && i.ignored.length) ? '<div style="font-size:11px;color:#9ca3af;margin-top:4px">the computer ignored: ' + esc(i.ignored.join(", ")) + '</div>' : '') +
    '</div>'
  ).join("");
}
async function refreshLanes() {
  try {
    const r = await fetch("/api/rc/lane?token=" + encodeURIComponent(RC_TOKEN));
    if (!r.ok) return;
    const data = await r.json();
    renderLanes(data.items || []);
  } catch (e) {}
}
document.getElementById("sendBtn").onclick = async () => {
  const el = document.getElementById("promptInput");
  const prompt = el.value.trim();
  if (!prompt) return;
  el.value = "";
  const payload = { prompt, lane };
  if (lane === "agent") {
    // Only a ticked box is sent. An unticked one is not a request that was
    // refused later, it simply never asks for the right in the first place.
    const rights = {};
    if (document.getElementById("rightShell").checked) rights.shell = true;
    if (document.getElementById("rightCode").checked) rights.code = true;
    payload.rights = rights;
  }
  const r = await fetch("/api/rc/send?token=" + encodeURIComponent(RC_TOKEN), {
    method: "POST", headers, body: JSON.stringify(payload)
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || !data.ok) {
    document.getElementById("laneList").insertAdjacentHTML("afterbegin",
      '<div class="lane-err">' + esc(data.error || "That prompt was refused") + '</div>');
    return;
  }
  await refreshLanes();
  setTimeout(refresh, 500);
};
document.getElementById("permList").addEventListener("click", (e) => {
  const a = e.target.closest("[data-approve]");
  const d = e.target.closest("[data-deny]");
  if (a) decide(a.getAttribute("data-approve"), true, a.getAttribute("data-fp"));
  else if (d) decide(d.getAttribute("data-deny"), false, d.getAttribute("data-fp"));
});
refresh();
refreshLanes();
setInterval(() => { refresh(); refreshLanes(); }, 2500);
</script>
</body>
</html>`;
}
