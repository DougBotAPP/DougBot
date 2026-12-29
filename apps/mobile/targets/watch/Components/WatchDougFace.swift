import SwiftUI
import UIKit

/// How the face looks while it works with the person (docs/adr/doug-0170-apple-watch.md §3): resting, pleased,
/// listening, speaking, busy with a task, waiting on the person, or with the microphone off.
enum WatchFaceMood: String, Equatable, Sendable {
  case idle, happy, listening, speaking, working, waiting, muted

  /// An agent's status on the stage.
  static func of(status: String) -> WatchFaceMood {
    switch status {
    case "working": return .working
    case "waiting": return .waiting
    default: return .idle
    }
  }

  /// Where a call is.
  static func of(call: WatchCallState) -> WatchFaceMood {
    switch call {
    case .connecting, .listening, .walkieRecording: return .listening
    case .speaking: return .speaking
    case .working, .walkieSending: return .working
    case .muted: return .muted
    case .offerFallback, .failed: return .waiting
    case .idle: return .idle
    }
  }
}

/// The agents' faces read once from the App Group, again only when the phone sends a new one (`faceRevision`).
@MainActor
final class WatchFaceImageCache {
  static let shared = WatchFaceImageCache()

  private var images: [String: UIImage] = [:]

  func image(at url: URL, revision: Int) -> UIImage? {
    let key = "\(url.path)#\(revision)"
    if let image = images[key] { return image }
    guard let image = UIImage(contentsOfFile: url.path) else { return nil }
    if images.count > 40 { images.removeAll() }
    images[key] = image
    return image
  }
}

// MARK: - The avatar kit's geometry

/// Where a drawing sits inside the kit's 120 × 120 frame: the kit's `lugar` scales the Doug's head into its piece.
struct WatchPlace: Sendable, Equatable {
  var k: CGFloat = 1
  var tx: CGFloat = 0
  var ty: CGFloat = 0

  static let identity = WatchPlace()
  /// `lugar(false)` in apps/mobile/src/brand/dougbot-avatar.js: the head at 0.806 inside the glass piece.
  static let inPiece = WatchPlace(k: 0.806, tx: 60 - 60 * 0.806, ty: 58.6 - 61.5 * 0.806)

  func x(_ x: CGFloat) -> CGFloat { tx + k * x }
  func y(_ y: CGFloat) -> CGFloat { ty + k * y }
  /// A point of the drawing as a unit point of the whole frame, for gradients.
  func unit(_ x: CGFloat, _ y: CGFloat) -> UnitPoint { UnitPoint(x: self.x(x) / 120, y: self.y(y) / 120) }
}

/// One step of a path in the kit's frame (the SVG's M, L, Q, C and Z).
enum WatchSeg: Sendable, Equatable {
  case m(CGFloat, CGFloat)
  case l(CGFloat, CGFloat)
  case q(CGFloat, CGFloat, CGFloat, CGFloat)
  case c(CGFloat, CGFloat, CGFloat, CGFloat, CGFloat, CGFloat)
  case z
}

/// A path of the avatar kit drawn in its 120 × 120 frame, fitted and centered in the rect.
struct WatchVectorShape: Shape {
  let segs: [WatchSeg]
  var place: WatchPlace = .identity

  func path(in rect: CGRect) -> Path {
    let s = min(rect.width, rect.height) / 120
    let ox = rect.midX - 60 * s
    let oy = rect.midY - 60 * s
    func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
      CGPoint(x: ox + place.x(x) * s, y: oy + place.y(y) * s)
    }
    var path = Path()
    for seg in segs {
      switch seg {
      case .m(let x, let y): path.move(to: p(x, y))
      case .l(let x, let y): path.addLine(to: p(x, y))
      case .q(let cx, let cy, let x, let y): path.addQuadCurve(to: p(x, y), control: p(cx, cy))
      case .c(let x1, let y1, let x2, let y2, let x, let y):
        path.addCurve(to: p(x, y), control1: p(x1, y1), control2: p(x2, y2))
      case .z: path.closeSubpath()
      }
    }
    return path
  }
}

/// The kit's paths, copied point for point from apps/mobile/src/brand/dougbot-avatar.js.
enum WatchDougPaths {
  /// `QUADRO`: the Doug's glass piece.
  static let quadro: [WatchSeg] = [
    .m(38, 10), .l(82, 10), .c(101, 10, 110, 19, 110, 38), .l(110, 82), .c(110, 101, 101, 110, 82, 110),
    .l(38, 110), .c(19, 110, 10, 101, 10, 82), .l(10, 38), .c(10, 19, 19, 10, 38, 10), .z,
  ]

