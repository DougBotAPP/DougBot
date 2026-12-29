import SwiftUI
import WatchKit

/// The watch's look (docs/adr/doug-0170-apple-watch.md): the phone's Vidro Lima made for an OLED wrist. The stage is
/// the phone's (`Stage.tsx`: #070807 with a faint light at the top left and a cool haze at the bottom right), every
/// surface is one flat dark glass with a bevel lit from the top left (`glass-look.ts`), the ink and the green are the
/// identity's (`tokens.ts`: `DB_DARK`, `VERDE_BOTAO`), and buttons keep the identity's 12 pt corner (`DB_RAIO.r2`, no
/// pills).
enum WatchTheme {
  /// The stage: an OLED black with a breath of green in it.
  static let black = rgb(0x070807)
  /// `card`: panels, rows and cards.
  static let card = rgb(0x141615)
  /// The same surface under the name the earlier views used.
  static let stage = card
  /// `clear`: a selected or secondary control.
  static let clear = rgb(0x1C1E1D)
  /// `own`: the person's own message.
  static let own = rgb(0x232524)
  /// `plate`: a small control, the corner buttons.
  static let plate = rgb(0x181A19)
  /// `well`: a recessed field or track.
  static let well = rgb(0x0E100F)

  static let ink = rgb(0xF2F3EF)
  static let ink2 = rgb(0x999999)
  static let ink3 = rgb(0x6B6B6B)

  /// The Doug's green and `VERDE_BOTAO`'s ends.
  static let lime = rgb(0x9CFA05)
  static let limeLight = rgb(0xC5FF52)
  static let limeDeep = rgb(0x84E407)
  /// Words on the green.
  static let limeInk = rgb(0x0A0A0A)
  static let amber = rgb(0xF5B544)
  static let crimson = rgb(0xF2555A)
  /// The hang-up button: a deeper red than the error's words, so it reads as a button.
  static let hangUp = rgb(0xF23B43)
  /// The agent's words in a call.
  static let transcriptAgent = rgb(0xF4F6F0)
  /// The person's own words in a call, softer.
  static let transcriptMe = rgb(0x9A9E96)
  /// A plain hairline, where a bevel would be too much.
  static let hairline = Color.white.opacity(0.12)

  /// The bevel every glass surface carries: brightest at the top left, where the light comes from.
  static let bevel = LinearGradient(
    colors: [Color.white.opacity(0.24), Color.white.opacity(0.11), Color.white.opacity(0.05)],
    startPoint: .topLeading, endPoint: .bottomTrailing)
  static let bevelWidth: CGFloat = 0.85

  /// `VERDE_BOTAO`: the main action's green, lit from above.
  static let limeButton = LinearGradient(
    stops: [
      .init(color: limeLight, location: 0), .init(color: lime, location: 0.55),
      .init(color: limeDeep, location: 1),
    ], startPoint: .top, endPoint: .bottom)

  static func rgb(_ value: UInt32) -> Color {
    Color(
      red: Double((value >> 16) & 0xFF) / 255,
      green: Double((value >> 8) & 0xFF) / 255,
      blue: Double(value & 0xFF) / 255)
  }

  /// `#rrggbb` as a color; anything else is the green.
  static func color(hex: String) -> Color {
    let digits = hex.hasPrefix("#") ? String(hex.dropFirst()) : hex
    guard digits.count == 6, let value = UInt32(digits, radix: 16) else { return lime }
    return rgb(value)
  }

  /// The agent's own color, as the faces are drawn on (`WatchAgentColor`); the green for the Doug or none.
  static func agentColor(_ agent: WatchAgent?) -> Color {
    color(hex: WatchAgentColor.hex(agent?.color))
  }

  /// Where an agent's work is, as a color: green at work, amber waiting on the person, quiet otherwise.
  static func statusColor(for status: String) -> Color {
    switch status {
    case "working", "work", "running": return lime
    case "waiting", "wait", "waiting_approval", "waiting_input": return amber
    case "failed": return crimson
    case "queued": return ink2
    default: return ink3
    }
  }

  /// An agent's status is worth a dot on the stage.
  static func statusShows(_ status: String) -> Bool {
    status == "working" || status == "waiting"
  }

