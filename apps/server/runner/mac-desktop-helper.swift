#!/usr/bin/env swift
import AppKit
import ApplicationServices
import CoreImage
import CoreMedia
import Foundation
import ScreenCaptureKit
import UniformTypeIdentifiers

typealias Object = [String: Any]

struct Failure: Error {
    let code: String
    let message: String

    init(_ code: String, _ message: String) {
        self.code = code
        self.message = message
    }
}

let invalid = Failure("bad_request", "Invalid macOS desktop command or parameters.")
let unavailable = Failure("desktop_unavailable", "macOS could not complete this request.")
let stale = Failure("not_found", "The Mac window or control changed. Read the screen again before starting a new plan.")
let unsupported = Failure("unsupported", "This control does not support the requested action.")
let unconfirmed = Failure("not_found", "The app did not confirm the requested change. Read the screen again.")
let protectedTarget = Failure("not_allowed", "The person at this Mac must operate this control.")

// Speech 35xx ships with the macOS 26 SDK. A new compiler can target an older SDK.
#if compiler(>=6.2) && canImport(Speech, _version: 3500)
@preconcurrency import AVFAudio
import Speech

@available(macOS 26, *)
func transcribe<Module: SpeechModule>(_ module: Module, text: @escaping (Module.Result) -> AttributedString) async throws {
    guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [module]),
          let source = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 24000, channels: 1, interleaved: false),
          let converter = AVAudioConverter(from: source, to: format),
          let frame = AVAudioPCMBuffer(pcmFormat: source, frameCapacity: 480),
          let samples = frame.int16ChannelData?[0] else { throw unavailable }
    frame.frameLength = 480
    let analyzer = SpeechAnalyzer(modules: [module])
    try await analyzer.prepareToAnalyze(in: format)
    let (input, continuation) = AsyncStream<AnalyzerInput>.makeStream()
    try await analyzer.start(inputSequence: input)
    // Give dictation a silent baseline before the first syllable. Feed it
    // directly to the analyzer so this adds no wall-clock wait to capture.
    let warmup = AVAudioFrameCount(format.sampleRate / 2)
    if let silence = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: warmup) {
        silence.frameLength = warmup
        for buffer in UnsafeMutableAudioBufferListPointer(silence.mutableAudioBufferList) {
            if let bytes = buffer.mData { memset(bytes, 0, Int(buffer.mDataByteSize)) }
        }
        continuation.yield(AnalyzerInput(buffer: silence))
    }
    reply(["ready": true])
    // Each volatile result replaces the current hypothesis. A final closes that range.
    let output = Task {
        do {
            var previous = ""
            for try await result in module.results {
                let value = String(text(result).characters).trimmingCharacters(in: .whitespacesAndNewlines)
                guard !value.isEmpty, result.isFinal || value != previous else { continue }
                reply([result.isFinal ? "final" : "partial": value])
                previous = result.isFinal ? "" : value
            }
        } catch {
            exit(1)
        }
    }
    // A finalization may need more input. Never block the PCM reader waiting
    // for it. Serialize requests so that a busy analyzer cannot build a backlog.
    let (pauses, signal) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
    let finalizer = Task {
        for await _ in pauses { try await analyzer.finalize(through: nil) }
    }
    do {
        var quietFrames = 18
        for try await line in FileHandle.standardInput.bytes.lines {
            guard line.utf8.count == 1280, let data = Data(base64Encoded: line), data.count == 960 else { continue }
            data.copyBytes(to: UnsafeMutableRawBufferPointer(start: samples, count: 960))
            guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(format.sampleRate / 50)) else { throw unavailable }
            var supplied = false
            let status = converter.convert(to: buffer, error: nil) { _, flag in
                if supplied {
                    flag.pointee = .noDataNow
                    return nil
                }
                supplied = true
                flag.pointee = .haveData
                return frame
            }
            guard status != .error else { throw unavailable }
            if buffer.frameLength > 0 { continuation.yield(AnalyzerInput(buffer: buffer)) }

            // Dictation can otherwise wait several seconds after speech. Ask once
            // after 360 ms below roughly -35 dBFS. In noise, rely on Apple’s endpoint.
            if UnsafeBufferPointer(start: samples, count: 480).contains(where: { $0.magnitude > 583 }) {
                quietFrames = 0
            } else if quietFrames < 18 {
                quietFrames += 1
                if quietFrames == 18 { signal.yield(()) }
            }
        }
        signal.finish()
        continuation.finish()
        try await finalizer.value
        try await analyzer.finalizeAndFinishThroughEndOfInput()
        await output.value
    } catch {
        exit(1)
    }
}
#endif

