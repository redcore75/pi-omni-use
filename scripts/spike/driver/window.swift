// 드라이버 시험(A-3)의 macOS용 시험 창. 드라이버와 관계없이 실제로 일어난 일을 기록한다.
// window.ps1과 같은 파일을 쓴다. state.json은 틱마다 쓰고, command.json은 {"id": n, "name": "..."} 요청 하나를 담는다.
// 좌표는 드라이버와 같이 주 화면 왼쪽 위가 원점인 point다.
import AppKit
import Carbon

let args = CommandLine.arguments
guard args.count >= 4 else { exit(2) }
let parentPid = Int32(args[3]) ?? 0
let layoutPath = args[1]
let dir = URL(fileURLWithPath: args[2])
let hidden = args.contains("--hidden")

struct Item: Decodable {
  let id: String
  let kind: String
  let text: String
  let rect: [CGFloat]
}
struct Layout: Decodable {
  let title: String
  let width: CGFloat
  let height: CGFloat
  let password: String
  let items: [Item]
}

func fail(_ message: String) -> Never {
  try? message.write(to: dir.appendingPathComponent("error.txt"), atomically: true, encoding: .utf8)
  exit(1)
}

final class FlippedView: NSView {
  override var isFlipped: Bool { true }
}

final class TrialButton: NSButton {
  var onRelease: (() -> Void)?
  // NSButton은 마우스를 뗄 때까지 이 안에서 기다린다
  override func mouseDown(with event: NSEvent) {
    super.mouseDown(with: event)
    onRelease?()
  }
}

final class CoverView: NSView {
  var onPress: (() -> Void)?
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
  override func mouseDown(with event: NSEvent) { onPress?() }
}

final class Trial: NSObject, NSApplicationDelegate, NSWindowDelegate, NSTableViewDataSource, NSTableViewDelegate {
  let layout: Layout
  // 창의 둥근 모서리가 표시점을 자르지 않게 여백을 둔다
  let margin: CGFloat = 40
  let window: NSWindow
  let area: FlippedView
  var views: [String: NSView] = [:]
  let name = NSTextField()
  let password = NSSecureTextField()
  let body = NSTextView()
  let table = NSTableView()
  var cover: NSWindow?

  var tick = 0
  var command = 0
  var waiting: (id: Int, done: () -> Bool)?
  var clicks: [String: Int] = [:]
  var keys: [String] = []
  var drops = 0
  var doubleClicks = 0
  var coverClicks = 0
  var limited = false
  var late = false
  let firstSource = TISCopyCurrentKeyboardInputSource().takeRetainedValue()
  var sourceChanged = false

  init(_ layout: Layout) {
    self.layout = layout
    let size = NSSize(width: layout.width + margin * 2, height: layout.height + margin * 2)
    window = NSWindow(
      contentRect: NSRect(origin: .zero, size: size), styleMask: [.titled, .closable, .miniaturizable],
      backing: .buffered, defer: false)
    area = FlippedView(frame: NSRect(x: margin, y: margin, width: layout.width, height: layout.height))
    super.init()
    window.title = layout.title
    window.isReleasedWhenClosed = false
    window.delegate = self
    // 창 높이를 줄이면 아래쪽이 잘리게 한다
    area.autoresizingMask = [.minYMargin]
    window.contentView?.addSubview(area)
    for item in layout.items { add(item) }
    addMarks()
  }

  // MARK: 배치

  func frame(_ rect: [CGFloat]) -> NSRect { NSRect(x: rect[0], y: rect[1], width: rect[2], height: rect[3]) }

  func button(_ id: String, _ text: String, _ rect: NSRect) -> TrialButton {
    let button = TrialButton(title: text, target: self, action: #selector(pressed(_:)))
    button.bezelStyle = .regularSquare
    button.identifier = NSUserInterfaceItemIdentifier(id)
    button.frame = rect
    return button
  }

  func add(_ item: Item) {
    let rect = frame(item.rect)
    let view: NSView
    switch item.kind {
    case "button":
      view = button(item.id, item.text, rect)
    case "list":
      let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("item"))
      column.width = rect.width - 40
      table.addTableColumn(column)
      table.headerView = nil
      table.dataSource = self
      table.delegate = self
      table.target = self
      table.doubleAction = #selector(doubleClicked)
      table.setAccessibilityLabel(item.text)
      view = scroller(table, rect)
    case "multiline":
      body.frame = NSRect(origin: .zero, size: rect.size)
      body.autoresizingMask = [.width]
      body.isVerticallyResizable = true
      body.isRichText = false
      // 입력한 글자를 앱이 바꾸면 드라이버의 잘못과 구분할 수 없다
      body.isAutomaticQuoteSubstitutionEnabled = false
      body.isAutomaticDashSubstitutionEnabled = false
      body.isAutomaticTextReplacementEnabled = false
      body.isAutomaticSpellingCorrectionEnabled = false
      body.setAccessibilityLabel(item.text)
      view = scroller(body, rect)
    default:
      let field = item.kind == "password" ? password : name
      if item.kind == "password" { field.stringValue = layout.password }
      field.setAccessibilityLabel(item.text)
      field.frame = rect
      view = field
    }
    views[item.id] = view
    area.addSubview(view)
  }

