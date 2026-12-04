import AppKit
import CoreGraphics

struct SmokeFailure: Error, CustomStringConvertible {
    let description: String
    init(_ description: String) { self.description = description }
}

struct Window {
    let id: CGWindowID
    let frame: CGRect
}

func visibleWindow(of pid: pid_t, matching expectedID: CGWindowID? = nil) -> Window? {
    let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[String: Any]] ?? []
    return windows.compactMap { info -> Window? in
        guard (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
              (info[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
              let id = (info[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
              expectedID == nil || id == expectedID,
              let bounds = info[kCGWindowBounds as String] as? NSDictionary,
              let frame = CGRect(dictionaryRepresentation: bounds as CFDictionary)
        else { return nil }
        return Window(id: id, frame: frame)
    }.max { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }
}

func waitFor<T>(_ description: String, timeout: TimeInterval = 10, result: () -> T?) throws -> T {
    let deadline = ProcessInfo.processInfo.systemUptime + timeout
    repeat {
        if let value = result() { return value }
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.05))
    } while ProcessInfo.processInfo.systemUptime < deadline
    throw SmokeFailure(description)
}

func capture(_ window: Window, _ state: String, _ directory: URL) throws {
    print("\(state) window=\(window.id) frame=\(window.frame)")
    guard CGPreflightScreenCaptureAccess() else {
        print("Screenshot unavailable: screen capture permission was denied.")
        return
    }
    let capture = Process()
    capture.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    capture.arguments = ["-x", "-o", "-l", String(window.id), directory.appendingPathComponent(state + ".png").path]
    try capture.run()
    capture.waitUntilExit()
    if capture.terminationStatus != 0 { throw SmokeFailure("Could not capture the \(state) window.") }
}

func drag(from start: CGPoint, to end: CGPoint, on screen: CGRect) throws {
    guard screen.contains(start), screen.contains(end),
          let source = CGEventSource(stateID: .hidSystemState),
          let down = CGEvent(mouseEventSource: source, mouseType: .leftMouseDown, mouseCursorPosition: start, mouseButton: .left),
          let up = CGEvent(mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: end, mouseButton: .left)
    else { throw SmokeFailure("Drag coordinates or event source are unavailable.") }
    down.post(tap: .cghidEventTap)
    defer { up.post(tap: .cghidEventTap) }
    Thread.sleep(forTimeInterval: 0.15)
    print("drag start=\(start) end=\(end) held=\(CGEventSource.buttonState(.combinedSessionState, button: .left))")
    for step in 1...8 {
        let fraction = CGFloat(step) / 8
        let point = CGPoint(x: start.x + (end.x - start.x) * fraction, y: start.y + (end.y - start.y) * fraction)
        guard let movement = CGEvent(mouseEventSource: source, mouseType: .leftMouseDragged, mouseCursorPosition: point, mouseButton: .left)
        else { throw SmokeFailure("Could not create a mouse drag event.") }
        movement.post(tap: .cghidEventTap)
        Thread.sleep(forTimeInterval: 0.04)
    }
}

func run() throws -> Bool {
    guard CommandLine.arguments.count == 4 else {
        throw SmokeFailure("Pass the installed Praxis.app, disposable home, and evidence directory.")
    }
    let bundle = URL(fileURLWithPath: CommandLine.arguments[1]).standardizedFileURL
    let home = URL(fileURLWithPath: CommandLine.arguments[2], isDirectory: true)
    let evidence = URL(fileURLWithPath: CommandLine.arguments[3], isDirectory: true)
    let display = CGDisplayBounds(CGMainDisplayID())
    let sessionAvailable = CGSessionCopyCurrentDictionary() != nil && !display.isEmpty
    let canPost = CGPreflightPostEventAccess()
    print("Graphical session=\(sessionAvailable) post events=\(canPost) accessibility=\(AXIsProcessTrusted()) screen capture=\(CGPreflightScreenCaptureAccess())")
    guard sessionAvailable, canPost else {
        print("::warning::macOS window gesture smoke blocked by the runner's graphical session or mouse-event permission.")
        return false
    }

    var environment = ProcessInfo.processInfo.environment
    environment["HOME"] = home.path
    environment["CFFIXED_USER_HOME"] = home.path
    environment["HERMES_HOME"] = home.appendingPathComponent(".hermes").path
    environment["CODEX_HOME"] = home.appendingPathComponent(".codex").path
    let config = NSWorkspace.OpenConfiguration()
    config.activates = true
    config.createsNewApplicationInstance = true
    config.environment = environment
    var launch: Result<NSRunningApplication, Error>?
    NSWorkspace.shared.openApplication(at: bundle, configuration: config) { app, error in
        DispatchQueue.main.async {
            launch = app.map { .success($0) } ?? .failure(error ?? SmokeFailure("Praxis did not launch."))
        }
    }
    let application = try waitFor("Praxis did not report its launch.", timeout: 20) { launch }.get()
    guard application.bundleURL?.standardizedFileURL == bundle else {
        throw SmokeFailure("Launch Services selected a different application bundle.")
    }
    defer {
        application.terminate()
        _ = try? waitFor("The fixture did not exit.") { application.isTerminated ? true : nil }
    }
    let pid = application.processIdentifier
    let fresh = try waitFor("The exact packaged Praxis window did not become visible.", timeout: 30) {
        application.isActive ? visibleWindow(of: pid) : nil
    }
    try capture(fresh, "fresh", evidence)
    let origin = fresh.frame.origin
    let titlePoint = CGPoint(x: max(origin.x + 180, display.minX + 30), y: origin.y + 14)
    try drag(from: titlePoint, to: CGPoint(x: titlePoint.x + 50, y: titlePoint.y + 45), on: display)
    let moved = try waitFor("The native titlebar drag did not move the window.") {
        guard let window = visibleWindow(of: pid, matching: fresh.id), window.frame.size == fresh.frame.size,
              abs(window.frame.minX - origin.x) + abs(window.frame.minY - origin.y) >= 30 else { return nil as Window? }
        return window
    }
    try capture(moved, "moved", evidence)
    let leftEdge = CGPoint(x: moved.frame.minX + 1, y: moved.frame.midY)
    let rightEdge = CGPoint(x: moved.frame.maxX - 1, y: moved.frame.midY)
    let edge = display.contains(leftEdge) ? leftEdge : rightEdge
    let inward = edge.x < moved.frame.midX ? 80.0 : -80.0
    try drag(from: edge, to: CGPoint(x: edge.x + inward, y: edge.y), on: display)
    let resized = try waitFor("The native frame drag did not narrow the window.") {
        guard let window = visibleWindow(of: pid, matching: fresh.id), window.frame.width <= moved.frame.width - 30 else { return nil as Window? }
        return window
    }
    try capture(resized, "resized", evidence)
    print("Native titlebar drag and independent edge resize passed.")
    return true
}

do {
    let passed = try run()
    print(passed ? "result=passed" : "result=blocked")
} catch {
    print("result=failed")
    FileHandle.standardError.write(Data("macOS window smoke failed: \(error)\n".utf8))
    exit(1)
}