if CommandLine.arguments.dropFirst().first == "--transcribe" {
    #if compiler(>=6.2) && canImport(Speech, _version: 3500)
    if #available(macOS 26, *), CommandLine.arguments.count == 3,
       ["pt-BR", "en-US"].contains(CommandLine.arguments[2]) {
        let locale = Locale(identifier: CommandLine.arguments[2])
        // AssetInventory can report .supported even for locally installed dictation.
        // Match the exact language and region and never request an installation.
        if SpeechTranscriber.isAvailable,
           let installed = await SpeechTranscriber.installedLocales.first(where: { $0.language == locale.language }),
           let _ = try? await transcribe(SpeechTranscriber(locale: installed, preset: .progressiveTranscription), text: { $0.text }) {
            exit(0)
        }
        if let installed = await DictationTranscriber.installedLocales.first(where: { $0.language == locale.language }),
           let _ = try? await transcribe(DictationTranscriber(locale: installed, preset: .progressiveShortDictation), text: { $0.text }) {
            exit(0)
        }
    }
    #endif
    reply(["ready": false])
    exit(0)
}

let system = AXUIElementCreateSystemWide()
var inputStartedAt = ProcessInfo.processInfo.systemUptime

func integer(_ raw: Any?, _ range: ClosedRange<Int>) throws -> Int {
    guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
          range.contains(number.intValue), number.doubleValue == Double(number.intValue) else { throw invalid }
    return number.intValue
}

func text(_ raw: Any?, max: Int = 4000, empty: Bool = false) throws -> String {
    guard let value = raw as? String, value.utf16.count <= max, !value.contains("\0"),
          empty || !value.isEmpty else { throw invalid }
    return value
}

func screenSize() -> [String: Int] {
    let bounds = CGDisplayBounds(CGMainDisplayID())
    return ["width": Int(bounds.width), "height": Int(bounds.height)]
}

let inputEvents: [CGEventType] = [.mouseMoved, .leftMouseDown, .rightMouseDown, .otherMouseDown,
                                  .leftMouseDragged, .rightMouseDragged, .scrollWheel, .keyDown, .flagsChanged]

func idleSeconds() -> Double {
    inputEvents.map { CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: $0) }.min() ?? 0
}

func checkInput() throws {
    let elapsed = ProcessInfo.processInfo.systemUptime - inputStartedAt
    guard idleSeconds() >= elapsed else {
        throw Failure("user_interrupted", "Screen control stopped after physical input.")
    }
}

func requireAccessibility() throws {
    guard AXIsProcessTrusted() else {
        throw Failure("not_allowed", "Accessibility permission is required.")
    }
}

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
    return value
}

func axElement(_ value: CFTypeRef?) -> AXUIElement? {
    guard let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return (value as! AXUIElement)
}

func axBounds(_ position: CFTypeRef?, _ size: CFTypeRef?) -> CGRect? {
    guard let position, let size, CFGetTypeID(position) == AXValueGetTypeID(),
          CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
    var origin = CGPoint.zero
    var extent = CGSize.zero
    guard AXValueGetValue(position as! AXValue, .cgPoint, &origin), AXValueGetValue(size as! AXValue, .cgSize, &extent),
          [origin.x, origin.y, extent.width, extent.height].allSatisfy({ abs($0) < 1_000_000 }),
          extent.width > 0, extent.height > 0 else { return nil }
    return CGRect(origin: origin, size: extent).integral
}

func axTitle(_ element: AXUIElement) -> String {
    (attribute(element, kAXTitleAttribute) as? String) ?? (attribute(element, kAXDescriptionAttribute) as? String) ?? ""
}

func application(_ element: AXUIElement) throws -> NSRunningApplication {
    var pid: pid_t = 0
    guard AXUIElementGetPid(element, &pid) == .success, pid > 0,
          let app = NSRunningApplication(processIdentifier: pid) else { throw stale }
    return app
}

let reservedApps: Set<String> = ["app.dougbot.desktop", "com.apple.systempreferences", "com.apple.securityagent",
                                 "com.apple.usernotificationcenter", "com.apple.loginwindow", "com.apple.passwords"]

func checkApp(_ app: NSRunningApplication) throws {
    if reservedApps.contains(app.bundleIdentifier?.lowercased() ?? "") { throw protectedTarget }
}