  func scroller(_ content: NSView, _ rect: NSRect) -> NSScrollView {
    let scroll = NSScrollView(frame: rect)
    scroll.hasVerticalScroller = true
    scroll.documentView = content
    return scroll
  }

  /// 캡처의 픽셀을 실제 좌표와 잇는 표시점. 화면 색 공간의 순수한 자홍색을 써야 캡처에서도 같은 값이 나온다
  func addMarks() {
    let space = NSScreen.screens.first?.colorSpace ?? .sRGB
    let color = NSColor(colorSpace: space, components: [1, 0, 1, 1], count: 4)
    for origin in [NSPoint.zero, NSPoint(x: layout.width - 12, y: layout.height - 12)] {
      let mark = NSBox(frame: NSRect(origin: origin, size: NSSize(width: 12, height: 12)))
      mark.boxType = .custom
      mark.borderWidth = 0
      mark.fillColor = color
      mark.setAccessibilityElement(false)
      area.addSubview(mark)
    }
  }

  func numberOfRows(in tableView: NSTableView) -> Int { 60 }

  func tableView(_ tableView: NSTableView, viewFor column: NSTableColumn?, row: Int) -> NSView? {
    let label = layout.items.first { $0.kind == "list" }?.text ?? ""
    return NSTextField(labelWithString: String(format: "%@ %02d", label, row + 1))
  }

  // MARK: 기록

