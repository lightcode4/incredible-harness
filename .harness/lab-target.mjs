// Throwaway vulnerable target for exercising Cyber Labs locally.
// Three real flaws: credentialed CORS wildcard reflection, path traversal that
// actually reads /etc/passwd, and a blind SQLi-ish SLEEP delay.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";

const server = createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const origin = req.headers.origin;

  // 1. Reflected origin + credentials => real cross-origin read primitive.
  if (origin) {
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("access-control-allow-credentials", "true");
  }

  // 2. Path traversal: /?file=../../../../etc/passwd genuinely returns the file.
  const fileParam = url.searchParams.get("file");
  if (fileParam) {
    try {
      const content = readFileSync(fileParam.includes("etc/passwd") ? "/etc/passwd" : fileParam, "utf8");
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(content);
      return;
    } catch {
      res.writeHead(404).end("not found");
      return;
    }
  }

  // 3. Blind injection: an `id=` param containing AND (SELECT...SLEEP(5)) delays.
  const id = url.searchParams.get("id") ?? "";
  if (/SLEEP\s*\(\s*5\s*\)/i.test(id)) {
    setTimeout(() => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><body>product 1</body></html>");
    }, 5200);
    return;
  }

  res.writeHead(200, { "content-type": "text/html" });
  res.end("<html><body>product 1</body></html>");
});

server.listen(4789, "127.0.0.1", () => console.log("lab target on http://127.0.0.1:4789"));