func checkName(_ title: String) throws {
    let name = title.folding(options: [.diacriticInsensitive, .caseInsensitive], locale: Locale(identifier: "en_US_POSIX"))
        .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ".…")))
    if ["log out", "logout", "shut down", "shutdown", "restart", "reboot", "sleep", "lock screen", "switch user",
        "force quit", "sair", "encerrar sessao", "finalizar sessao", "desligar", "reiniciar", "repouso",
        "entrar em repouso", "bloquear tela", "trocar usuario"].contains(name)
        || name.hasPrefix("log out ") || name.hasPrefix("finalizar sessao ") || name.hasPrefix("encerrar sessao ") {
        throw protectedTarget
    }
}

func checkControl(_ element: AXUIElement) throws {
    guard (attribute(element, kAXSubroleAttribute) as? String) != "AXSecureTextField",
          (attribute(element, kAXEnabledAttribute) as? NSNumber)?.boolValue != false else { throw protectedTarget }
    try checkName(axTitle(element))
}

struct Target {
    let element: AXUIElement
    let bounds: CGRect
    let role: String
    let title: String

    func same(as other: Target) -> Bool {
        CFEqual(element, other.element) && role == other.role && title == other.title && bounds == other.bounds
    }

    func matches(_ current: AXUIElement) -> Bool {
        CFEqual(element, current) && role == (attribute(current, kAXRoleAttribute) as? String)
            && title == axTitle(current)
            && bounds == axBounds(attribute(current, kAXPositionAttribute), attribute(current, kAXSizeAttribute))
    }
}

struct Observation {
    let id = UUID().uuidString
    let front: AXUIElement
    let window: Target
    let focus: Target?
    let targets: [Target]
    let display = CGMainDisplayID()
    let screen = CGDisplayBounds(CGMainDisplayID())
}

var observed: Observation?

func verifiedObservation(_ request: Object) throws -> Observation {
    guard let saved = observed, request["observation"] as? String == saved.id,
          CGMainDisplayID() == saved.display, CGDisplayBounds(saved.display) == saved.screen,
          let front = axElement(attribute(system, kAXFocusedApplicationAttribute)), CFEqual(front, saved.front),
          let window = axElement(attribute(front, kAXFocusedWindowAttribute)), saved.window.matches(window) else { throw stale }
    try checkApp(application(front))
    return saved
}

let snapshotKeys = [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
                    kAXEnabledAttribute, kAXFocusedAttribute, kAXPositionAttribute, kAXSizeAttribute,
                    kAXValueAttribute, kAXChildrenAttribute]

func collect(_ element: AXUIElement, depth: Int, remaining: inout Int, nodes: inout [Object], targets: inout [Target]) {
    guard depth <= 12, remaining > 0 else { return }
    remaining -= 1
    var raw: CFArray?
    guard AXUIElementCopyMultipleAttributeValues(element, snapshotKeys as CFArray, AXCopyMultipleAttributeOptions(rawValue: 0), &raw) == .success,
          let values = raw as? [AnyObject], values.count == snapshotKeys.count else { return }
    let properties = Dictionary(uniqueKeysWithValues: zip(snapshotKeys, values))
    if let role = properties[kAXRoleAttribute] as? String {
        let title = (properties[kAXTitleAttribute] as? String) ?? (properties[kAXDescriptionAttribute] as? String) ?? ""
        let secure = (properties[kAXSubroleAttribute] as? String) == "AXSecureTextField"
        let enabled = !secure && (properties[kAXEnabledAttribute] as? NSNumber)?.boolValue != false
        var item: Object = ["role": role, "name": String(title.prefix(200)), "depth": depth, "enabled": enabled,
                            "focused": (properties[kAXFocusedAttribute] as? NSNumber)?.boolValue ?? false]
        if !secure, let value = properties[kAXValueAttribute] as? String, !value.isEmpty {
            item["value"] = String(value.prefix(500))
        }
        if ["AXCheckBox", "AXRadioButton"].contains(role), let value = properties[kAXValueAttribute] as? NSNumber,
           (0...1).contains(value.intValue) { item["checked"] = value.boolValue }
        if enabled, let bounds = axBounds(properties[kAXPositionAttribute], properties[kAXSizeAttribute]) {
            item["token"] = String(targets.count)
            targets.append(Target(element: element, bounds: bounds, role: role, title: title))
            item["bounds"] = ["x": Int(bounds.minX), "y": Int(bounds.minY), "width": Int(bounds.width), "height": Int(bounds.height)]
        }
        nodes.append(item)
        if secure { return }
    }
    if let children = properties[kAXChildrenAttribute] as? [AXUIElement] {
        for child in children {
            if remaining <= 0 { break }
            collect(child, depth: depth + 1, remaining: &remaining, nodes: &nodes, targets: &targets)
        }
    }
}

