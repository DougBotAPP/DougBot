import ImageIO
import SwiftUI
import UIKit
import WidgetKit

// The watch face's complications and the Smart Stack (docs/adr/doug-0170-apple-watch.md §4). A target of its own,
// apart from the watch app: nothing here reaches into targets/watch. It reads only what the app left in the App Group
// (the snapshot and the agents' faces) and never talks to the network; the app reloads it when the snapshot changes.

// MARK: - The App Group

/// `group.<the phone app's bundle id>`, the same group and names as `WatchAppGroup` in the watch app.
enum WatchWidgetGroup {
  static let snapshotKey = "doug.watch.snapshot"

  /// The widgets' id is the app's plus `.watchkitapp.widgets`; the watch app's, the app's plus `.watchkitapp`.
  static var groupID: String? {
    guard let id = Bundle.main.bundleIdentifier, !id.isEmpty else { return nil }
    var base = id
    if base.hasSuffix(".watchkitapp.widgets") {
      base = String(base.dropLast(".watchkitapp.widgets".count))
    } else if base.hasSuffix(".watchkitapp") {
      base = String(base.dropLast(".watchkitapp".count))
    }
    return "group.\(base)"
  }

  static let defaults: UserDefaults? = groupID.flatMap { UserDefaults(suiteName: $0) }

  private static let faceCache: NSCache<NSString, UIImage> = {
    let cache = NSCache<NSString, UIImage>()
    cache.countLimit = 16
    cache.totalCostLimit = 1 * 1024 * 1024
    return cache
  }()

  /// An agent's id as a file name: letters, digits and dashes only, lowercased (`WatchAppGroup.safeId`).
  static func safeId(_ id: String) -> String {
    id.filter { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }.lowercased()
  }

  /// The snapshot the app wrote, or nil when there is none or it can't be read.
  static func readSnapshot() -> WidgetSnapshot? {
    guard let data = defaults?.data(forKey: snapshotKey) else { return nil }
    return try? JSONDecoder().decode(WidgetSnapshot.self, from: data)
  }

  /// `watch-faces/<safeId>.png` in the group's container, downsampled to complication size and cached in NSCache.
  /// Never another agent's face.
  static func face(for agentId: String, maxPixelSize: Int = 96) -> UIImage? {
    let safe = safeId(agentId)
    guard !safe.isEmpty, let groupID,
      let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: groupID)
    else { return nil }
    let file = container.appendingPathComponent("watch-faces", isDirectory: true).appendingPathComponent("\(safe).png")
    guard FileManager.default.fileExists(atPath: file.path) else { return nil }
    let pixels = max(32, maxPixelSize)
    let mtime = Int((try? file.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate?.timeIntervalSince1970 ?? 0)
    let key = "\(file.path)#\(mtime)#\(pixels)" as NSString
    if let cached = faceCache.object(forKey: key) { return cached }
    guard let image = downsample(url: file, maxPixelSize: pixels) ?? UIImage(contentsOfFile: file.path) else {
      return nil
    }
    let cost = image.cgImage.map { $0.bytesPerRow * $0.height } ?? (pixels * pixels * 4)
    faceCache.setObject(image, forKey: key, cost: cost)
    return image
  }

  private static func downsample(url: URL, maxPixelSize: Int) -> UIImage? {
    let sourceOptions: [CFString: Any] = [kCGImageSourceShouldCache: false]
    guard let source = CGImageSourceCreateWithURL(url as CFURL, sourceOptions as CFDictionary) else {
      return nil
    }
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceShouldCacheImmediately: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
    ]
    guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
      return nil
    }
    return UIImage(cgImage: cgImage)
  }
}

// MARK: - The snapshot

/// `WatchWidgetSnapshot` field for field: counts, names and states, never a message's text, a cookie or a token.
struct WidgetSnapshot: Codable, Sendable, Equatable {
  var updatedAt: Date
  var signedIn: Bool
  var agentId: String
  var agentName: String
  var agentColor: String
  /// `idle`, `work`, `wait`, `queued`, `done` or `failed`.
  var phase: String
  var statusLine: String
  var stepsDone: Int
  var stepsTotal: Int
  var pendingApprovals: Int
  var activeRuns: Int
  var orgName: String

  static let signedOut = WidgetSnapshot(
    updatedAt: Date(), signedIn: false, agentId: "", agentName: "", agentColor: "", phase: "idle", statusLine: "",
    stepsDone: 0, stepsTotal: 0, pendingApprovals: 0, activeRuns: 0, orgName: "")