  /// `CABECA`: the soft square head with the quiff breaking over the parting.
  static let cabeca: [WatchSeg] = [
    .m(24, 74), .c(24, 92, 34, 102, 52, 102), .l(68, 102), .c(86, 102, 96, 92, 96, 74), .l(96, 52),
    .c(96, 34, 86, 21.5, 70, 21), .c(59, 20.6, 50.5, 24.2, 45.6, 30.2), .c(43.2, 33.2, 44.6, 37.6, 48.6, 37.8),
    .c(51.2, 37.9, 52.9, 36.7, 54.5, 36.3), .c(56.1, 35.9, 56.9, 36.9, 56.4, 38.4),
    .c(55, 42, 50.4, 44.1, 43.6, 44.9), .c(31.8, 46.6, 24, 54.5, 24, 66), .z,
  ]

  /// `CORPOS.squircle`: the shell of a bot the phone hasn't drawn for the watch yet.
  static let squircle: [WatchSeg] = [
    .m(42, 20), .l(78, 20), .c(97, 20, 108, 31, 108, 50), .l(108, 82), .c(108, 101, 97, 112, 78, 112),
    .l(42, 112), .c(23, 112, 12, 101, 12, 82), .l(12, 50), .c(12, 31, 23, 20, 42, 20), .z,
  ]

  /// `VISORES.squircle`: its frosted screen.
  static let squircleVisor: [WatchSeg] = [
    .m(45, 31), .l(75, 31), .c(90, 31, 97, 39, 97, 53), .l(97, 79), .c(97, 93, 90, 101, 75, 101),
    .l(45, 101), .c(30, 101, 23, 93, 23, 79), .l(23, 53), .c(23, 39, 30, 31, 45, 31), .z,
  ]
}

/// The Doug's glass piece.
struct WatchQuadroShape: Shape {
  func path(in rect: CGRect) -> Path { WatchVectorShape(segs: WatchDougPaths.quadro).path(in: rect) }
}

/// The Doug's head, alone (`.identity`) or inside its piece (`.inPiece`).
struct WatchDougHeadShape: Shape {
  var place: WatchPlace = .identity

  func path(in rect: CGRect) -> Path { WatchVectorShape(segs: WatchDougPaths.cabeca, place: place).path(in: rect) }
}

/// `#rrggbb` mixed toward another color, as the kit's `mix` does.
enum WatchMix {
  static func rgb(_ hex: String) -> (Double, Double, Double) {
    let digits = hex.hasPrefix("#") ? String(hex.dropFirst()) : hex
    guard digits.count == 6, let v = UInt32(digits, radix: 16) else { return (156, 250, 5) }
    return (Double((v >> 16) & 0xFF), Double((v >> 8) & 0xFF), Double(v & 0xFF))
  }

  static func mix(_ hex: String, toward other: (Double, Double, Double), _ t: Double) -> Color {
    let a = rgb(hex)
    return Color(
      red: (a.0 + (other.0 - a.0) * t) / 255,
      green: (a.1 + (other.1 - a.1) * t) / 255,
      blue: (a.2 + (other.2 - a.2) * t) / 255)
  }

  static func white(_ hex: String, _ t: Double) -> Color { mix(hex, toward: (255, 255, 255), t) }
  static func black(_ hex: String, _ t: Double) -> Color { mix(hex, toward: (0, 0, 0), t) }
}

// MARK: - The face

/// The agent's face, alive. The Doug is always the kit's own Doug drawn here in vectors (the lime glass piece, the
/// glossy black head, two white eyes and never a mouth) so only his eyes move. Another agent shows the picture the
/// phone drew for it (Kit 0.3) once one came over, and until then the kit's bot in its color: a glass shell, a
/// frosted screen and dark ink eyes. It breathes, follows the voice's level, and rests on the always-on display.
struct WatchDougFace: View {
  let hex: String
  let imageURL: URL?
  let revision: Int
  let size: CGFloat
  let mood: WatchFaceMood
  let level: Double
  let ripples: Bool
  let animated: Bool
  /// The Doug (the right hand) or no agent at all: drawn as the Doug.
  let isDoug: Bool

  @Environment(\.isLuminanceReduced) private var isLuminanceReduced
  @State private var breathe = false
  @State private var blink = false