func look(_ request: Object = [:]) throws -> Object {
    try requireAccessibility()
    let previous = request["observation"] == nil ? nil : try verifiedObservation(request)
    var next: Observation?
    var targets: [Target] = []
    var nodes: [Object] = []
    var title = ""
    var appName = "Desktop"
    var dialog = false
    if let front = axElement(attribute(system, kAXFocusedApplicationAttribute)) {
        let app = try application(front)
        appName = app.localizedName ?? appName
        if !reservedApps.contains(app.bundleIdentifier?.lowercased() ?? ""),
           let window = axElement(attribute(front, kAXFocusedWindowAttribute)) {
            title = String(axTitle(window).prefix(500))
            let subrole = (attribute(window, kAXSubroleAttribute) as? String) ?? ""
            dialog = subrole.contains("Dialog") || subrole.contains("Sheet")
            var remaining = 250
            collect(window, depth: 0, remaining: &remaining, nodes: &nodes, targets: &targets)
            if let root = targets.first, CFEqual(root.element, window) {
                let focus = axElement(attribute(front, kAXFocusedUIElementAttribute)).flatMap { focused in
                    targets.first { CFEqual($0.element, focused) }
                }
                next = Observation(front: front, window: root, focus: focus, targets: targets)
            }
        }
    }
    if let previous {
        guard let next, CFEqual(previous.front, next.front), previous.window.same(as: next.window),
              previous.display == next.display, previous.screen == next.screen,
              previous.targets.count == next.targets.count,
              zip(previous.targets, next.targets).allSatisfy({ $0.0.same(as: $0.1) }) else { throw stale }
        switch (previous.focus, next.focus) {
        case (nil, nil): break
        case let (before?, after?) where before.same(as: after): break
        default: throw stale
        }
    }
    observed = next
    var result: Object = ["app": appName, "title": title, "isDialog": dialog, "screen": screenSize(), "nodes": nodes]
    if let next { result["observation"] = next.id }
    return result
}

func point(_ request: Object, prefix: String = "") throws -> CGPoint {
    let bounds = CGDisplayBounds(CGMainDisplayID())
    guard bounds.width >= 1, bounds.height >= 1 else { throw unavailable }
    let horizontal = try integer(request[prefix.isEmpty ? "x" : prefix + "X"], 0...(Int(bounds.width) - 1))
    let vertical = try integer(request[prefix.isEmpty ? "y" : prefix + "Y"], 0...(Int(bounds.height) - 1))
    return CGPoint(x: horizontal, y: vertical)
}

func hitTest(_ point: CGPoint, in observation: Observation) throws -> AXUIElement {
    var found: AXUIElement?
    guard AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &found) == .success,
          let hit = found else { throw stale }
    guard CFEqual(hit, observation.window.element) || axElement(attribute(hit, kAXWindowAttribute)).map({ CFEqual($0, observation.window.element) }) == true else { throw stale }
    try checkApp(application(hit))
    try checkControl(hit)
    return hit
}

func target(_ request: Object, at point: CGPoint, prefix: String = "") throws -> AXUIElement {
    let observation = try verifiedObservation(request)
    guard let token = request[prefix.isEmpty ? "token" : prefix + "Token"] as? String,
          let index = Int(token), observation.targets.indices.contains(index) else { throw stale }
    let saved = observation.targets[index]
    guard saved.bounds.contains(point), saved.matches(saved.element) else { throw stale }
    let hit = try hitTest(point, in: observation)
    if CFEqual(hit, saved.element) { return hit }
    guard request[prefix.isEmpty ? "exact" : prefix + "Exact"] as? Bool != true,
          observation.targets.contains(where: { $0.matches(hit) }) else { throw stale }
    var current = hit
    for _ in 0..<14 {
        if CFEqual(current, saved.element) {
            try checkControl(current)
            return current
        }
        guard let parent = axElement(attribute(current, kAXParentAttribute)) else { break }
        current = parent
    }
    throw stale
}

func checkKeyboardFocus(_ request: Object, clicked: AXUIElement? = nil) throws {
    let observation = try verifiedObservation(request)
    guard let focus = axElement(attribute(observation.front, kAXFocusedUIElementAttribute)) else { throw stale }
    if let clicked {
        guard CFEqual(clicked, focus) else { throw stale }
    } else {
        guard observation.focus?.matches(focus) == true else { throw stale }
    }
    try checkControl(focus)
}