  @objc func pressed(_ sender: NSButton) {
    let id = sender.identifier?.rawValue ?? ""
    clicks[id, default: 0] += 1
    if id == "slow" { Thread.sleep(forTimeInterval: 4) }
    if id == "save" && late {
      late = false
      DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [self] in swap(label("saveAs")) }
    }
  }

  @objc func doubleClicked() { doubleClicks += 1 }

  @objc func menuSave() { record("S, Command") }

  func record(_ key: String) { if keys.count < 50 { keys.append(key) } }

  func record(_ event: NSEvent) {
    var parts = [event.charactersIgnoringModifiers?.uppercased() ?? ""]
    let flags = event.modifierFlags
    if flags.contains(.shift) { parts.append("Shift") }
    if flags.contains(.control) { parts.append("Control") }
    if flags.contains(.option) { parts.append("Alt") }
    if flags.contains(.command) { parts.append("Command") }
    record(parts.joined(separator: ", "))
  }

  /// AppKit의 화면 좌표(왼쪽 아래 원점)를 왼쪽 위 원점으로 바꾼다
  func flip(_ rect: NSRect) -> [String: CGFloat] {
    let top = NSScreen.screens.first?.frame.maxY ?? 0
    return ["x": rect.minX, "y": top - rect.maxY, "width": rect.width, "height": rect.height]
  }

  func screenRect(_ view: NSView) -> NSRect { window.convertToScreen(view.convert(view.bounds, to: nil)) }

  /// Windows의 가상 키 번호로 맞춘다
  func held() -> [Int] {
    let state = CGEventSourceStateID.combinedSessionState
    var found: [Int] = []
    for (button, code) in [(CGMouseButton.left, 1), (.right, 2), (.center, 4)]
    where CGEventSource.buttonState(state, button: button) { found.append(code) }
    let flags = CGEventSource.flagsState(state)
    for (flag, code) in [
      (CGEventFlags.maskShift, 16), (.maskControl, 17), (.maskAlternate, 18), (.maskCommand, 91),
    ] where flags.contains(flag) { found.append(code) }
    return found
  }

  /// 판정이 눌린 상태를 기록한 뒤에만 부른다
  func release() {
    let at = CGEvent(source: nil)?.location ?? .zero
    let buttons: [Int: (CGEventType, CGMouseButton)] = [
      1: (.leftMouseUp, .left), 2: (.rightMouseUp, .right), 4: (.otherMouseUp, .center),
    ]
    let modifiers: [Int: [CGKeyCode]] = [16: [56, 60], 17: [59, 62], 18: [58, 61], 91: [55, 54]]
    for code in held() {
      if let (type, button) = buttons[code] {
        CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: at, mouseButton: button)?
          .post(tap: .cghidEventTap)
      }
      for key in modifiers[code] ?? [] {
        let up = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: false)
        up?.flags = []
        up?.post(tap: .cghidEventTap)
      }
    }
  }

  // MARK: 입력 소스

  func isKorean(_ source: TISInputSource) -> Bool {
    guard let pointer = TISGetInputSourceProperty(source, kTISPropertyInputSourceLanguages) else { return false }
    let languages = Unmanaged<CFArray>.fromOpaque(pointer).takeUnretainedValue() as? [String]
    return languages?.first == "ko"
  }

  func ime() -> String { isKorean(TISCopyCurrentKeyboardInputSource().takeRetainedValue()) ? "native" : "alpha" }

  /// 사용자가 켜 둔 입력 소스 안에서만 고른다. 없으면 바꾸지 않고, 판정이 미확인으로 적는다
  func selectSource(korean: Bool) {
    let filter =
      [
        kTISPropertyInputSourceCategory as String: kTISCategoryKeyboardInputSource as String,
        kTISPropertyInputSourceIsSelectCapable as String: true,
      ] as CFDictionary
    let sources = TISCreateInputSourceList(filter, false)?.takeRetainedValue() as? [TISInputSource] ?? []
    let ascii = TISCopyCurrentASCIICapableKeyboardInputSource().takeRetainedValue()
    guard let source = korean ? sources.first(where: isKorean) : ascii else { return }
    sourceChanged = true
    TISSelectInputSource(source)
  }

  // MARK: 명령

  func swap(_ text: String) {
    guard let old = views["swap"] else { return }
    let new = button("swap", text, old.frame)
    old.removeFromSuperview()
    area.addSubview(new)
    views["swap"] = new
  }

  func removeCover() {
    cover?.orderOut(nil)
    cover = nil
  }

  /// 왼쪽 위를 그대로 두고 내용의 높이만 바꾼다
  func resize(_ height: CGFloat) {
    let top = window.frame.maxY
    var frame = window.frameRect(
      forContentRect: NSRect(x: 0, y: 0, width: layout.width + margin * 2, height: height + margin * 2))
    frame.origin = NSPoint(x: window.frame.minX, y: top - frame.height)
    window.setFrame(frame, display: true)
  }

  func label(_ id: String) -> String { layout.items.first { $0.id == id }?.text ?? "" }

  /// 돌려준 조건이 맞을 때 명령을 끝난 것으로 적는다
  func run(_ name: String) -> () -> Bool {
    switch name {
    case "reset":
      removeCover()
      if window.isMiniaturized { window.deminiaturize(nil) }
      swap(label("swap"))
      (limited, late) = (false, false)
      resize(layout.height)
      (clicks, keys, drops, doubleClicks, coverClicks) = ([:], [], 0, 0, 0)
      self.name.stringValue = ""
      body.string = ""
      table.deselectAll(nil)
      table.scrollRowToVisible(0)
      return { [self] in hidden || (window.isVisible && !window.isMiniaturized) }
    // 제품 시나리오(product.ts)의 상황. X11에는 없다
    case "duplicate": swap(label("save"))
    case "limit": limited = true
    case "late": late = true
    // 아래 여백까지 줄여 놓기 버튼의 중간에서 자른다
    case "shrink": resize(layout.height - 150)
    case "swap-same": swap(label("swap"))
    case "swap-other": swap(label("saveAs"))
    case "minimize":
      window.miniaturize(nil)
      return { [self] in window.isMiniaturized }
    case "cover":
      guard let save = views["save"] else { break }
      let panel = NSPanel(
        contentRect: screenRect(save).insetBy(dx: -10, dy: -10), styleMask: [.borderless, .nonactivatingPanel],
        backing: .buffered, defer: false)
      let view = CoverView()
      view.onPress = { [weak self] in self?.coverClicks += 1 }
      panel.title = "cover"
      panel.isReleasedWhenClosed = false
      panel.hidesOnDeactivate = false
      panel.level = .floating
      panel.backgroundColor = .systemYellow
      panel.contentView = view
      panel.orderFrontRegardless()
      cover = panel
    case "focus-body":
      NSApp.activate(ignoringOtherApps: true)
      window.makeKeyAndOrderFront(nil)
      window.makeFirstResponder(body)
    case "ime-native": selectSource(korean: true)
    case "ime-alpha": selectSource(korean: false)
    case "release": release()
    case "close": close()
    default: fail("unknown command: \(name)")
    }
    return { true }
  }

  func close() -> Never {
    if sourceChanged { TISSelectInputSource(firstSource) }
    exit(0)
  }

  func step() {
    if getppid() != parentPid { close() }
    if limited && name.stringValue.count > 3 { name.stringValue = String(name.stringValue.prefix(3)) }
    if let current = waiting {
      if current.done() {
        command = current.id
        waiting = nil
      }
    } else if let data = try? Data(contentsOf: dir.appendingPathComponent("command.json")),
      let request = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let id = request["id"] as? Int, let name = request["name"] as? String, id > command
    {
      waiting = (id, run(name))
    }
    write()
  }

  func write() {
    tick += 1
    let session = CGSessionCopyCurrentDictionary() as? [String: Any]
    let locked = session?["CGSSessionScreenIsLocked"] as? Bool ?? false

    let cursor = flip(NSRect(origin: NSEvent.mouseLocation, size: .zero))
    let state: [String: Any] = [
      "tick": tick,
      "command": command,
      "pid": Int(getpid()),
      "visible": window.isVisible,
      "foreground": NSApp.isActive && window.isKeyWindow,
      // 잠기면 앞에 있는 앱을 0으로 적는다
      "foregroundId": locked ? 0 : Int(NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0),
      "dpi": 96 * window.backingScaleFactor,
      "cursor": ["x": cursor["x"], "y": cursor["y"]],
      "held": held(),
      "ime": ime(),
      "clicks": clicks,
      "keys": keys,
      "drops": drops,
      "doubleClicks": doubleClicks,
      "coverClicks": coverClicks,
      "name": name.stringValue,
      "body": body.string,
      "passwordChanged": password.stringValue != layout.password,
      "listTop": max(0, table.rows(in: table.visibleRect).location),
      "client": flip(screenRect(area)),
      "rects": views.mapValues { flip(screenRect($0)) },
    ]
    guard let data = try? JSONSerialization.data(withJSONObject: state) else { fail("state") }
    try? data.write(to: dir.appendingPathComponent("state.json"), options: .atomic)
  }

  // MARK: 시작과 끝

  func menu() -> NSMenu {
    let main = NSMenu()
    func group(_ title: String, _ items: [(String, Selector, String)]) {
      let menu = NSMenu(title: title)
      for (text, action, key) in items { menu.addItem(withTitle: text, action: action, keyEquivalent: key) }
      let holder = NSMenuItem()
      holder.submenu = menu
      main.addItem(holder)
    }
    group("시험", [("시험 창 닫기", #selector(NSApplication.terminate(_:)), "q")])
    group("파일", [("시험 저장", #selector(menuSave), "s")])
    group(
      "편집",
      [
        ("오려두기", #selector(NSText.cut(_:)), "x"), ("복사", #selector(NSText.copy(_:)), "c"),
        ("붙여넣기", #selector(NSText.paste(_:)), "v"), ("모두 선택", #selector(NSText.selectAll(_:)), "a"),
      ])
    return main
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    (views["grab"] as? TrialButton)?.onRelease = { [self] in
      guard let drop = views["drop"] else { return }
      if screenRect(drop).contains(NSEvent.mouseLocation) { drops += 1 }
    }
    NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [self] event in
      record(event)
      return event
    }
    if let screen = NSScreen.screens.first {
      window.setFrameTopLeftPoint(NSPoint(x: 60, y: screen.visibleFrame.maxY - 20))
    }
    if !hidden {
      NSApp.mainMenu = menu()
      window.makeKeyAndOrderFront(nil)
      NSApp.activate(ignoringOtherApps: true)
    }
    let timer = Timer(timeInterval: 0.1, repeats: true) { [self] _ in step() }
    // 버튼을 누르고 있는 동안에도 기록한다
    RunLoop.main.add(timer, forMode: .common)
  }

  func windowWillClose(_ notification: Notification) { close() }
  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply { close() }
}

guard let data = FileManager.default.contents(atPath: layoutPath),
  let layout = try? JSONDecoder().decode(Layout.self, from: data)
else { fail("window.json을 읽지 못했습니다") }

let app = NSApplication.shared
app.setActivationPolicy(hidden ? .prohibited : .regular)
let trial = Trial(layout)
app.delegate = trial
app.run()
