import Cocoa
import WebKit

final class LightCode4AppDelegate: NSObject, NSApplicationDelegate, WKUIDelegate, WKNavigationDelegate, NSWindowDelegate {
  private var window: NSWindow!
  private var webView: WKWebView!
  private var engineProcess: Process?
  private var ownEngine = false
  private let host = ProcessInfo.processInfo.environment["LIGHTCODE_HOST"] ?? "127.0.0.1"
  private let port = ProcessInfo.processInfo.environment["LIGHTCODE_PORT"] ?? "4310"

  private var appUrl: URL {
    URL(string: "http://\(host):\(port)/")!
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    setupMenuBar()
    setupWindow()
    showLoadingSplash()
    startEngineAndLoad()
  }

  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
    return true
  }

  func applicationWillTerminate(_ notification: Notification) {
    if ownEngine, let proc = engineProcess, proc.isRunning {
      proc.terminate()
      let deadline = Date().addingTimeInterval(1.5)
      while proc.isRunning && Date() < deadline {
        Thread.sleep(forTimeInterval: 0.05)
      }
    }
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    if !flag {
      window.makeKeyAndOrderFront(nil)
    }
    return true
  }

  private func setupWindow() {
    let rect = NSRect(x: 0, y: 0, width: 1380, height: 880)
    let style: NSWindow.StyleMask = [.titled, .closable, .miniaturizable, .resizable]
    window = NSWindow(contentRect: rect, styleMask: style, backing: .buffered, defer: false)
    window.title = "LightCode⁴"
    window.minSize = NSSize(width: 960, height: 640)
    window.center()
    window.setFrameAutosaveName("LightCode4MainWindow")
    window.backgroundColor = NSColor(red: 0.96, green: 0.94, blue: 0.87, alpha: 1.0)
    window.delegate = self

    let config = WKWebViewConfiguration()
    config.preferences.setValue(true, forKey: "developerExtrasEnabled")
    config.websiteDataStore = .default()

    webView = WKWebView(frame: window.contentView!.bounds, configuration: config)
    webView.autoresizingMask = [.width, .height]
    webView.uiDelegate = self
    webView.navigationDelegate = self
    webView.allowsBackForwardNavigationGestures = false

    window.contentView?.addSubview(webView)
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
  }

  private func showLoadingSplash() {
    let splash = """
    <!doctype html>
    <html><head><meta charset="utf-8"><style>
      body { margin:0; height:100vh; display:grid; place-items:center;
             background:#f5efdf; color:#2b2113; font-family:-apple-system,BlinkMacSystemFont,sans-serif; }
      .box { text-align:center; }
      .title { font-size:22px; font-weight:650; letter-spacing:-0.02em; margin-bottom:6px; }
      .sub { font-size:13px; color:#8b6c35; }
    </style></head><body>
      <div class="box">
        <div class="title">LightCode⁴</div>
        <div class="sub">Starting local engine…</div>
      </div>
    </body></html>
    """
    webView.loadHTMLString(splash, baseURL: nil)
  }

  private func isServerHealthy(completion: @escaping (Bool) -> Void) {
    guard let url = URL(string: "http://\(host):\(port)/api/providers") else {
      completion(false)
      return
    }
    var req = URLRequest(url: url, timeoutInterval: 0.8)
    req.cachePolicy = .reloadIgnoringLocalAndRemoteCacheData
    URLSession.shared.dataTask(with: req) { _, resp, _ in
      let ok = (resp as? HTTPURLResponse)?.statusCode == 200
      completion(ok)
    }.resume()
  }

  private func startEngineAndLoad() {
    isServerHealthy { [weak self] alreadyUp in
      guard let self else { return }
      if alreadyUp {
        DispatchQueue.main.async {
          self.webView.load(URLRequest(url: self.appUrl))
        }
        return
      }
      self.spawnBundledEngine()
      self.pollUntilReady(attemptsLeft: 60)
    }
  }

  private func spawnBundledEngine() {
    guard let macosDir = Bundle.main.executableURL?.deletingLastPathComponent(),
          let resourcesDir = Bundle.main.resourcePath else {
      return
    }
    let engineUrl = macosDir.appendingPathComponent("lightcode-engine")
    let home = FileManager.default.homeDirectoryForCurrentUser.path
    let projectsDir = (home as NSString).appendingPathComponent("Projects")
    let fallbackWorkspace = FileManager.default.fileExists(atPath: projectsDir) ? projectsDir : home
    let explicitWorkspace = ProcessInfo.processInfo.environment["LIGHTCODE_WORKSPACE"]

    let proc = Process()
    proc.executableURL = engineUrl
    proc.currentDirectoryURL = URL(fileURLWithPath: explicitWorkspace ?? fallbackWorkspace)
    if let ws = explicitWorkspace, !ws.isEmpty {
      proc.arguments = ["ui", "--workspace", ws, "--host", host, "--port", port]
    } else {
      // Omit --workspace so lightcode-engine restores the last active workspace from ~/.harness/last-workspace.json
      proc.arguments = ["ui", "--host", host, "--port", port]
    }

    var env = ProcessInfo.processInfo.environment
    env["LIGHTCODE_RESOURCES_DIR"] = resourcesDir
    let extraPath = "/usr/local/bin:/opt/homebrew/bin:\(home)/.bun/bin"
    env["PATH"] = "\(extraPath):\(env["PATH"] ?? "/usr/bin:/bin")"
    proc.environment = env

    let logDir = (home as NSString).appendingPathComponent("Library/Logs")
    try? FileManager.default.createDirectory(atPath: logDir, withIntermediateDirectories: true)
    let logPath = (logDir as NSString).appendingPathComponent("LightCode4.log")
    if !FileManager.default.fileExists(atPath: logPath) {
      FileManager.default.createFile(atPath: logPath, contents: nil)
    }
    if let fh = FileHandle(forWritingAtPath: logPath) {
      fh.seekToEndOfFile()
      proc.standardOutput = fh
      proc.standardError = fh
    }

    do {
      try proc.run()
      self.engineProcess = proc
      self.ownEngine = true
    } catch {
      DispatchQueue.main.async {
        let alert = NSAlert()
        alert.messageText = "Could not start LightCode⁴ engine"
        alert.informativeText = error.localizedDescription
        alert.runModal()
      }
    }
  }

  private func pollUntilReady(attemptsLeft: Int) {
    if attemptsLeft <= 0 {
      DispatchQueue.main.async {
        self.webView.load(URLRequest(url: self.appUrl))
      }
      return
    }
    isServerHealthy { [weak self] ready in
      guard let self else { return }
      if ready {
        DispatchQueue.main.async {
          self.webView.load(URLRequest(url: self.appUrl))
        }
      } else {
        DispatchQueue.global().asyncAfter(deadline: .now() + 0.15) {
          self.pollUntilReady(attemptsLeft: attemptsLeft - 1)
        }
      }
    }
  }

  // MARK: - Native Menu Bar (Copy/Paste/Undo/Reload/Quit)

  private func setupMenuBar() {
    let mainMenu = NSMenu()

    let appMenuItem = NSMenuItem()
    mainMenu.addItem(appMenuItem)
    let appMenu = NSMenu()
    appMenu.addItem(withTitle: "About LightCode⁴", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
    appMenu.addItem(NSMenuItem.separator())
    appMenu.addItem(withTitle: "Hide LightCode⁴", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
    let hideOthers = NSMenuItem(title: "Hide Others", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
    hideOthers.keyEquivalentModifierMask = [.command, .option]
    appMenu.addItem(hideOthers)
    appMenu.addItem(NSMenuItem.separator())
    appMenu.addItem(withTitle: "Quit LightCode⁴", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    appMenuItem.submenu = appMenu

    let editMenuItem = NSMenuItem()
    mainMenu.addItem(editMenuItem)
    let editMenu = NSMenu(title: "Edit")
    editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
    editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
    editMenu.addItem(NSMenuItem.separator())
    editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
    editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
    editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
    editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    editMenuItem.submenu = editMenu

    let viewMenuItem = NSMenuItem()
    mainMenu.addItem(viewMenuItem)
    let viewMenu = NSMenu(title: "View")
    viewMenu.addItem(withTitle: "Reload", action: #selector(reloadApp), keyEquivalent: "r")
    viewMenu.addItem(withTitle: "Actual Size", action: #selector(zoomReset), keyEquivalent: "0")
    viewMenu.addItem(withTitle: "Zoom In", action: #selector(zoomIn), keyEquivalent: "+")
    viewMenu.addItem(withTitle: "Zoom Out", action: #selector(zoomOut), keyEquivalent: "-")
    viewMenuItem.submenu = viewMenu

    let winMenuItem = NSMenuItem()
    mainMenu.addItem(winMenuItem)
    let winMenu = NSMenu(title: "Window")
    winMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
    winMenu.addItem(withTitle: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
    winMenuItem.submenu = winMenu

    NSApp.mainMenu = mainMenu
  }

  @objc private func reloadApp() {
    webView.reload()
  }

  @objc private func zoomReset() {
    webView.pageZoom = 1.0
  }

  @objc private func zoomIn() {
    webView.pageZoom = min(2.0, webView.pageZoom + 0.1)
  }

  @objc private func zoomOut() {
    webView.pageZoom = max(0.6, webView.pageZoom - 0.1)
  }

  // MARK: - WKUIDelegate (Native macOS Alerts, Confirms, Prompts, File Pickers & External Links)

  func webView(
    _ webView: WKWebView,
    createWebViewWith configuration: WKWebViewConfiguration,
    for navigationAction: WKNavigationAction,
    windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    if let url = navigationAction.request.url {
      if url.host == host && String(url.port ?? 0) == port {
        webView.load(navigationAction.request)
      } else {
        NSWorkspace.shared.open(url)
      }
    }
    return nil
  }

  func webView(
    _ webView: WKWebView,
    decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
  ) {
    if navigationAction.navigationType == .linkActivated, let url = navigationAction.request.url {
      let isLocal = (url.host == "127.0.0.1" || url.host == "localhost") && String(url.port ?? 0) == port
      if !isLocal && (url.scheme == "http" || url.scheme == "https") {
        NSWorkspace.shared.open(url)
        decisionHandler(.cancel)
        return
      }
    }
    decisionHandler(.allow)
  }

  func webView(
    _ webView: WKWebView,
    runJavaScriptAlertPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping () -> Void
  ) {
    let alert = NSAlert()
    alert.messageText = "LightCode⁴"
    alert.informativeText = message
    alert.addButton(withTitle: "OK")
    alert.runModal()
    completionHandler()
  }

  func webView(
    _ webView: WKWebView,
    runJavaScriptConfirmPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping (Bool) -> Void
  ) {
    let alert = NSAlert()
    alert.messageText = "LightCode⁴"
    alert.informativeText = message
    alert.addButton(withTitle: "OK")
    alert.addButton(withTitle: "Cancel")
    completionHandler(alert.runModal() == .alertFirstButtonReturn)
  }

  func webView(
    _ webView: WKWebView,
    runJavaScriptTextInputPanelWithPrompt prompt: String,
    defaultText: String?,
    initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping (String?) -> Void
  ) {
    let alert = NSAlert()
    alert.messageText = prompt
    alert.addButton(withTitle: "OK")
    alert.addButton(withTitle: "Cancel")
    let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 300, height: 24))
    input.stringValue = defaultText ?? ""
    alert.accessoryView = input
    alert.window.initialFirstResponder = input
    if alert.runModal() == .alertFirstButtonReturn {
      completionHandler(input.stringValue)
    } else {
      completionHandler(nil)
    }
  }

  func webView(
    _ webView: WKWebView,
    runOpenPanelWith parameters: WKOpenPanelParameters,
    initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping ([URL]?) -> Void
  ) {
    let panel = NSOpenPanel()
    panel.allowsMultipleSelection = parameters.allowsMultipleSelection
    panel.canChooseDirectories = parameters.allowsDirectories
    panel.canChooseFiles = true
    panel.beginSheetModal(for: window) { response in
      completionHandler(response == .OK ? panel.urls : nil)
    }
  }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = LightCode4AppDelegate()
app.delegate = delegate
app.run()