func postMouse(_ type: CGEventType, at point: CGPoint, button: CGMouseButton = .left, count: Int64 = 1) throws {
    guard let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: button) else { throw unavailable }
    event.setIntegerValueField(.mouseEventClickState, value: count)
    event.post(tap: .cgSessionEventTap)
}

func click(_ point: CGPoint, right: Bool = false, double: Bool = false) throws {
    let button: CGMouseButton = right ? .right : .left
    for count in 1...(double ? 2 : 1) {
        try checkInput()
        try postMouse(right ? .rightMouseDown : .leftMouseDown, at: point, button: button, count: Int64(count))
        try postMouse(right ? .rightMouseUp : .leftMouseUp, at: point, button: button, count: Int64(count))
    }
}

let keyCodes: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11,
    "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21,
    "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31,
    "u": 32, "[": 33, "i": 34, "p": 35, "enter": 36, "return": 36, "l": 37, "j": 38, "'": 39,
    "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48,
    "space": 49, "`": 50, "backspace": 51, "esc": 53, "escape": 53, "home": 115, "end": 119,
    "pageup": 116, "pagedown": 121, "delete": 117, "left": 123, "right": 124, "down": 125, "up": 126,
    "arrowleft": 123, "arrowright": 124, "arrowdown": 125, "arrowup": 126,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101,
    "f10": 109, "f11": 103, "f12": 111, "f13": 105, "f14": 107, "f15": 113, "f16": 106, "f17": 64,
    "f18": 79, "f19": 80, "f20": 90,
]

func postKey(_ code: CGKeyCode, flags: CGEventFlags = [], unicode: [UniChar] = []) throws {
    guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
          let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else { throw unavailable }
    for event in [down, up] {
        event.flags = flags
        if !unicode.isEmpty { event.keyboardSetUnicodeString(stringLength: unicode.count, unicodeString: unicode) }
        event.post(tap: .cgSessionEventTap)
    }
}

func press(_ key: String, request: Object) throws {
    var parts = key.lowercased().components(separatedBy: "+")
    guard let name = parts.popLast(), let code = keyCodes[name] else { throw invalid }
    var flags: CGEventFlags = []
    for part in parts {
        switch part {
        case "cmd": flags.insert(.maskCommand)
        case "ctrl": flags.insert(.maskControl)
        case "opt": flags.insert(.maskAlternate)
        case "shift": flags.insert(.maskShift)
        default: throw invalid
        }
    }
    if flags.contains(.maskCommand) && ((name == "q" && !flags.isDisjoint(with: [.maskControl, .maskShift]))
        || (code == 53 && flags.contains(.maskAlternate))) {
        throw protectedTarget
    }
    try checkKeyboardFocus(request)
    try checkInput()
    try postKey(code, flags: flags)
}

func typeText(_ value: String, request: Object, clicked: AXUIElement?) throws {
    try checkKeyboardFocus(request, clicked: clicked)
    var chunk: [UniChar] = []
    for scalar in value.unicodeScalars {
        let units = String(scalar).utf16
        if chunk.count + units.count > 20 {
            try checkInput()
            try postKey(0, unicode: chunk)
            chunk.removeAll(keepingCapacity: true)
        }
        chunk.append(contentsOf: units)
    }
    try checkInput()
    if !chunk.isEmpty { try postKey(0, unicode: chunk) }
}

func confirm(_ condition: () -> Bool) throws {
    for _ in 0..<20 {
        if condition() { return }
        try checkInput()
        Thread.sleep(forTimeInterval: 0.015)
    }
    throw unconfirmed
}

func perform(_ element: AXUIElement, _ action: String) throws {
    try checkInput()
    guard AXUIElementPerformAction(element, action as CFString) == .success else { throw unsupported }
}

func fill(_ element: AXUIElement, with value: String) throws {
    guard let role = attribute(element, kAXRoleAttribute) as? String,
          ["AXTextField", "AXTextArea", "AXSearchField", "AXComboBox"].contains(role) else { throw unsupported }
    try checkInput()
    guard AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, value as CFString) == .success else { throw unsupported }
    try confirm { (attribute(element, kAXValueAttribute) as? String) == value }
}

func check(_ element: AXUIElement, desired: Bool) throws {
    let role = attribute(element, kAXRoleAttribute) as? String
    guard role == "AXCheckBox" || (desired && role == "AXRadioButton"),
          let state = attribute(element, kAXValueAttribute) as? NSNumber, (0...1).contains(state.intValue) else { throw unsupported }
    if state.boolValue == desired { return }
    try perform(element, kAXPressAction)
    try confirm { (attribute(element, kAXValueAttribute) as? NSNumber)?.intValue == (desired ? 1 : 0) }
}

