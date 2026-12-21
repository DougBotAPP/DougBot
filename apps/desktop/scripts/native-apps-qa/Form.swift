import AppKit

private func epochNanos(_ date: Date) -> UInt64 {
    UInt64(date.timeIntervalSince1970 * 1_000_000_000)
}

final class TestForm: NSObject {
    let draft = NSTextField(frame: NSRect(x: 24, y: 120, width: 312, height: 26))
    let apply = NSButton(title: "Apply", target: nil, action: nil)
    let cancel = NSButton(title: "Cancel", target: nil, action: nil)
    let receipt = NSTextField(labelWithString: "Ready")
    let content = NSView(frame: NSRect(x: 0, y: 0, width: 360, height: 180))
    let output: String
    var clicks = 0

    init(output: String) {
        self.output = output
        super.init()
        draft.setAccessibilityLabel("Draft")
        draft.cell?.setAccessibilityLabel("Draft")
        apply.frame = NSRect(x: 24, y: 68, width: 150, height: 32)
        apply.target = self
        apply.setAccessibilityLabel("Apply")
        apply.cell?.setAccessibilityLabel("Apply")
        apply.action = #selector(submit)
        cancel.frame = NSRect(x: 186, y: 68, width: 150, height: 32)
        cancel.target = self
        cancel.setAccessibilityLabel("Cancel")
        cancel.cell?.setAccessibilityLabel("Cancel")
        cancel.action = #selector(refuse)
        receipt.frame = NSRect(x: 24, y: 20, width: 312, height: 24)
        for control in [draft, apply, cancel, receipt] as [NSControl] {
            content.addSubview(control)
        }
        for (control, name) in [(draft as NSView, "Draft"), (apply as NSView, "Apply"), (cancel as NSView, "Cancel")] {
            let area = NSTrackingArea(rect: control.bounds, options: [.mouseEnteredAndExited, .activeAlways],
                                      owner: self, userInfo: ["label": name])
            control.addTrackingArea(area)
        }
        report()
    }

    func recordTime(_ suffix: String) {
        let nanos = epochNanos(Date())
        try! String(nanos).write(toFile: output + suffix, atomically: true, encoding: .utf8)
    }

    func entered(_ label: String, at location: NSPoint, primaryTop: CGFloat) {
        recordTime(".entered_at")
        let position = "\(Int(location.x.rounded())) \(Int((primaryTop - location.y).rounded()))"
        try! position.write(toFile: output + ".position", atomically: true, encoding: .utf8)
        try! label.write(toFile: output + ".hover", atomically: true, encoding: .utf8)
    }

    @objc func mouseEntered(with event: NSEvent) {
        guard let label = event.trackingArea?.userInfo?["label"] as? String,
              let window = event.window, let primary = NSScreen.screens.first else { return }
        entered(label, at: window.convertPoint(toScreen: event.locationInWindow), primaryTop: primary.frame.maxY)
    }

    // A CoreGraphics warp need not deliver mouseEntered. Observe the actual system
    // cursor independently and record only transitions into a control's screen rect.
    // A preceding fixture can leave the cursor over this window before it appears.
    // Record its initial control so the first hover must target a different one.
    private var last: NSPoint?
    @objc func sampleCursor(_ timer: Timer) {
        guard let window = content.window else { return }
        let point = NSEvent.mouseLocation
        guard point != last, let primary = NSScreen.screens.first else { return }
        last = point
        let local = window.convertPoint(fromScreen: point)
        for (control, label) in [(self.draft as NSView, "Draft"), (self.apply as NSView, "Apply"),
                                  (self.cancel as NSView, "Cancel")] {
            if control.bounds.contains(control.convert(local, from: nil)) {
                self.entered(label, at: point, primaryTop: primary.frame.maxY)
                break
            }
        }
    }

    @objc func refuse() {
        receipt.stringValue = "Cancelled"
        report()
    }

    @objc func submit() {
        recordTime(".clicked_at")
        clicks += 1
        receipt.stringValue = "Applied \(clicks): \(draft.stringValue)"
        report()
    }

    func report() {
        receipt.setAccessibilityLabel(receipt.stringValue)
        receipt.cell?.setAccessibilityLabel(receipt.stringValue)
        try! receipt.stringValue.write(toFile: output, atomically: true, encoding: .utf8)
    }
}