  /// What the gallery and the placeholder show: the Doug at work, two steps of four.
  static let sample = WidgetSnapshot(
    updatedAt: Date(), signedIn: true, agentId: "", agentName: "Doug", agentColor: "", phase: "work",
    statusLine: WidgetWords.sampleLine, stepsDone: 2, stepsTotal: 4, pendingApprovals: 0, activeRuns: 1,
    orgName: "DougBot")

  /// The agent's name, else the Doug's.
  var shownName: String {
    let name = agentName.trimmingCharacters(in: .whitespacesAndNewlines)
    return signedIn && !name.isEmpty ? name : "Doug"
  }

  var hasSteps: Bool { stepsTotal > 0 }
  var stepsFraction: Double { hasSteps ? min(1, max(0, Double(stepsDone) / Double(stepsTotal))) : 0 }
  var asksForApproval: Bool { signedIn && pendingApprovals > 0 }
  /// Work is under way or waiting on someone: the ring and the dot show it.
  var isBusy: Bool { signedIn && ["work", "wait", "queued"].contains(phase) }

  /// Approvals waiting open the approvals; anything else opens talking.
  var link: URL? {
    asksForApproval ? URL(string: "dougbot-watch://approvals") : URL(string: "dougbot-watch://talk")
  }
}

// MARK: - The look

/// The identity's colors, as the phone's Vidro Lima and the lock screen draw them (apps/mobile/src/ui/glass-look.ts,
/// targets/live-activity/DougLook.swift).
enum WidgetPalette {
  static var lime: Color { hex(0x9CFA05) }
  static var amber: Color { hex(0xF5B544) }
  static var crimson: Color { hex(0xF2555A) }
  /// The OLED stage and the dark glass card on it.
  static var stage: Color { hex(0x070807) }
  static var card: Color { hex(0x141615) }
  static var ink: Color { hex(0xF2F3EF) }
  static var ink2: Color { hex(0x999999) }
  static var track: Color { Color.white.opacity(0.13) }

  static func hex(_ value: UInt32) -> Color {
    Color(
      red: Double((value >> 16) & 0xFF) / 255,
      green: Double((value >> 8) & 0xFF) / 255,
      blue: Double(value & 0xFF) / 255)
  }

  /// Where the work is, as a color: green at work or done, amber waiting on the person, red when it didn't finish.
  static func tone(_ phase: String) -> Color {
    switch phase {
    case "work", "done": return lime
    case "wait": return amber
    case "failed": return crimson
    default: return ink2
    }
  }
}

// MARK: - Words

/// Short words in the wrist's language: Portuguese where the watch speaks it, English elsewhere.
enum WidgetWords {
  static var pt: Bool { Locale.current.language.languageCode?.identifier == "pt" }

  static func pick(_ portuguese: String, _ english: String) -> String { pt ? portuguese : english }

  static var talk: String { pick("Falar", "Talk") }
  static var tapToTalk: String { pick("Toque para falar", "Tap to talk") }
  static var tapToApprove: String { pick("Toque para aprovar", "Tap to approve") }
  static var signInOnPhone: String { pick("Entre pelo iPhone", "Sign in on iPhone") }
  static var sampleLine: String { pick("Montando o relatório", "Putting the report together") }
  static var displayName: String { "DougBot" }
  static var description: String {
    pick("O agente, as aprovações e o trabalho em andamento.", "Your agent, approvals and work in progress.")
  }

  static func approvals(_ count: Int) -> String {
    count == 1 ? pick("1 aprovação", "1 approval") : pick("\(count) aprovações", "\(count) approvals")
  }

  static func talkWith(_ name: String) -> String { pick("Falar com \(name)", "Talk to \(name)") }

  static func phase(_ phase: String) -> String {
    switch phase {
    case "work": return pick("Trabalhando", "Working")
    case "wait": return pick("Esperando você", "Waiting on you")
    case "queued": return pick("Na fila", "Queued")
    case "done": return pick("Pronto", "Done")
    case "failed": return pick("Não terminou", "Didn't finish")
    default: return pick("Livre", "Free")
    }
  }

  static func steps(_ snapshot: WidgetSnapshot) -> String { "\(snapshot.stepsDone)/\(snapshot.stepsTotal)" }

  /// A count that fits a badge: up to 9, then "9+".
  static func badge(_ count: Int) -> String { count > 9 ? "9+" : "\(count)" }
}

// MARK: - The timeline