  /// The small monospaced capitals over sections and under names (the lock screen's eyebrows).
  static func eyebrow(_ size: CGFloat = 10) -> Font {
    .system(size: size, weight: .semibold, design: .monospaced)
  }
}

// MARK: - Glass

extension View {
  /// A small dark glass disc with its bevel: the corner buttons and the call dock's side buttons.
  func watchGlassCircle(size: CGFloat = 38, tint: Color? = nil, fill: Color = WatchTheme.plate) -> some View {
    frame(width: size, height: size)
      .background {
        ZStack {
          Circle().fill(fill)
          if let tint { Circle().fill(tint) }
        }
      }
      .overlay(Circle().strokeBorder(WatchTheme.bevel, lineWidth: WatchTheme.bevelWidth))
      .clipShape(Circle())
  }

  /// A flat dark glass card with its bevel: rows on the stage, the fallback and failure cards.
  func watchGlassCard(cornerRadius: CGFloat = 16, tint: Color? = nil, fill: Color = WatchTheme.card) -> some View {
    background {
      ZStack {
        RoundedRectangle(cornerRadius: cornerRadius, style: .continuous).fill(fill)
        if let tint {
          RoundedRectangle(cornerRadius: cornerRadius, style: .continuous).fill(tint)
        }
      }
    }
    .overlay(
      RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        .strokeBorder(WatchTheme.bevel, lineWidth: WatchTheme.bevelWidth)
    )
  }

  /// A list row drawn as a glass card instead of the system's grey plate.
  func watchGlassRow(cornerRadius: CGFloat = 16, tint: Color? = nil, glow: Color? = nil) -> some View {
    listRowBackground(
      RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        .fill(WatchTheme.card)
        .overlay {
          if let tint {
            RoundedRectangle(cornerRadius: cornerRadius, style: .continuous).fill(tint)
          }
        }
        .overlay(
          RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
            .strokeBorder(WatchTheme.bevel, lineWidth: WatchTheme.bevelWidth)
        )
        .overlay(alignment: .bottom) {
          if let glow {
            WatchBottomGlow(color: glow)
              .padding(.horizontal, cornerRadius)
          }
        }
    )
  }
}

/// The monospaced capitals that head a list's section.
struct WatchSectionHeader: View {
  let title: String

  var body: some View {
    Text(title.uppercased())
      .font(WatchTheme.eyebrow(10))
      .tracking(1.2)
      .foregroundStyle(WatchTheme.ink3)
  }
}

/// A round glass button that gives a little when pressed.
struct WatchGlassCircleStyle: ButtonStyle {
  var size: CGFloat = 38
  var tint: Color?
  var foreground: Color = WatchTheme.ink
  var fill: Color = WatchTheme.plate

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .font(.system(size: size * 0.4, weight: .semibold))
      .foregroundStyle(foreground)
      .watchGlassCircle(size: size, tint: tint, fill: fill)
      .scaleEffect(configuration.isPressed ? 0.9 : 1)
      .animation(.spring(response: 0.25, dampingFraction: 0.7), value: configuration.isPressed)
  }
}

/// A solid round button: the call dock's hang-up, with a white edge on top like the green buttons.
struct WatchSolidCircleStyle: ButtonStyle {
  private static let rimGradient = LinearGradient(
    colors: [Color.white.opacity(0.5), Color.white.opacity(0.06)], startPoint: .top, endPoint: .bottom)

  var size: CGFloat = 52
  var fill: Color = WatchTheme.hangUp
  var foreground: Color = .white

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .font(.system(size: size * 0.38, weight: .bold))
      .foregroundStyle(foreground)
      .frame(width: size, height: size)
      .background(
        Circle().fill(
          LinearGradient(
            colors: [fill.opacity(0.92), fill, fill.opacity(0.82)], startPoint: .top, endPoint: .bottom))
      )
      .overlay(
        Circle().strokeBorder(Self.rimGradient, lineWidth: 0.9)
      )
      .shadow(color: fill.opacity(0.45), radius: 8, y: 2)
      .scaleEffect(configuration.isPressed ? 0.9 : 1)
      .animation(.spring(response: 0.25, dampingFraction: 0.7), value: configuration.isPressed)
  }
}

