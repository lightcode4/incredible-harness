const HARNESS_URL = "http://127.0.0.1:4310";

async function executeCommand(cmd) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (cmd.action === "navigate" && cmd.url) {
    if (tab?.id) await chrome.tabs.update(tab.id, { url: cmd.url });
    else await chrome.tabs.create({ url: cmd.url });
    return { ok: true, url: cmd.url };
  }
  if (cmd.action === "screenshot") {
    const dataUrl = await chrome.tabs.captureVisibleTab(null, { format: "png" });
    return { ok: true, screenshotBase64: dataUrl.replace(/^data:image\/png;base64,/, ""), url: tab?.url, title: tab?.title };
  }
  if (cmd.action === "click" && tab?.id && cmd.selector) {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (sel) => { document.querySelector(sel)?.click(); },
      args: [cmd.selector],
    });
    return { ok: true, clicked: cmd.selector };
  }
  if (cmd.action === "type" && tab?.id && cmd.selector) {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (sel, text) => {
        const el = document.querySelector(sel);
        if (el) { el.focus(); el.value = text; el.dispatchEvent(new Event("input", { bubbles: true })); }
      },
      args: [cmd.selector, cmd.text || ""],
    });
    return { ok: true, typed: cmd.selector };
  }
  if (cmd.action === "inspect" && tab?.id) {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => ({
        url: location.href,
        title: document.title,
        text: (document.body?.innerText || "").slice(0, 4000),
      }),
    });
    return { ok: true, ...result };
  }
  return { ok: false, error: "Unknown command or no active tab" };
}

async function pollLoop() {
  try {
    const res = await fetch(`${HARNESS_URL}/api/ext/poll`);
    if (res.ok) {
      const data = await res.json();
      if (data.command) {
        const result = await executeCommand(data.command);
        await fetch(`${HARNESS_URL}/api/ext/result`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: data.command.id, result }),
        });
      }
    }
  } catch {
    // Harness server offline
  }
  setTimeout(pollLoop, 1200);
}

pollLoop();