struct DougEntry: TimelineEntry, Sendable {
  let date: Date
  let snapshot: WidgetSnapshot

  /// The Smart Stack brings the card up when someone is waiting on an approval, then while work runs.
  var relevance: TimelineEntryRelevance? {
    if snapshot.asksForApproval { return TimelineEntryRelevance(score: 1) }
    if snapshot.isBusy { return TimelineEntryRelevance(score: 0.6) }
    return TimelineEntryRelevance(score: 0.1)
  }
}

struct DougTimelineProvider: TimelineProvider {
  func placeholder(in context: Context) -> DougEntry {
    DougEntry(date: Date(), snapshot: .sample)
  }

  func getSnapshot(in context: Context, completion: @escaping (DougEntry) -> Void) {
    let stored = WatchWidgetGroup.readSnapshot()
    // The gallery shows the widget at work when there is nothing real to show yet.
    let snapshot = context.isPreview && (stored?.signedIn != true) ? .sample : (stored ?? .signedOut)
    completion(DougEntry(date: Date(), snapshot: snapshot))
  }

  /// One entry and no schedule: the watch app reloads every timeline when its snapshot changes.
  func getTimeline(in context: Context, completion: @escaping (Timeline<DougEntry>) -> Void) {
    let entry = DougEntry(date: Date(), snapshot: WatchWidgetGroup.readSnapshot() ?? .signedOut)
    completion(Timeline(entries: [entry], policy: .never))
  }
}

// MARK: - The Doug and the faces

/// A path of the avatar kit (apps/mobile/src/brand/dougbot-avatar.js) in its 120 × 120 frame, fitted to the rect and
/// placed like the kit's `lugar` (`k`, `tx`, `ty`).
private func widgetKitPath(
  in rect: CGRect, k: CGFloat = 1, tx: CGFloat = 0, ty: CGFloat = 0,
  _ draw: (inout Path, (CGFloat, CGFloat) -> CGPoint) -> Void
) -> Path {
  let s = min(rect.width, rect.height) / 120
  let ox = rect.midX - 60 * s
  let oy = rect.midY - 60 * s
  var path = Path()
  draw(&path) { x, y in CGPoint(x: ox + (tx + k * x) * s, y: oy + (ty + k * y) * s) }
  return path
}

/// The kit's `QUADRO`: the Doug's glass piece.
struct WatchWidgetQuadroShape: Shape {
  func path(in rect: CGRect) -> Path {
    widgetKitPath(in: rect) { p, at in
      p.move(to: at(38, 10))
      p.addLine(to: at(82, 10))
      p.addCurve(to: at(110, 38), control1: at(101, 10), control2: at(110, 19))
      p.addLine(to: at(110, 82))
      p.addCurve(to: at(82, 110), control1: at(110, 101), control2: at(101, 110))
      p.addLine(to: at(38, 110))
      p.addCurve(to: at(10, 82), control1: at(19, 110), control2: at(10, 101))
      p.addLine(to: at(10, 38))
      p.addCurve(to: at(38, 10), control1: at(10, 19), control2: at(19, 10))
      p.closeSubpath()
    }
  }
}

/// The kit's `CABECA`, inside its piece (`lugar`: 0.806): the soft square head with the quiff over the parting.
struct WatchWidgetHeadShape: Shape {
  static let k: CGFloat = 0.806
  static let tx: CGFloat = 60 - 60 * 0.806
  static let ty: CGFloat = 58.6 - 61.5 * 0.806

  func path(in rect: CGRect) -> Path {
    widgetKitPath(in: rect, k: Self.k, tx: Self.tx, ty: Self.ty) { p, at in
      p.move(to: at(24, 74))
      p.addCurve(to: at(52, 102), control1: at(24, 92), control2: at(34, 102))
      p.addLine(to: at(68, 102))
      p.addCurve(to: at(96, 74), control1: at(86, 102), control2: at(96, 92))
      p.addLine(to: at(96, 52))
      p.addCurve(to: at(70, 21), control1: at(96, 34), control2: at(86, 21.5))
      p.addCurve(to: at(45.6, 30.2), control1: at(59, 20.6), control2: at(50.5, 24.2))
      p.addCurve(to: at(48.6, 37.8), control1: at(43.2, 33.2), control2: at(44.6, 37.6))
      p.addCurve(to: at(54.5, 36.3), control1: at(51.2, 37.9), control2: at(52.9, 36.7))
      p.addCurve(to: at(56.4, 38.4), control1: at(56.1, 35.9), control2: at(56.9, 36.9))
      p.addCurve(to: at(43.6, 44.9), control1: at(55, 42), control2: at(50.4, 44.1))
      p.addCurve(to: at(24, 66), control1: at(31.8, 46.6), control2: at(24, 54.5))
      p.closeSubpath()
    }
  }
}