func selectOption(_ element: AXUIElement, value: String) throws {
    let role = attribute(element, kAXRoleAttribute) as? String
    guard role == "AXPopUpButton" || role == "AXComboBox" else { throw unsupported }
    try checkName(value)
    func selected() -> Bool { (attribute(element, kAXValueAttribute) as? String) == value }
    if selected() { return }
    try perform(element, role == "AXPopUpButton" ? kAXPressAction : kAXShowMenuAction)
    var options: [AXUIElement] = []
    try confirm {
        guard let children = attribute(element, kAXChildrenAttribute) as? [AXUIElement] else { return false }
        for child in children.prefix(32) {
            let role = attribute(child, kAXRoleAttribute) as? String
            if role == "AXMenu" || role == "AXList" {
                options = (attribute(child, kAXChildrenAttribute) as? [AXUIElement]) ?? []
                if !options.isEmpty { return true }
            }
        }
        return false
    }
    guard options.count <= 500 else { throw unsupported }
    let matches = options.filter { axTitle($0) == value }
    guard matches.count == 1, let option = matches.first else {
        throw Failure("not_found", "The list has no unique option with that name.")
    }
    try checkControl(option)
    try perform(option, kAXPressAction)
    try confirm(selected)
}

let applicationRoots = [
    "/Applications",
    "/System/Applications",
    "/System/Applications/Utilities",
    NSHomeDirectory() + "/Applications",
]
let applicationKeys: Set<URLResourceKey> = [.isApplicationKey, .isSymbolicLinkKey]
let applicationLookupKeys: Set<URLResourceKey> = [.isApplicationKey, .isSymbolicLinkKey, .nameKey]

func validApplication(at url: URL, expectedName: String? = nil) -> Bool {
    let keys = expectedName == nil ? applicationKeys : applicationLookupKeys
    guard let properties = try? url.resourceValues(forKeys: keys),
          expectedName == nil || properties.name == expectedName,
          properties.isApplication == true,
          properties.isSymbolicLink == false,
          let identifier = Bundle(url: url)?.bundleIdentifier,
          !reservedApps.contains(identifier.lowercased()) else { return false }
    return true
}

func applications() -> [String: URL] {
    var apps: [String: URL] = [:]
    for root in applicationRoots {
        guard let entries = try? FileManager.default.contentsOfDirectory(at: URL(fileURLWithPath: root),
            includingPropertiesForKeys: Array(applicationKeys), options: [.skipsHiddenFiles]) else { continue }
        for url in entries where url.pathExtension == "app" {
            let name = url.deletingPathExtension().lastPathComponent
            guard apps[name] == nil, !name.hasPrefix("-"), !name.contains(":"), !name.contains("\n"),
                  validApplication(at: url) else { continue }
            apps[name] = url
        }
    }
    return apps
}

func applicationURL(named target: String) -> URL? {
    guard !target.isEmpty, !target.hasPrefix("."), !target.hasPrefix("-"),
          !target.contains("/"), !target.contains(":"), !target.contains("\n"),
          !target.contains("\r"), !target.contains("\0") else { return nil }
    let filename = target + ".app"
    for root in applicationRoots {
        let url = URL(fileURLWithPath: root, isDirectory: true).appendingPathComponent(filename, isDirectory: true)
        if validApplication(at: url, expectedName: filename) { return url }
    }
    return nil
}

func openTarget(_ target: String, launch: Bool) throws {
    guard !target.hasPrefix("-"), !target.contains("\n"), !target.contains("\r") else { throw invalid }
    let url: URL
    if launch {
        guard let app = applicationURL(named: target) else { throw Failure("not_found", "Use an app id from desktop.apps.") }
        url = app
    } else {
        guard target.hasPrefix("/"), !target.hasPrefix("//") else { throw invalid }
        url = URL(fileURLWithPath: target)
        let keys: Set<URLResourceKey> = [.isRegularFileKey, .isExecutableKey, .isSymbolicLinkKey, .isAliasFileKey, .contentTypeKey]
        guard url.resolvingSymlinksInPath().path == target, let properties = try? url.resourceValues(forKeys: keys),
              properties.isRegularFile == true, properties.isSymbolicLink == false, properties.isAliasFile == false,
              properties.isExecutable == false, let type = properties.contentType,
              !type.conforms(to: .executable), !type.conforms(to: .script), !type.conforms(to: .application) else { throw protectedTarget }
    }
    try checkInput()
    guard NSWorkspace.shared.open(url) else { throw Failure("not_found", "macOS could not open this app or document.") }
}