let arguments = CommandLine.arguments
if arguments.count == 2 && arguments[1] == "--trusted" {
    print(AXIsProcessTrusted() ? "trusted" : "denied")
    exit(0)
}
guard arguments.count == 3 else { exit(64) }
let selfTest = arguments[1] == "--self-test"
if !selfTest {
    let environment = ProcessInfo.processInfo.environment
    guard environment["GITHUB_ACTIONS"] == "true", environment["RUNNER_ENVIRONMENT"] == "github-hosted",
          arguments[1].hasPrefix("NativeQa"), AXIsProcessTrusted() else { exit(77) }
}
let app = NSApplication.shared
app.setActivationPolicy(selfTest ? .prohibited : .regular)
let form = TestForm(output: arguments[2])
let window = NSWindow(contentRect: form.content.frame, styleMask: [.titled, .closable], backing: .buffered, defer: false)
window.title = selfTest ? "NativeQa" : arguments[1]
window.contentView = form.content
if selfTest {
    func check(_ matches: Bool, _ message: String) {
        guard matches else {
            print("AppKit verification failed: \(message)")
            exit(1)
        }
    }
    check(form.draft.accessibilityLabel() == "Draft", "field label")
    func verifyTime(_ suffix: String, since start: Date) throws {
        let text = try String(contentsOfFile: arguments[2] + suffix, encoding: .utf8)
        let recorded = UInt64(text) ?? 0
        check(recorded >= epochNanos(start) && recorded <= epochNanos(Date()), "event time")
    }
    let beforeHover = Date()
    form.entered("Draft", at: NSPoint(x: -56, y: 1200), primaryTop: 900)
    try verifyTime(".entered_at", since: beforeHover)
    let position = try String(contentsOfFile: arguments[2] + ".position", encoding: .utf8)
    let hovered = try String(contentsOfFile: arguments[2] + ".hover", encoding: .utf8)
    check(position == "-56 -300" && hovered == "Draft", "pointer on a secondary display")
    for suffix in [".position", ".hover"] {
        try FileManager.default.removeItem(atPath: arguments[2] + suffix)
    }
    let button = NSAccessibility.unignoredDescendant(of: form.apply) as? NSAccessibilityProtocol
    let cancel = NSAccessibility.unignoredDescendant(of: form.cancel) as? NSAccessibilityProtocol
    let field = NSAccessibility.unignoredDescendant(of: form.draft) as? NSAccessibilityProtocol
    let status = NSAccessibility.unignoredDescendant(of: form.receipt) as? NSAccessibilityProtocol
    check(field?.accessibilityRole() == .textField, "field role")
    check(field?.accessibilityLabel() == "Draft", "accessible field label")
    check(button?.accessibilityLabel() == "Apply", "accessible button label")
    check(cancel?.accessibilityRole() == .button && cancel?.accessibilityLabel() == "Cancel", "cancel button")
    check(button?.accessibilityRole() == .button, "button role \(String(describing: button?.accessibilityRole()))")
    for round in 1...10 {
        let value = "Café \(round)"
        field?.setAccessibilityValue(value)
        check(form.draft.stringValue == value, "set value")
        let beforeClick = Date()
        form.apply.performClick(nil)
        try verifyTime(".clicked_at", since: beforeClick)
        let expected = "Applied \(round): \(value)"
        let reported = try String(contentsOfFile: arguments[2], encoding: .utf8)
        check(reported == expected, "receipt \(reported)")
        check(form.receipt.accessibilityLabel() == expected, "receipt label")
        check(status?.accessibilityLabel() == expected, "accessible receipt")
    }
    form.cancel.performClick(nil)
    let cancelled = try String(contentsOfFile: arguments[2], encoding: .utf8)
    check(cancelled == "Cancelled" && form.clicks == 10, "cancel did not submit")
    print("AppKit in-process AX values, performClick and receipts: 10/10, cancel verified")
    exit(0)
}
window.center()
DispatchQueue.main.async {
    window.makeKeyAndOrderFront(nil)
    if #available(macOS 14.0, *) {
        app.activate()
    } else {
        app.activate(ignoringOtherApps: true)
    }
    let cursorTimer = Timer.scheduledTimer(timeInterval: 0.008, target: form, selector: #selector(TestForm.sampleCursor(_:)),
                         userInfo: nil, repeats: true)
    cursorTimer.fire()
    form.recordTime(".cursor-ready")
}
app.run()