/// The Doug as the kit draws him: the lime glass piece, the glossy black head inside it and two white eyes tilted
/// 5°. Never a mouth, never a made-up picture.
struct DougMark: View {
  var size: CGFloat

  private var s: CGFloat { size / 120 }

  var body: some View {
    let piece = WatchWidgetQuadroShape()
    let head = WatchWidgetHeadShape()
    ZStack {
      ZStack {
        piece.fill(
          LinearGradient(
            stops: [
              .init(color: WidgetPalette.hex(0xE2FF98), location: 0),
              .init(color: WidgetPalette.hex(0xCEFF63), location: 0.28),
              .init(color: WidgetPalette.lime, location: 0.62), .init(color: WidgetPalette.hex(0x72D400), location: 1),
            ], startPoint: UnitPoint(x: 0.25, y: 0.07), endPoint: UnitPoint(x: 0.77, y: 0.97)))
        piece.fill(
          LinearGradient(
            colors: [Color.white.opacity(0.32), Color.white.opacity(0)], startPoint: .top, endPoint: .center))
      }
      .widgetAccentable()
      head
        .fill(
          LinearGradient(
            stops: [
              .init(color: WidgetPalette.hex(0x0D0D0F), location: 0), .init(color: WidgetPalette.hex(0x09090A), location: 0.6),
              .init(color: WidgetPalette.hex(0x385A02), location: 1),
            ], startPoint: UnitPoint(x: 0.5, y: 0.22), endPoint: UnitPoint(x: 0.5, y: 0.9)))
      head
        .stroke(
          LinearGradient(colors: [Color.white.opacity(0.34), Color.white.opacity(0)], startPoint: .top, endPoint: .center),
          lineWidth: max(0.5, 1.2 * s)
        )
        .clipShape(head)
      eye(x: 46.6)
      eye(x: 73.2)
      piece
        .stroke(
          LinearGradient(
            colors: [Color.white.opacity(0.85), Color.white.opacity(0.12), Color.white.opacity(0.4)],
            startPoint: .topLeading, endPoint: .bottomTrailing),
          lineWidth: max(0.5, 3.4 * s)
        )
        .clipShape(piece)
    }
    .frame(width: size, height: size)
  }

  /// One of the kit's pill eyes (11 × 20.8, tilted −5°) at its place inside the head.
  private func eye(x: CGFloat) -> some View {
    let k = WatchWidgetHeadShape.k
    return Capsule(style: .continuous)
      .fill(Color.white)
      .frame(width: 11 * k * s, height: 20.8 * k * s)
      .rotationEffect(.degrees(-5))
      .position(x: (WatchWidgetHeadShape.tx + k * x) * s, y: (WatchWidgetHeadShape.ty + k * 69.6) * s)
      .frame(width: size, height: size)
  }
}

/// The lock screen's glow (DougLook.swift's `Glow`): a 2 pt line that fades at both ends.
struct WidgetGlow: View {
  let color: Color

  var body: some View {
    Capsule()
      .fill(LinearGradient(colors: [color.opacity(0), color, color.opacity(0)], startPoint: .leading, endPoint: .trailing))
      .frame(height: 2)
      .shadow(color: color.opacity(0.9), radius: 6)
  }
}

/// The agent's face as the app cached it; without one, the Doug.
struct AgentFace: View {
  let snapshot: WidgetSnapshot
  var size: CGFloat

  var body: some View {
    if snapshot.signedIn, let image = WatchWidgetGroup.face(for: snapshot.agentId, maxPixelSize: Int(ceil(size * 2))) {
      Image(uiImage: image)
        .resizable()
        .interpolation(.high)
        .scaledToFit()
        .frame(width: size, height: size)
        .shadow(color: Color.black.opacity(0.45), radius: size * 0.08)
    } else {
      DougMark(size: size)
    }
  }
}

/// A small round light in the phase's color.
struct StatusDot: View {
  let color: Color
  var size: CGFloat = 6

  var body: some View {
    Circle()
      .fill(color)
      .frame(width: size, height: size)
      .shadow(color: color.opacity(0.7), radius: size * 0.5)
      .widgetAccentable()
  }
}