/// A full-width button with the identity's 12 pt corner (never a pill): green says yes, glass the rest, red stops.
struct WatchCapsuleStyle: ButtonStyle {
  private static let brightEdgeGradient = LinearGradient(
    colors: [Color.white.opacity(0.72), Color.white.opacity(0.12), Color.black.opacity(0.12)],
    startPoint: .top, endPoint: .bottom)

  enum Kind {
    case lime, glass, danger
  }

  var kind: Kind = .glass
  var height: CGFloat = 38

  private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: 12, style: .continuous) }

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .font(.system(size: 15, weight: .semibold))
      .lineLimit(1)
      .minimumScaleFactor(0.75)
      .foregroundStyle(foreground)
      .frame(maxWidth: .infinity, minHeight: height)
      .padding(.horizontal, 10)
      .background { plate }
      .overlay { edge }
      .clipShape(shape)
      .scaleEffect(configuration.isPressed ? 0.96 : 1)
      .opacity(configuration.isPressed ? 0.86 : 1)
      .animation(.spring(response: 0.25, dampingFraction: 0.75), value: configuration.isPressed)
  }

  private var foreground: Color {
    switch kind {
    case .lime: return WatchTheme.limeInk
    case .glass: return WatchTheme.ink
    case .danger: return .white
    }
  }

  @ViewBuilder private var plate: some View {
    switch kind {
    case .lime: shape.fill(WatchTheme.limeButton)
    case .glass: shape.fill(WatchTheme.clear)
    case .danger: shape.fill(WatchTheme.crimson)
    }
  }

  /// The green and the red get a bright white edge on top; the glass its bevel from the top left.
  @ViewBuilder private var edge: some View {
    switch kind {
    case .glass:
      shape.strokeBorder(WatchTheme.bevel, lineWidth: WatchTheme.bevelWidth)
    case .lime, .danger:
      shape.strokeBorder(Self.brightEdgeGradient, lineWidth: 0.9)
    }
  }
}

// MARK: - Light

/// The lock screen's glow (targets/live-activity/DougLook.swift, `Glow`): a 2 pt line that fades at both ends.
struct WatchBottomGlow: View {
  let color: Color
  var intensity: Double = 1

  var body: some View {
    Capsule()
      .fill(
        LinearGradient(
          colors: [color.opacity(0), color, color.opacity(0)], startPoint: .leading, endPoint: .trailing)
      )
      .frame(height: 2)
      .opacity(min(1, max(0, intensity)))
      .shadow(color: color.opacity(0.9), radius: 6)
      .allowsHitTesting(false)
      .accessibilityHidden(true)
  }
}

/// The phone's stage (`Stage.tsx`) for the wrist: OLED black, a restrained light in the accent at the top left that
/// feathers to nothing, and a faint cool haze at the bottom right. Never a colored wash over the whole screen.
struct WatchStageCanvas: View, Equatable {
  var accent: Color = WatchTheme.lime
  /// The always-on display keeps only the black.
  var dimmed = false

  var body: some View {
    GeometryReader { geo in
      let side = max(geo.size.width, geo.size.height)
      ZStack {
        WatchTheme.black
        if !dimmed {
          RadialGradient(
            stops: [
              .init(color: accent.opacity(0.15), location: 0),
              .init(color: accent.opacity(0.07), location: 0.45),
              .init(color: accent.opacity(0), location: 1),
            ], center: UnitPoint(x: 0.12, y: 0.08), startRadius: 0, endRadius: side * 0.8)
          RadialGradient(
            stops: [
              .init(color: Color.white.opacity(0.05), location: 0),
              .init(color: Color.white.opacity(0.02), location: 0.5),
              .init(color: Color.white.opacity(0), location: 1),
            ], center: UnitPoint(x: 0.95, y: 0.98), startRadius: 0, endRadius: side * 0.7)
        }
      }
    }
    .ignoresSafeArea()
    .allowsHitTesting(false)
    .accessibilityHidden(true)
  }
}

// MARK: - Haptics

/// The wrist's taps for what the views do themselves; the store plays its own for the call and the server's news.
enum WatchHaptics {
  @MainActor
  static func play(_ type: WKHapticType) {
    WKInterfaceDevice.current().play(type)
  }

  @MainActor
  static func tap() { play(.click) }

  @MainActor
  static func click() { play(.click) }

  @MainActor
  static func success() { play(.success) }
}