  init(
    hex: String, imageURL: URL? = nil, revision: Int = 0, size: CGFloat = 82, mood: WatchFaceMood = .idle,
    level: Double = 0, ripples: Bool = false, animated: Bool = true, isDoug: Bool = true
  ) {
    self.hex = hex
    self.imageURL = imageURL
    self.revision = revision
    self.size = size
    self.mood = mood
    self.level = level
    self.ripples = ripples
    self.animated = animated
    self.isDoug = isDoug
  }

  /// An agent's face as the store knows it.
  @MainActor
  init(
    agent: WatchAgent?, store: WatchStore, size: CGFloat = 82, mood: WatchFaceMood = .idle, level: Double = 0,
    ripples: Bool = false, animated: Bool = true
  ) {
    let doug = agent == nil || agent?.isRightHand == true
    self.init(
      hex: WatchAgentColor.hex(agent?.color), imageURL: doug ? nil : agent.flatMap { store.faceImageURL(for: $0.id) },
      revision: store.faceRevision, size: size, mood: mood, level: level, ripples: ripples, animated: animated,
      isDoug: doug)
  }

  private var color: Color { WatchTheme.color(hex: hex) }
  private var alive: Bool { animated && !isLuminanceReduced }
  private var voice: CGFloat { CGFloat(min(max(level, 0), 1)) }
  /// One unit of the kit's 120 frame, in points.
  private var s: CGFloat { size / 120 }

  var body: some View {
    ZStack {
      if ripples && !isLuminanceReduced {
        WatchRippleRings(color: isDoug ? WatchTheme.lime : color, size: size)
      }
      face
        .scaleEffect(alive ? (breathe ? 1.02 : 0.99) : 1)
        .rotationEffect(.degrees(alive && mood == .listening ? (breathe ? 1.6 : -1.6) : 0))
        .animation(alive ? .easeInOut(duration: 2.8).repeatForever(autoreverses: true) : .default, value: breathe)
    }
    .frame(width: size, height: size)
    .onAppear { breathe = true }
    .task(id: "\(alive)-\(mood.rawValue)") { await live() }
    .accessibilityHidden(true)
  }

  @ViewBuilder private var face: some View {
    if isDoug {
      doug
    } else if let url = imageURL, let image = WatchFaceImageCache.shared.image(at: url, revision: revision) {
      Image(uiImage: image)
        .resizable()
        .interpolation(.high)
        .scaledToFit()
        .frame(width: size, height: size)
        .shadow(color: Color.black.opacity(0.55), radius: size * 0.1, y: size * 0.03)
    } else {
      bot
    }
  }

  // MARK: The Doug

  private var doug: some View {
    ZStack {
      WatchDougStaticBody(size: size)
        .equatable()
      dougEyes(place: .inPiece)
    }
    .frame(width: size, height: size)
    .shadow(color: Color.black.opacity(0.5), radius: size * 0.06, y: size * 0.03)
  }

  /// `olhosDoDoug`: two white pills, and only their shape tells the mood. Never a mouth.
  @ViewBuilder private func dougEyes(place: WatchPlace) -> some View {
    let y: CGFloat = 69.6
    ZStack {
      ForEach(Array([CGFloat(46.6), CGFloat(73.2)].enumerated()), id: \.offset) { _, x in
        dougEye(x: x, y: y, place: place)
      }
    }
    .frame(width: size, height: size)
    .animation(.easeOut(duration: 0.12), value: level)
    .animation(.spring(response: 0.35, dampingFraction: 0.8), value: mood)
  }

  @ViewBuilder private func dougEye(x: CGFloat, y: CGFloat, place: WatchPlace) -> some View {
    let k = place.k * s
    switch mood {
    case .happy:
      WatchVectorShape(segs: [.m(x - 7.4, y + 4.4), .q(x, y - 10.8, x + 7.4, y + 4.4)], place: place)
        .stroke(Color.white, style: StrokeStyle(lineWidth: 5.8 * k, lineCap: .round, lineJoin: .round))
        .frame(width: size, height: size)
    case .muted:
      pill(width: 18 * k, height: 6.8 * k, at: CGPoint(x: place.x(x) * s, y: place.y(y + 1.3) * s), tilt: 0, glow: 0)
    case .working:
      pill(
        width: 11 * k, height: 14.6 * k, at: CGPoint(x: place.x(x + 4.4) * s, y: place.y(y + 1.2) * s), tilt: 0,
        glow: 0)
    case .waiting:
      pill(width: 11 * k, height: 20.8 * k, at: CGPoint(x: place.x(x) * s, y: place.y(y - 4.4) * s), tilt: 0, glow: 0)
    case .listening:
      pill(
        width: 11 * k * 1.06, height: 20.8 * k * 1.06, at: CGPoint(x: place.x(x) * s, y: place.y(y) * s), tilt: -5,
        glow: 0.25)
    case .speaking:
      pill(
        width: 11 * k, height: 20.8 * k * (0.92 + voice * 0.16), at: CGPoint(x: place.x(x) * s, y: place.y(y) * s),
        tilt: -5, glow: 0.2 + Double(voice) * 0.6)
    case .idle:
      pill(width: 11 * k, height: 20.8 * k, at: CGPoint(x: place.x(x) * s, y: place.y(y) * s), tilt: -5, glow: 0)
    }
  }