/// A plan's steps as segments, done in green; past ten, one continuous bar.
struct StepBar: View {
  let snapshot: WidgetSnapshot
  var height: CGFloat = 4

  var body: some View {
    if snapshot.stepsTotal <= 10 {
      HStack(spacing: 3) {
        ForEach(0..<max(1, snapshot.stepsTotal), id: \.self) { i in
          Capsule()
            .fill(i < snapshot.stepsDone ? WidgetPalette.lime : WidgetPalette.track)
            .frame(height: height)
        }
      }
      .widgetAccentable()
    } else {
      GeometryReader { geo in
        ZStack(alignment: .leading) {
          Capsule().fill(WidgetPalette.track)
          Capsule().fill(WidgetPalette.lime).frame(width: geo.size.width * snapshot.stepsFraction)
        }
      }
      .frame(height: height)
      .widgetAccentable()
    }
  }
}

// MARK: - The families

/// A ring around the face: the plan's steps in green, a full ring in the phase's color while work runs without steps,
/// and an amber count when approvals wait.
struct CircularView: View {
  let snapshot: WidgetSnapshot

  var body: some View {
    GeometryReader { geo in
      let side = min(geo.size.width, geo.size.height)
      let line = max(2.5, side * 0.075)
      ZStack {
        AccessoryWidgetBackground()
        if snapshot.isBusy {
          Circle()
            .inset(by: line / 2)
            .stroke(WidgetPalette.track, lineWidth: line)
          Circle()
            .inset(by: line / 2)
            .trim(from: 0, to: snapshot.hasSteps ? max(0.04, snapshot.stepsFraction) : 1)
            .stroke(WidgetPalette.tone(snapshot.phase), style: StrokeStyle(lineWidth: line, lineCap: .round))
            .rotationEffect(.degrees(-90))
            .widgetAccentable()
        }
        AgentFace(snapshot: snapshot, size: side * 0.56)
        if snapshot.asksForApproval {
          badge(side: side)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topTrailing)
        }
      }
      .frame(width: side, height: side)
      .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
  }

  private func badge(side: CGFloat) -> some View {
    let size = side * 0.34
    return Text(WidgetWords.badge(snapshot.pendingApprovals))
      .font(.system(size: size * 0.6, weight: .heavy, design: .monospaced))
      .minimumScaleFactor(0.6)
      .lineLimit(1)
      .foregroundStyle(Color.black)
      .frame(width: size, height: size)
      .background(Circle().fill(WidgetPalette.amber))
      .widgetAccentable()
  }
}

/// The face in the corner, its line curved along the bezel: approvals, then steps, else "Falar".
struct CornerView: View {
  let snapshot: WidgetSnapshot

  var body: some View {
    ZStack {
      AccessoryWidgetBackground()
      AgentFace(snapshot: snapshot, size: 22)
    }
    .widgetLabel {
      Text(label)
        .foregroundStyle(snapshot.asksForApproval ? WidgetPalette.amber : WidgetPalette.lime)
    }
  }

  private var label: String {
    if snapshot.asksForApproval { return WidgetWords.approvals(snapshot.pendingApprovals) }
    if snapshot.isBusy && snapshot.hasSteps { return WidgetWords.steps(snapshot) }
    return WidgetWords.talk
  }
}

/// The Smart Stack's and the modular face's card: who, what now, and how far along.
struct RectangularView: View {
  let snapshot: WidgetSnapshot

