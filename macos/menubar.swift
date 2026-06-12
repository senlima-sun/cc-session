// cc-sessions menu bar shell — a thin native wrapper around `node server.mjs`.
// Agent app (no Dock icon). Spawns the server in the background, supervises it,
// and exposes Open Website / Accounts' Usage / Restart / Start-at-Login / Quit.
// Single file, no Swift packages. Built by build.sh into cc-sessions.app.

import Cocoa
import ServiceManagement

// -------------------------------------------------------------- config

let ENV = ProcessInfo.processInfo.environment
let FM = FileManager.default

func infoString(_ key: String) -> String? {
  (Bundle.main.object(forInfoDictionaryKey: key) as? String).flatMap { $0.isEmpty ? nil : $0 }
}

func resolveServerPath() -> String? {
  ENV["CC_SESSIONS_SERVER"].flatMap { $0.isEmpty ? nil : $0 } ?? infoString("CCServerPath")
}

// node from a GUI launch isn't on PATH, so prefer a baked-in path then probe the usual spots.
func resolveNodePath() -> String? {
  if let e = ENV["CC_SESSIONS_NODE"], !e.isEmpty, FM.isExecutableFile(atPath: e) { return e }
  if let p = infoString("CCNodePath"), FM.isExecutableFile(atPath: p) { return p }
  let home = FM.homeDirectoryForCurrentUser.path
  var candidates = ["/opt/homebrew/bin/node", "/usr/local/bin/node", "\(home)/.volta/bin/node", "/usr/bin/node"]
  let nvm = "\(home)/.nvm/versions/node"
  if let versions = try? FM.contentsOfDirectory(atPath: nvm) {
    for v in versions.sorted().reversed() { candidates.append("\(nvm)/\(v)/bin/node") }
  }
  return candidates.first { FM.isExecutableFile(atPath: $0) }
}

let PORT = Int(ENV["CC_SESSIONS_PORT"] ?? infoString("CCPort") ?? "") ?? 4747
let BASE_URL = "http://127.0.0.1:\(PORT)"

// ---------------------------------------------------------- server control

final class ServerController {
  let logPath = "\(NSHomeDirectory())/Library/Logs/cc-sessions.log"
  private let pidfilePath = "\(NSTemporaryDirectory())cc-sessions-node.pid"
  private var process: Process?
  private var intentionalStop = false
  private var restartAttempts = 0

  private(set) var lastError: String?
  private(set) var externalRunning = false
  var onStateChange: (() -> Void)?

  var isRunning: Bool { process?.isRunning ?? false }

  func start() {
    guard !isRunning else { return }
    try? FM.removeItem(atPath: pidfilePath) // a fresh generation: never trust a pid from a prior run
    guard let node = resolveNodePath() else { fail("node not found — install Node or set CC_SESSIONS_NODE"); return }
    guard let server = resolveServerPath(), FM.fileExists(atPath: server) else { fail("server.mjs not found"); return }

    intentionalStop = false
    externalRunning = false

    let p = Process()
    // node spawned directly via Foundation's posix_spawn from this AppKit app hangs in V8/ESM
    // startup. node created by a plain fork+exec does not — so run it under /bin/sh and
    // background it with `&`, which forces sh to fork() the node child (a bare `sh -c 'node …'`
    // would be exec-optimized back into the posix_spawn process). We record node's real pid so
    // stop()/restart() can signal it directly: the app blocks SIGTERM and posix_spawn passes that
    // mask down, so SIGTERM to the wrapper never reaches node — only SIGKILL is guaranteed.
    // The watchdog loop SIGKILLs node and exits if the app dies (our ppid becomes launchd's 1),
    // so a force-quit/crash can't leave node orphaned holding the port.
    p.executableURL = URL(fileURLWithPath: "/bin/sh")
    p.arguments = ["-c", #""$CC_NODE" "$CC_SERVER" & p=$!; echo "$p" > "$CC_PIDFILE"; while kill -0 "$p" 2>/dev/null; do [ "$(ps -o ppid= -p $$ 2>/dev/null | tr -d ' ')" = 1 ] && { kill -9 "$p" 2>/dev/null; break; }; sleep 3; done"#]
    var env = ENV
    env["PORT"] = String(PORT)
    env["CC_NODE"] = node
    env["CC_SERVER"] = server
    env["CC_PIDFILE"] = pidfilePath
    let nodeDir = (node as NSString).deletingLastPathComponent
    env["PATH"] = "\(nodeDir):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
    p.environment = env
    p.standardInput = FileHandle.nullDevice
    // node only prints a startup banner, so a small truncate-on-start log is cheap and handy;
    // we also scan it on exit to spot "port in use" and adopt an external server.
    FM.createFile(atPath: logPath, contents: nil)
    let logFH = FileHandle(forWritingAtPath: logPath)
    p.standardOutput = logFH
    p.standardError = logFH

    p.terminationHandler = { [weak self] proc in
      try? logFH?.close()
      DispatchQueue.main.async {
        // ignore stale handlers: a process we already replaced (restart) or stopped (quit)
        guard let self = self, self.process === proc else { return }
        self.process = nil
        try? FM.removeItem(atPath: self.pidfilePath) // don't leave a dead pid for a later stop() to kill
        let err = (try? String(contentsOfFile: self.logPath, encoding: .utf8)) ?? ""
        if err.contains("EADDRINUSE") {
          // someone else already serves this port — adopt it instead of crash-looping
          self.externalRunning = true
          self.intentionalStop = true
          self.lastError = nil
        }
        if !self.intentionalStop {
          self.restartAttempts += 1
          if self.restartAttempts <= 5 {
            DispatchQueue.main.asyncAfter(deadline: .now() + min(Double(self.restartAttempts), 5)) { self.start() }
          } else {
            self.lastError = "node kept exiting (gave up after 5 restarts)"
          }
        }
        self.onStateChange?()
      }
    }

    do {
      try p.run()
      process = p
      lastError = nil
      DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [weak self] in
        if self?.isRunning == true { self?.restartAttempts = 0 }
      }
    } catch {
      fail(error.localizedDescription)
      return
    }
    onStateChange?()
  }