  private func pill(width: CGFloat, height: CGFloat, at point: CGPoint, tilt: Double, glow: Double) -> some View {
    Capsule(style: .continuous)
      .fill(Color.white)
      .frame(width: width, height: height)
      .scaleEffect(x: 1, y: blinks ? 0.12 : 1)
      .rotationEffect(.degrees(tilt))
      .shadow(color: Color.white.opacity(glow), radius: width * 0.6)
      .position(point)
  }

  private var blinks: Bool { blink && mood != .happy && mood != .muted }

  // MARK: Another agent, before its picture came over

  /// The kit's bot in the agent's color: a glass shell lit from the top left, a frosted screen and dark ink eyes,
  /// never a mouth (`vidro`, `visor`, `olho`).
  private var bot: some View {
    let ink = WatchTheme.limeInk
    return ZStack {
      WatchBotStaticBody(hex: hex, size: size)
        .equatable()
      ForEach(Array([CGFloat(45.5), CGFloat(74.5)].enumerated()), id: \.offset) { _, x in
        botEye(x: x, y: 66, ink: ink)
      }
    }
    .frame(width: size, height: size)
    .shadow(color: Color.black.opacity(0.5), radius: size * 0.06, y: size * 0.03)
  }

  @ViewBuilder private func botEye(x: CGFloat, y: CGFloat, ink: Color) -> some View {
    switch mood {
    case .working:
      WatchVectorShape(segs: [.m(x - 6, y + 1), .l(x + 6, y + 1)])
        .stroke(ink, style: StrokeStyle(lineWidth: 4.4 * s, lineCap: .round))
        .frame(width: size, height: size)
    case .happy:
      WatchVectorShape(segs: [.m(x - 6, y + 3), .q(x, y - 7, x + 6, y + 3)])
        .stroke(ink, style: StrokeStyle(lineWidth: 4.4 * s, lineCap: .round))
        .frame(width: size, height: size)
    case .muted:
      WatchVectorShape(segs: [.m(x - 6, y - 1), .q(x, y + 6, x + 6, y - 1)])
        .stroke(ink, style: StrokeStyle(lineWidth: 4 * s, lineCap: .round))
        .frame(width: size, height: size)
    default:
      Capsule(style: .continuous)
        .fill(ink)
        .frame(width: 8 * s, height: 14 * s * (mood == .speaking ? 0.9 + voice * 0.2 : 1))
        .scaleEffect(x: 1, y: blinks ? 0.14 : 1)
        .position(x: x * s, y: (mood == .waiting ? y - 3 : y) * s)
        .frame(width: size, height: size)
    }
  }

  // MARK: Life

  /// Blinks now and then; the speaking eyes follow the voice on their own.
  private func live() async {
    guard alive else {
      blink = false
      return
    }
    while !Task.isCancelled {
      let pause = Double.random(in: 2.4...5)
      try? await Task.sleep(nanoseconds: UInt64(pause * 1_000_000_000))
      if Task.isCancelled { return }
      guard mood != .happy, mood != .muted else { continue }
      withAnimation(.easeIn(duration: 0.07)) { blink = true }
      try? await Task.sleep(nanoseconds: 110_000_000)
      withAnimation(.easeOut(duration: 0.1)) { blink = false }
    }
  }

  /// Relative luminance of `#rrggbb` (0 dark, 1 light); the green when it isn't one.
  static func luminance(_ hex: String) -> Double {
    let c = WatchMix.rgb(hex)
    return (0.2126 * c.0 + 0.7152 * c.1 + 0.0722 * c.2) / 255
  }
}

/// Static glass body of the Doug rasterized once into a Metal backing via `.drawingGroup()` so voice-level and blink
/// updates never re-run the five Gaussian blur passes every frame.
private struct WatchDougStaticBody: View, Equatable {
  let size: CGFloat

  private var s: CGFloat { size / 120 }