func act(_ request: Object) throws -> Object {
    let kind = try text(request["kind"], max: 32)
    try requireAccessibility()
    switch kind {
    case "click", "double_click", "right_click", "hover", "focus", "fill", "select", "check", "uncheck":
        let location = try point(request)
        let element = try target(request, at: location)
        try checkInput()
        switch kind {
        case "hover":
            try postMouse(.mouseMoved, at: location)
        case "focus":
            guard (attribute(element, kAXRoleAttribute) as? String) == "AXWindow" else { throw unsupported }
            let app = try application(element)
            guard app.activate(options: []) else { throw unsupported }
            try perform(element, kAXRaiseAction)
        case "fill":
            try fill(element, with: text(request["text"], empty: true))
        case "select":
            guard request["token"] != nil else { throw invalid }
            try selectOption(element, value: text(request["value"]))
        case "check", "uncheck":
            try check(element, desired: kind == "check")
        default:
            try click(location, right: kind == "right_click", double: kind == "double_click")
        }
    case "type":
        let value = try text(request["text"])
        var clicked: AXUIElement?
        if request["x"] != nil || request["y"] != nil {
            let location = try point(request)
            let element = try target(request, at: location)
            try click(location)
            clicked = element
            try confirm {
                guard let focused = axElement(attribute(system, kAXFocusedUIElementAttribute)) else { return false }
                return CFEqual(focused, element)
            }
        }
        try typeText(value, request: request, clicked: clicked)
    case "press":
        try press(text(request["key"], max: 64), request: request)
    case "scroll":
        let horizontal = try integer(request["dx"], -2000...2000)
        let vertical = try integer(request["dy"], -2000...2000)
        guard (horizontal == 0) != (vertical == 0),
              let event = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2,
                                  wheel1: Int32(vertical), wheel2: Int32(horizontal), wheel3: 0) else { throw invalid }
        if request["x"] != nil || request["y"] != nil {
            let location = try point(request)
            _ = try target(request, at: location)
            event.location = location
        } else {
            let observation = try verifiedObservation(request)
            let visible = observation.window.bounds.intersection(observation.screen)
            guard !visible.isEmpty else { throw stale }
            let location = CGPoint(x: visible.midX, y: visible.midY)
            let hit = try hitTest(location, in: observation)
            guard observation.targets.contains(where: { $0.matches(hit) }) else { throw stale }
            event.location = location
        }
        try checkInput()
        event.post(tap: .cgSessionEventTap)
    case "drag":
        let start = try point(request, prefix: "from")
        let end = try point(request, prefix: "to")
        _ = try target(request, at: start, prefix: "from")
        _ = try target(request, at: end, prefix: "to")
        try checkInput()
        try postMouse(.leftMouseDown, at: start)
        try postMouse(.leftMouseDragged, at: end)
        try postMouse(.leftMouseUp, at: end)
    case "launch", "open_file":
        try openTarget(text(request["target"], max: kind == "launch" ? 1024 : 4096), launch: kind == "launch")
        observed = nil
    case "pause":
        let milliseconds = try integer(request["ms"], 0...10_000)
        Thread.sleep(forTimeInterval: Double(milliseconds) / 1000)
    default:
        throw invalid
    }
    var result: Object = ["done": true]
    if request["settle"] as? Bool == true {
        if kind != "pause" { Thread.sleep(forTimeInterval: 0.035) }
        try checkInput()
        result["look"] = try look()
    }
    return result
}

final class FirstFrame: NSObject, SCStreamOutput {
    private let continuation: AsyncStream<CGImage>.Continuation
    private var sent = false

    init(_ continuation: AsyncStream<CGImage>.Continuation) {
        self.continuation = continuation
        super.init()
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard !sent, type == .screen, sampleBuffer.isValid,
              let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let status = attachments.first?[.status] as? Int, status == SCFrameStatus.complete.rawValue,
              let buffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        let frame = CIImage(cvPixelBuffer: buffer)
        guard let image = CIContext().createCGImage(frame, from: frame.extent) else { return }
        sent = true
        continuation.yield(image)
        continuation.finish()
    }
}