  func stop() {
    intentionalStop = true
    // only kill when we own a live generation; nodePID() also liveness-checks to avoid a recycled pid
    if process != nil, let pid = nodePID() { kill(pid, SIGKILL) } // SIGTERM is masked; SIGKILL always lands
    process?.terminate()                                          // ends the sh wrapper too
    process = nil
    try? FM.removeItem(atPath: pidfilePath)
  }

  func restart() {
    stop()
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
      self?.restartAttempts = 0
      self?.externalRunning = false
      self?.start()
    }
  }

  private func nodePID() -> pid_t? {
    guard let s = try? String(contentsOfFile: pidfilePath, encoding: .utf8),
          let v = pid_t(s.trimmingCharacters(in: .whitespacesAndNewlines)), v > 1 else { return nil }
    return kill(v, 0) == 0 ? v : nil // only signal a pid that is actually alive
  }

  private func fail(_ msg: String) {
    lastError = msg
    onStateChange?()
  }
}

// ------------------------------------------------------------- usage model

func accountLabel(_ id: String) -> String {
  if id == ".claude" { return "default" }
  var s = id
  if s.hasPrefix(".claude-") { s = String(s.dropFirst(8)) }
  else if s.hasPrefix(".claude") { s = String(s.dropFirst(7)) }
  return s.isEmpty ? "default" : s
}

func reasonText(_ r: String) -> String {
  switch r {
  case "no-credentials": return "not logged in"
  case "api-user": return "API account (no plan limits)"
  case "timeout", "network": return "fetch failed"
  case "parse": return "bad response"
  default: return r.hasPrefix("http-") ? "fetch failed (\(r))" : r
  }
}

func formatUsage(_ u: [String: Any]) -> String {
  if (u["available"] as? Bool) == true {
    let plan = (u["plan"] as? String) ?? "?"
    let five = (u["fiveHour"] as? NSNumber).map { "\($0.intValue)%" } ?? "—"
    let seven = (u["sevenDay"] as? NSNumber).map { "\($0.intValue)%" } ?? "—"
    return "\(plan) · 5h \(five) · 7d \(seven)"
  }
  let reason = reasonText((u["reason"] as? String) ?? "unavailable")
  if let plan = u["plan"] as? String { return "\(plan) · \(reason)" }
  return reason
}