  var body: some View {
    let piece = WatchQuadroShape()
    let place = WatchPlace.inPiece
    let head = WatchDougHeadShape(place: place)
    let light = WatchTheme.rgb(0xD7FD9B)
    return ZStack {
      // The piece: the green in depth, light from above, the light that crosses it leaving at the bottom right.
      piece.fill(
        LinearGradient(
          stops: [
            .init(color: WatchTheme.rgb(0xE2FF98), location: 0), .init(color: WatchTheme.rgb(0xCEFF63), location: 0.28),
            .init(color: WatchTheme.lime, location: 0.62), .init(color: WatchTheme.rgb(0x72D400), location: 1),
          ], startPoint: UnitPoint(x: 30 / 120, y: 8 / 120), endPoint: UnitPoint(x: 92 / 120, y: 116 / 120)))
      piece.fill(
        LinearGradient(
          colors: [Color.white.opacity(0.34), Color.white.opacity(0.06), Color.white.opacity(0)], startPoint: .top,
          endPoint: .center))
      piece
        .stroke(
          LinearGradient(
            stops: [
              .init(color: light.opacity(0), location: 0), .init(color: light.opacity(0), location: 0.52),
              .init(color: light.opacity(0.72), location: 1),
            ], startPoint: UnitPoint(x: 28 / 120, y: 22 / 120), endPoint: UnitPoint(x: 98 / 120, y: 112 / 120)),
          lineWidth: 13 * s
        )
        .blur(radius: 1.6 * s)
        .clipShape(piece)

      // From afar he floats over the glass and leaves his shadow on it.
      ZStack {
        head
          .fill(WatchTheme.rgb(0x2C4601).opacity(0.17))
          .offset(y: 6 * place.k * s)
        Ellipse()
          .fill(WatchTheme.rgb(0x2C4601).opacity(0.5))
          .frame(width: 56 * place.k * s, height: 7.2 * place.k * s)
          .position(x: place.x(60) * s, y: place.y(108) * s)
      }
      .frame(width: size, height: size)
      .blur(radius: 1.8 * s)
      .clipShape(piece)

      // The head: black and glossy, the light from above, the piece's green coming back from below and the side.
      ZStack {
        head.fill(
          LinearGradient(
            stops: [
              .init(color: WatchTheme.rgb(0x0D0D0F), location: 0), .init(color: WatchTheme.rgb(0x09090A), location: 0.55),
              .init(color: WatchTheme.rgb(0x162205), location: 0.82), .init(color: WatchTheme.rgb(0x385A02), location: 1),
            ], startPoint: UnitPoint(x: 0.5, y: place.y(21) / 120), endPoint: UnitPoint(x: 0.5, y: place.y(102) / 120)))
        Rectangle()
          .fill(
            RadialGradient(
              stops: [
                .init(color: Color.white.opacity(0.2), location: 0), .init(color: Color.white.opacity(0.06), location: 0.5),
                .init(color: Color.white.opacity(0), location: 1),
              ], center: place.unit(58, 27), startRadius: 0, endRadius: 34 * place.k * s)
          )
          .clipShape(head)
        head
          .stroke(
            LinearGradient(
              colors: [Color.white.opacity(0.34), Color.white.opacity(0)],
              startPoint: UnitPoint(x: 0.5, y: place.y(20) / 120), endPoint: UnitPoint(x: 0.5, y: place.y(40) / 120)),
            lineWidth: 1.2 * place.k * s
          )
          .blur(radius: 0.55 * place.k * s)
          .clipShape(head)
        head
          .stroke(
            LinearGradient(
              colors: [WatchTheme.lime.opacity(0), WatchTheme.rgb(0xC0FC5D).opacity(0.6)],
              startPoint: UnitPoint(x: 0.5, y: place.y(88) / 120), endPoint: UnitPoint(x: 0.5, y: place.y(103) / 120)),
            lineWidth: 3 * place.k * s
          )
          .blur(radius: 0.55 * place.k * s)
          .clipShape(head)
        head
          .stroke(
            LinearGradient(
              colors: [WatchTheme.lime.opacity(0), WatchTheme.rgb(0xB0FB44).opacity(0.36)],
              startPoint: UnitPoint(x: place.x(70) / 120, y: 0.5), endPoint: UnitPoint(x: place.x(97) / 120, y: 0.5)),
            lineWidth: 2.6 * place.k * s
          )
          .blur(radius: 1.3 * place.k * s)
          .clipShape(head)
      }

      // The piece's fine rim stays on the outer border, clear of the eyes.
      piece
        .stroke(
          LinearGradient(
            stops: [
              .init(color: Color.white.opacity(0.9), location: 0), .init(color: Color.white.opacity(0.22), location: 0.35),
              .init(color: Color.white.opacity(0.06), location: 0.7), .init(color: Color.white.opacity(0.4), location: 1),
            ], startPoint: .topLeading, endPoint: .bottomTrailing),
          lineWidth: 3.4 * s
        )
        .clipShape(piece)
    }
    .frame(width: size, height: size)
    .drawingGroup()
  }
}