func captureImage(_ filter: SCContentFilter, _ configuration: SCStreamConfiguration) async throws -> CGImage {
    if #available(macOS 14.0, *) {
        return try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
    }
    let (frames, continuation) = AsyncStream<CGImage>.makeStream(bufferingPolicy: .bufferingOldest(1))
    let frame = FirstFrame(continuation)
    let stream = SCStream(filter: filter, configuration: configuration, delegate: nil)
    try stream.addStreamOutput(frame, type: .screen, sampleHandlerQueue: DispatchQueue(label: "app.dougbot.capture"))
    defer { try? stream.removeStreamOutput(frame, type: .screen) }
    try await stream.startCapture()
    DispatchQueue.global().asyncAfter(deadline: .now() + 3) { continuation.finish() }
    var iterator = frames.makeAsyncIterator()
    let image = await iterator.next()
    try await stream.stopCapture()
    guard let image else { throw unavailable }
    return image
}

func capture(_ request: Object) async throws -> Object {
    let displayID = CGMainDisplayID()
    let bounds = CGDisplayBounds(displayID)
    guard bounds.width >= 1, bounds.height >= 1 else { throw unavailable }
    let width = Int(bounds.width)
    let height = Int(bounds.height)
    var rect = bounds
    if let raw = request["region"] {
        guard let region = raw as? Object else { throw invalid }
        let left = try integer(region["x"], 0...(width - 1))
        let top = try integer(region["y"], 0...(height - 1))
        let columns = try integer(region["width"], 1...(width - left))
        let rows = try integer(region["height"], 1...(height - top))
        rect = CGRect(x: left, y: top, width: columns, height: rows)
    }
    guard CGPreflightScreenCaptureAccess() else {
        throw Failure("not_allowed", "Screen Recording permission is required.")
    }
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    guard let display = content.displays.first(where: { $0.displayID == displayID }),
          CGDisplayBounds(displayID) == bounds else { throw unavailable }
    let filter = SCContentFilter(display: display, excludingWindows: [])
    let configuration = SCStreamConfiguration()
    configuration.sourceRect = rect
    configuration.width = Int(rect.width)
    configuration.height = Int(rect.height)
    configuration.showsCursor = false
    try checkInput()
    let image = try await captureImage(filter, configuration)
    guard image.width == Int(rect.width), image.height == Int(rect.height), CGMainDisplayID() == displayID,
          CGDisplayBounds(displayID) == bounds else { throw unavailable }
    let bitmap = NSBitmapImageRep(cgImage: image)
    guard let jpeg = bitmap.representation(using: .jpeg, properties: [.compressionFactor: 0.74]) else { throw unavailable }
    guard jpeg.count < 6_000_000 else { throw Failure("too_large", "Request a smaller region of the screen.") }
    return ["data": jpeg.base64EncodedString(), "width": image.width, "height": image.height,
            "screen": ["width": width, "height": height]]
}

func handle(_ request: Object) async throws -> Object {
    switch request["cmd"] as? String {
    case "check":
        return ["accessibility": AXIsProcessTrusted(), "screen": CGPreflightScreenCaptureAccess(), "screenSize": screenSize()]
    case "idle":
        return ["idleSeconds": idleSeconds()]
    case "look":
        try checkInput()
        return try look(request)
    case "act":
        try checkInput()
        return try act(request)
    case "capture":
        try checkInput()
        if request["observation"] != nil { _ = try verifiedObservation(request) }
        return try await capture(request)
    case "apps":
        try checkInput()
        return ["apps": applications().keys.sorted().map { ["id": $0, "name": $0] }]
    default:
        throw invalid
    }
}

func reply(_ response: Object) {
    guard var data = try? JSONSerialization.data(withJSONObject: response, options: [.withoutEscapingSlashes]) else { return }
    data.append(10)
    FileHandle.standardOutput.write(data)
}

AXUIElementSetMessagingTimeout(system, 0.5)
while let line = readLine() {
    let received = ProcessInfo.processInfo.systemUptime
    var guarded = false
    do {
        guard line.utf8.count <= 64 * 1024,
              let request = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? Object else { throw invalid }
        guarded = ["act", "look", "capture", "apps"].contains(request["cmd"] as? String ?? "")
        inputStartedAt = received - Double(try integer(request["inputAgeMs"] ?? 0, 0...Int.max)) / 1000
        let result = try await handle(request)
        if guarded { try checkInput() }
        reply(["ok": true, "data": result])
    } catch {
        var failure = error as? Failure ?? unavailable
        if guarded {
            do { try checkInput() } catch { failure = error as? Failure ?? unavailable }
        }
        reply(["ok": false, "error": failure.message, "code": failure.code])
    }
}