  var body: some View {
    VStack(alignment: .leading, spacing: 3) {
      HStack(spacing: 6) {
        AgentFace(snapshot: snapshot, size: 18)
        Text(snapshot.signedIn ? snapshot.shownName : WidgetWords.displayName)
          .font(.system(.headline).weight(.bold))
          .foregroundStyle(WidgetPalette.ink)
          .lineLimit(1)
        Spacer(minLength: 2)
        if snapshot.signedIn {
          StatusDot(color: snapshot.asksForApproval ? WidgetPalette.amber : WidgetPalette.tone(snapshot.phase))
        }
      }

      Text(middle)
        .font(.system(.body).weight(snapshot.asksForApproval ? .semibold : .regular))
        .foregroundStyle(snapshot.asksForApproval ? WidgetPalette.amber : WidgetPalette.ink)
        .lineLimit(1)
        .minimumScaleFactor(0.8)

      if snapshot.isBusy && snapshot.hasSteps && !snapshot.asksForApproval {
        HStack(spacing: 6) {
          StepBar(snapshot: snapshot)
          Text(WidgetWords.steps(snapshot))
            .font(.system(.caption2, design: .monospaced))
            .foregroundStyle(WidgetPalette.ink2)
            .fixedSize()
        }
      } else {
        Text(hint.uppercased())
          .font(.system(.caption2, design: .monospaced).weight(.semibold))
          .tracking(1.1)
          .foregroundStyle(WidgetPalette.ink2)
          .lineLimit(1)
          .minimumScaleFactor(0.7)
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
  }

  private var middle: String {
    if !snapshot.signedIn { return WidgetWords.signInOnPhone }
    if snapshot.asksForApproval { return WidgetWords.approvals(snapshot.pendingApprovals) }
    let line = snapshot.statusLine.trimmingCharacters(in: .whitespacesAndNewlines)
    return line.isEmpty ? WidgetWords.phase(snapshot.phase) : line
  }

  private var hint: String {
    snapshot.asksForApproval ? WidgetWords.tapToApprove : WidgetWords.tapToTalk
  }
}

/// One line beside the time: "2 aprovações · Doug", "Doug · 2/4" or "Falar com Doug".
struct InlineView: View {
  let snapshot: WidgetSnapshot

  var body: some View {
    Text(line)
  }

  private var line: String {
    let name = snapshot.shownName
    if snapshot.asksForApproval { return "\(WidgetWords.approvals(snapshot.pendingApprovals)) · \(name)" }
    if snapshot.isBusy && snapshot.hasSteps { return "\(name) · \(WidgetWords.steps(snapshot))" }
    return WidgetWords.talkWith(name)
  }
}

// MARK: - The widget

struct DougWatchStatusView: View {
  @Environment(\.widgetFamily) private var family
  let entry: DougEntry

  var body: some View {
    content
      .widgetURL(entry.snapshot.link)
      .containerBackground(for: .widget) { background }
  }

  @ViewBuilder private var content: some View {
    switch family {
    case .accessoryCircular: CircularView(snapshot: entry.snapshot)
    case .accessoryCorner: CornerView(snapshot: entry.snapshot)
    case .accessoryInline: InlineView(snapshot: entry.snapshot)
    default: RectangularView(snapshot: entry.snapshot)
    }
  }

  /// The Smart Stack's card: the dark glass on the OLED stage with the lock screen's 2 pt glow at its foot, amber
  /// while approvals wait; clear elsewhere so circular, corner and inline complications blend onto colored faces.
  @ViewBuilder private var background: some View {
    if family == .accessoryRectangular {
      ZStack(alignment: .bottom) {
        LinearGradient(colors: [WidgetPalette.card, WidgetPalette.stage], startPoint: .top, endPoint: .bottom)
        WidgetGlow(color: glowColor)
          .padding(.horizontal, 22)
          .padding(.bottom, 1)
          .opacity(entry.snapshot.signedIn ? 1 : 0.5)
      }
    } else {
      Color.clear
    }
  }

  private var glowColor: Color {
    entry.snapshot.asksForApproval ? WidgetPalette.amber : WidgetPalette.lime
  }
}

struct DougWatchStatusWidget: Widget {
  let kind = "DougWatchStatus"

  var body: some WidgetConfiguration {
    StaticConfiguration(kind: kind, provider: DougTimelineProvider()) { entry in
      DougWatchStatusView(entry: entry)
    }
    .configurationDisplayName(WidgetWords.displayName)
    .description(WidgetWords.description)
    .supportedFamilies([.accessoryCircular, .accessoryCorner, .accessoryRectangular, .accessoryInline])
  }
}

@main
struct DougWatchWidgetBundle: WidgetBundle {
  var body: some Widget {
    DougWatchStatusWidget()
  }
}

#if DEBUG
  #Preview("Working", as: .accessoryRectangular) {
    DougWatchStatusWidget()
  } timeline: {
    DougEntry(date: Date(), snapshot: .sample)
  }

  #Preview("Approvals", as: .accessoryCircular) {
    DougWatchStatusWidget()
  } timeline: {
    DougEntry(
      date: Date(),
      snapshot: WidgetSnapshot(
        updatedAt: Date(), signedIn: true, agentId: "", agentName: "Doug", agentColor: "", phase: "wait",
        statusLine: "", stepsDone: 1, stepsTotal: 3, pendingApprovals: 2, activeRuns: 1, orgName: "DougBot"))
  }

  #Preview("Signed out", as: .accessoryInline) {
    DougWatchStatusWidget()
  } timeline: {
    DougEntry(date: Date(), snapshot: .signedOut)
  }
#endif