/// Static glass shell and frosted visor of a bot cached via `.drawingGroup()` to avoid per-frame Gaussian blurs.
private struct WatchBotStaticBody: View, Equatable {
  let hex: String
  let size: CGFloat

  private var s: CGFloat { size / 120 }
  private var color: Color { WatchTheme.color(hex: hex) }

  var body: some View {
    let shell = WatchVectorShape(segs: WatchDougPaths.squircle)
    let screen = WatchVectorShape(segs: WatchDougPaths.squircleVisor)
    return ZStack {
      shell.fill(
        LinearGradient(
          stops: [
            .init(color: WatchMix.white(hex, 0.3), location: 0), .init(color: color, location: 0.4),
            .init(color: WatchMix.black(hex, 0.4), location: 1),
          ], startPoint: UnitPoint(x: 30 / 120, y: 8 / 120), endPoint: UnitPoint(x: 92 / 120, y: 116 / 120)))
      shell
        .stroke(
          LinearGradient(
            stops: [
              .init(color: WatchMix.white(hex, 0.6).opacity(0), location: 0),
              .init(color: WatchMix.white(hex, 0.6).opacity(0), location: 0.52),
              .init(color: WatchMix.white(hex, 0.6).opacity(0.72), location: 1),
            ], startPoint: UnitPoint(x: 28 / 120, y: 22 / 120), endPoint: UnitPoint(x: 98 / 120, y: 112 / 120)),
          lineWidth: 13 * s
        )
        .blur(radius: 1.6 * s)
        .clipShape(shell)
      shell
        .stroke(
          LinearGradient(
            colors: [Color.white.opacity(0.85), Color.white.opacity(0.16), Color.white.opacity(0.4)],
            startPoint: .topLeading, endPoint: .bottomTrailing),
          lineWidth: 3.4 * s
        )
        .clipShape(shell)

      // The screen: frosted ice floating over the shell, its shadow under it.
      screen
        .fill(WatchMix.black(hex, 0.74).opacity(0.44))
        .offset(y: 2.8 * s)
        .blur(radius: 1.6 * s)
      screen.fill(
        LinearGradient(
          colors: [WatchMix.white(hex, 0.3), color], startPoint: UnitPoint(x: 30 / 120, y: 8 / 120),
          endPoint: UnitPoint(x: 92 / 120, y: 116 / 120)))
      screen.fill(
        LinearGradient(
          colors: [WatchMix.white(hex, 0.84).opacity(0.56), WatchMix.white(hex, 0.84).opacity(0.2)],
          startPoint: UnitPoint(x: 0.5, y: 31 / 120), endPoint: UnitPoint(x: 0.5, y: 101 / 120)))
      screen
        .stroke(
          LinearGradient(
            stops: [
              .init(color: Color.white.opacity(0.95), location: 0), .init(color: Color.white.opacity(0.16), location: 0.35),
              .init(color: Color.white.opacity(0.05), location: 0.7), .init(color: Color.white.opacity(0.5), location: 1),
            ], startPoint: .topLeading, endPoint: .bottomTrailing),
          lineWidth: 2.8 * s
        )
        .clipShape(screen)
    }
    .frame(width: size, height: size)
    .drawingGroup()
  }
}

// MARK: - The voice orb

/// The phone's voice orb (`VoiceOrb.tsx`) for the wrist: a glow in the accent behind that breathes and swells with the
/// voice, a faint hairline ring around, and a sphere of clear glass around the face with a wet light at its top left
/// and a fine rim brighter on top. Dimmed on the always-on display: the glass alone, no glow.
struct WatchVoiceOrb<Content: View>: View {
  let color: Color
  let orbSize: CGFloat
  let level: Double
  let isDimmed: Bool
  let content: Content

  @Environment(\.isLuminanceReduced) private var isLuminanceReduced
  @State private var breathe = false

  init(
    color: Color = WatchTheme.lime, orbSize: CGFloat = 104, level: Double = 0, isDimmed: Bool = false,
    @ViewBuilder content: () -> Content
  ) {
    self.color = color
    self.orbSize = orbSize
    self.level = level
    self.isDimmed = isDimmed
    self.content = content()
  }

