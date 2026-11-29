import { chmod, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * Generates a native macOS `.app` launcher bundle at `~/Applications/MyHarness.app`.
 * Double-clicking it starts Mission Control (`harness ui`) with full Apple Silicon
 * Metal GPU access (`/opt/homebrew/bin` + `~/.bun/bin`) and opens the browser.
 */
const appDir = path.join(os.homedir(), "Applications", "MyHarness.app");
const contentsDir = path.join(appDir, "Contents");
const macosDir = path.join(contentsDir, "MacOS");
const resourcesDir = path.join(contentsDir, "Resources");

await mkdir(macosDir, { recursive: true });
await mkdir(resourcesDir, { recursive: true });

const infoPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>MyHarness</string>
  <key>CFBundleDisplayName</key>
  <string>MyHarness Mission Control</string>
  <key>CFBundleIdentifier</key>
  <string>local.my-harness.mission-control</string>
  <key>CFBundleVersion</key>
  <string>0.3.0</string>
  <key>CFBundleShortVersionString</key>
  <string>0.3.0</string>
  <key>CFBundleExecutable</key>
  <string>MyHarness</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>LSUIElement</key>
  <false/>
</dict>
</plist>
`;

const launcher = `#!/usr/bin/env zsh
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.bun/bin:$HOME/.local/bin:$PATH"
PORT=4310
WORKSPACE="${path.resolve(import.meta.dirname, "..")}"
LOG_FILE="$HOME/.harness-ui.log"

if ! /usr/bin/curl -sf "http://127.0.0.1:$PORT/api/status" >/dev/null 2>&1; then
  nohup "$HOME/.bun/bin/bun" run "$WORKSPACE/src/cli.ts" ui --workspace "$WORKSPACE" --port "$PORT" >"$LOG_FILE" 2>&1 &
  for _ in {1..20}; do
    sleep 0.25
    if /usr/bin/curl -sf "http://127.0.0.1:$PORT/api/status" >/dev/null 2>&1; then
      break
    fi
  done
fi

/usr/bin/open "http://127.0.0.1:$PORT"
`;

await writeFile(path.join(contentsDir, "Info.plist"), infoPlist, "utf8");
const execPath = path.join(macosDir, "MyHarness");
await writeFile(execPath, launcher, "utf8");
await chmod(execPath, 0o755);

console.log(`Installed macOS app bundle: ${appDir}`);