// ------------------------------------------------------------- app delegate

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
  let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
  let server = ServerController()
  let menu = NSMenu()
  let usageSubmenu = NSMenu()
  let statusInfoItem = NSMenuItem()
  var loginItem = NSMenuItem()
  var usageRows: [(label: String, text: String)] = []
  var refreshTimer: Timer?

  func applicationDidFinishLaunching(_ note: Notification) {
    setStatusIcon(warning: false)
    buildMenu()
    statusItem.menu = menu

    server.onStateChange = { [weak self] in self?.updateStatusItem() }
    server.start()
    updateStatusItem()

    refreshTimer = Timer.scheduledTimer(withTimeInterval: 300, repeats: true) { [weak self] _ in self?.refreshUsage() }
    DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in self?.refreshUsage() }
  }

  func applicationWillTerminate(_ note: Notification) {
    server.stop()
  }

  // -------- menu construction

  func buildMenu() {
    menu.delegate = self
    menu.addItem(statusInfoItem)
    menu.addItem(.separator())

    addAction(to: menu, "Open Website", #selector(openWebsite))

    let usageItem = NSMenuItem(title: "Accounts' Usage", action: nil, keyEquivalent: "")
    usageSubmenu.delegate = self
    let loading = NSMenuItem(title: "Loading…", action: nil, keyEquivalent: "")
    loading.isEnabled = false
    usageSubmenu.addItem(loading)
    usageItem.submenu = usageSubmenu
    menu.addItem(usageItem)

    menu.addItem(.separator())
    addAction(to: menu, "Restart Server", #selector(restartServer))
    loginItem = addAction(to: menu, "Start at Login", #selector(toggleLogin))
    menu.addItem(.separator())
    addAction(to: menu, "Quit cc-sessions", #selector(quit))
  }

  @discardableResult
  func addAction(to menu: NSMenu, _ title: String, _ sel: Selector) -> NSMenuItem {
    let item = NSMenuItem(title: title, action: sel, keyEquivalent: "")
    item.target = self
    menu.addItem(item)
    return item
  }

  // -------- state

  func updateStatusItem() {
    let title: String
    var warning = false
    if server.isRunning { title = "● Running · 127.0.0.1:\(PORT)" }
    else if server.externalRunning { title = "● Running (external) · :\(PORT)" }
    else if let e = server.lastError { title = "⚠ \(e)"; warning = true }
    else { title = "○ Stopped" }
    statusInfoItem.title = title
    statusInfoItem.isEnabled = false
    statusItem.button?.toolTip = "cc-sessions — \(title)"
    setStatusIcon(warning: warning) // a hard failure shows in the menu bar, not just on menu-open
  }

  func setStatusIcon(warning: Bool) {
    guard let btn = statusItem.button else { return }
    let symbol = warning ? "exclamationmark.triangle" : "list.bullet.rectangle"
    if #available(macOS 11.0, *),
       let img = NSImage(systemSymbolName: symbol, accessibilityDescription: "cc-sessions") {
      img.isTemplate = true
      btn.image = img
      btn.title = ""
    } else {
      btn.image = nil
      btn.title = warning ? "cc!" : "cc"
    }
  }

  func updateLoginItemState() {
    if #available(macOS 13.0, *) {
      loginItem.state = (SMAppService.mainApp.status == .enabled) ? .on : .off
      loginItem.isEnabled = true
      loginItem.title = "Start at Login"
    } else {
      loginItem.isEnabled = false
      loginItem.title = "Start at Login (needs macOS 13+)"
    }
  }

  // -------- usage

  @objc func refreshUsage() {
    guard let url = URL(string: "\(BASE_URL)/api/usage") else { return }
    var req = URLRequest(url: url)
    req.timeoutInterval = 20
    URLSession.shared.dataTask(with: req) { [weak self] data, _, _ in
      var rows: [(String, String)] = []
      if let data = data,
         let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
        let keys = obj.keys.sorted { a, b in
          if a == ".claude" { return true }
          if b == ".claude" { return false }
          return a < b
        }
        for k in keys {
          guard let u = obj[k] as? [String: Any] else { continue }
          rows.append((accountLabel(k), formatUsage(u)))
        }
      }
      DispatchQueue.main.async {
        self?.usageRows = rows
        self?.rebuildUsageSubmenu()
      }
    }.resume()
  }

  func rebuildUsageSubmenu() {
    usageSubmenu.removeAllItems()
    if usageRows.isEmpty {
      let msg = server.isRunning || server.externalRunning ? "No accounts / usage unavailable" : "Server not running"
      let i = NSMenuItem(title: msg, action: nil, keyEquivalent: "")
      i.isEnabled = false
      usageSubmenu.addItem(i)
    } else {
      for (label, text) in usageRows {
        let i = NSMenuItem(title: "\(label) — \(text)", action: nil, keyEquivalent: "")
        i.isEnabled = false
        usageSubmenu.addItem(i)
      }
    }
    usageSubmenu.addItem(.separator())
    addAction(to: usageSubmenu, "Refresh", #selector(refreshUsage))
  }

  // -------- NSMenuDelegate

  func menuWillOpen(_ menu: NSMenu) {
    if menu === self.menu {
      updateStatusItem()
      updateLoginItemState()
    } else if menu === usageSubmenu {
      refreshUsage()
    }
  }

  // -------- actions

  @objc func openWebsite() {
    if let url = URL(string: BASE_URL) { NSWorkspace.shared.open(url) }
  }

  @objc func restartServer() {
    server.restart()
    updateStatusItem()
  }

  @objc func toggleLogin() {
    guard #available(macOS 13.0, *) else { return }
    do {
      if SMAppService.mainApp.status == .enabled {
        try SMAppService.mainApp.unregister()
      } else {
        try SMAppService.mainApp.register()
      }
    } catch {
      let alert = NSAlert(error: error)
      alert.messageText = "Couldn't change Start-at-Login"
      alert.runModal()
    }
    updateLoginItemState()
  }

  @objc func quit() {
    server.stop()
    NSApp.terminate(nil)
  }
}

// -------------------------------------------------------------- bootstrap

let delegate = AppDelegate()
let app = NSApplication.shared
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