  private var dim: Bool { isDimmed || isLuminanceReduced }
  private var voice: CGFloat { CGFloat(min(max(level, 0), 1)) }

  var body: some View {
    ZStack {
      if !dim {
        Circle()
          .fill(
            RadialGradient(
              stops: [
                .init(color: color.opacity(0.32), location: 0), .init(color: color.opacity(0.12), location: 0.5),
                .init(color: color.opacity(0), location: 1),
              ], center: .center, startRadius: orbSize * 0.3, endRadius: orbSize * 0.78)
          )
          .frame(width: orbSize * 1.6, height: orbSize * 1.6)
          .scaleEffect((breathe ? 1.04 : 0.96) + voice * 0.14)
          .opacity(0.75 + Double(voice) * 0.25)
          .animation(.easeOut(duration: 0.14), value: level)
          .animation(.easeInOut(duration: 3).repeatForever(autoreverses: true), value: breathe)
        Circle()
          .stroke(color.opacity(0.24), lineWidth: 1)
          .frame(width: orbSize * 1.16, height: orbSize * 1.16)
          .scaleEffect(1 + voice * 0.04)
      } else {
        Circle()
          .stroke(color.opacity(0.24), lineWidth: 1)
          .frame(width: orbSize * 1.16, height: orbSize * 1.16)
      }
      Circle()
        .fill(
          RadialGradient(
            colors: [Color.white.opacity(0.22), Color.white.opacity(0.03)], center: UnitPoint(x: 0.3, y: 0.24),
            startRadius: 0, endRadius: orbSize * 0.8)
        )
        .background(Circle().fill(WatchTheme.black.opacity(0.55)))
        .frame(width: orbSize, height: orbSize)
        .opacity(dim ? 0.5 : 1)
      content
        .opacity(dim ? 0.55 : 1)
      Circle()
        .fill(
          RadialGradient(
            colors: [Color.white.opacity(0.28), Color.white.opacity(0)], center: UnitPoint(x: 0.28, y: 0.2),
            startRadius: 0, endRadius: orbSize * 0.24)
        )
        .frame(width: orbSize, height: orbSize)
        .allowsHitTesting(false)
        .opacity(dim ? 0.3 : 1)
      Circle()
        .strokeBorder(
          LinearGradient(
            colors: [Color.white.opacity(0.34), Color.white.opacity(0.08)], startPoint: .top, endPoint: .bottom),
          lineWidth: 1
        )
        .frame(width: orbSize, height: orbSize)
        .opacity(dim ? 0.5 : 1)
    }
    .frame(width: orbSize, height: orbSize)
    .onAppear { breathe = !dim }
    .onChange(of: dim) { _, value in breathe = !value }
  }
}

// MARK: - Light and motion

/// Three thin rings that leave the face one after another: the call opening.
struct WatchRippleRings: View {
  let color: Color
  let size: CGFloat

  @State private var spread = false

  init(color: Color, size: CGFloat) {
    self.color = color
    self.size = size
  }

  var body: some View {
    ZStack {
      ForEach(0..<3, id: \.self) { index in
        Circle()
          .stroke(color.opacity(0.55), lineWidth: 1)
          .frame(width: size, height: size)
          .scaleEffect(spread ? 1.9 : 0.98)
          .opacity(spread ? 0 : 0.7)
          .animation(
            .easeOut(duration: 2.6).repeatForever(autoreverses: false).delay(Double(index) * 0.85), value: spread)
      }
    }
    .allowsHitTesting(false)
    .onAppear { spread = true }
  }
}

/// The light along the bottom edge: the lock screen's 2 pt glow, brighter with the voice and breathing when quiet,
/// over a faint lift of the same color. Restrained: it lights the edge, never floods the screen.
struct WatchAuroraGlow: View {
  let color: Color
  let level: Double
  let height: CGFloat

  @Environment(\.isLuminanceReduced) private var isLuminanceReduced
  @State private var pulse = false

  init(color: Color, level: Double = 0, height: CGFloat = 92) {
    self.color = color
    self.level = level
    self.height = height
  }

  private var voice: Double { min(max(level, 0), 1) }

  var body: some View {
    GeometryReader { geo in
      let width = geo.size.width
      ZStack(alignment: .bottom) {
        Ellipse()
          .fill(
            RadialGradient(
              colors: [color.opacity(0.16 + voice * 0.12), color.opacity(0)], center: .center, startRadius: 0,
              endRadius: max(width * 0.55, 1))
          )
          .frame(width: width * 1.2, height: height * 0.9)
          .offset(y: height * 0.45)
        WatchBottomGlow(color: color, intensity: 0.55 + voice * 0.45 + (pulse ? 0.1 : 0))
          .frame(width: width * (0.55 + voice * 0.2))
          .padding(.bottom, 1)
      }
      .frame(width: width, height: geo.size.height, alignment: .bottom)
    }
    .animation(.easeOut(duration: 0.15), value: level)
    .animation(
      isLuminanceReduced ? .default : .easeInOut(duration: 2.2).repeatForever(autoreverses: true), value: pulse
    )
    .opacity(isLuminanceReduced ? 0.2 : 1)
    .allowsHitTesting(false)
    .ignoresSafeArea()
    .onAppear { pulse = true }
    .accessibilityHidden(true)
  }
}

/// The voice as the phone draws it (`voice-look.ts`, `VOICE_SHAPE`): uneven bars, lit from the top, moving with the
/// level.
struct WatchWaveformView: View {
  let level: Double
  let color: Color
  let highlight: Color
  let bars: Int
  let height: CGFloat

  @Environment(\.isLuminanceReduced) private var isLuminanceReduced

  /// The phone's profile, its first fourteen.
  static let shape: [CGFloat] = [10, 18, 30, 22, 40, 28, 14, 34, 44, 26, 16, 30, 20, 12]

  init(
    level: Double, color: Color = WatchTheme.lime, highlight: Color = WatchTheme.rgb(0xF2FFC2), bars: Int = 14,
    height: CGFloat = 34
  ) {
    self.level = level
    self.color = color
    self.highlight = highlight
    self.bars = bars
    self.height = height
  }

  var body: some View {
    let count = max(1, bars)
    let barWidth: CGFloat = 3
    let spacing: CGFloat = 2.5
    let totalWidth = CGFloat(count) * barWidth + CGFloat(max(0, count - 1)) * spacing
    let gradient = Gradient(colors: [highlight, color])
    TimelineView(.animation(minimumInterval: 1.0 / 15.0, paused: isLuminanceReduced || level < 0.005)) { context in
      let time = context.date.timeIntervalSinceReferenceDate
      Canvas { ctx, canvasSize in
        let startX = (canvasSize.width - totalWidth) / 2
        for index in 0..<count {
          let h = barHeight(index, time: time)
          let x = startX + CGFloat(index) * (barWidth + spacing)
          let y = (canvasSize.height - h) / 2
          let rect = CGRect(x: x, y: y, width: barWidth, height: h)
          let shading = GraphicsContext.Shading.linearGradient(
            gradient,
            startPoint: CGPoint(x: rect.midX, y: rect.minY),
            endPoint: CGPoint(x: rect.midX, y: rect.maxY))
          ctx.fill(Path(roundedRect: rect, cornerRadius: 1.5, style: .continuous), with: shading)
        }
      }
      .frame(width: totalWidth, height: height)
      .shadow(color: color.opacity(0.45), radius: 3)
    }
    .accessibilityHidden(true)
  }

  private func barHeight(_ index: Int, time: TimeInterval) -> CGFloat {
    let shape = Self.shape
    let at = Int((Double(index) / Double(max(1, bars - 1)) * Double(shape.count - 1)).rounded())
    let profile = shape[min(max(at, 0), shape.count - 1)] / 44
    let voice = min(max(level, 0), 1)
    let sway = 0.8 + 0.2 * sin(time * 4.2 + Double(index) * 0.73) * min(1, voice * 4 + 0.15)
    let h = height * profile * CGFloat(min(1, 0.3 + voice * 1.4) * sway)
    return max(3, h)
  }
}

/// A plan's steps as segments (the lock screen's `StepSegments`): done in the color with its glow, the one under
/// way half lit, the rest the track.
struct WatchStepBar: View {
  let done: Int
  let total: Int
  let color: Color

  init(done: Int, total: Int, color: Color = WatchTheme.lime) {
    self.done = done
    self.total = total
    self.color = color
  }

  var body: some View {
    HStack(spacing: 3) {
      ForEach(0..<max(1, min(total, 10)), id: \.self) { index in
        GeometryReader { geo in
          ZStack(alignment: .leading) {
            Capsule().fill(Color.white.opacity(0.13))
            if index < done {
              Capsule().fill(color).shadow(color: color.opacity(0.6), radius: 3)
            } else if index == done && total > 0 {
              Capsule().fill(color.opacity(0.85)).frame(width: geo.size.width * 0.5)
            }
          }
        }
        .frame(height: 4)
      }
    }
    .accessibilityElement()
    .accessibilityValue("\(done) / \(total)")
  }
}
