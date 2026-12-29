import ActivityKit
import AppIntents
import SwiftUI
import UIKit
import WidgetKit

/// A voice call with an agent on the lock screen and in the Dynamic Island (docs/adr/doug-0126-talk-from-the-button.md,
/// look of docs/adr/doug-0021-lock-screen.md, addendum 2026-12-04): the agent's face, whether it talks or listens in
/// green, the call's time in mono, a green wave and the microphone and end buttons. Never what was said: anyone can read
/// a locked phone.
struct DougCallActivity: Widget {
  var body: some WidgetConfiguration {
    ActivityConfiguration(for: DougCallAttributes.self) { context in
      CallCardRouter(context: context)
    } dynamicIsland: { context in
      let s = context.state
      let a = context.attributes
      let look = callFaceLook(s.phase)
      // Decode the caller's face PNG once per snapshot and reuse across expanded, compact, and minimal regions.
      let callFace = FaceStore.image(agentId: a.agentId, look: look, dark: true)
      return DynamicIsland {
        DynamicIslandExpandedRegion(.leading) {
          PreloadedCallFace(image: callFace, name: a.agentName, color: a.agentColor, dark: true, size: 44)
            .equatable()
            .padding(.leading, 4)
            .padding(.top, 2)
        }
        DynamicIslandExpandedRegion(.trailing) {
          CallTime(startedAt: a.startedAt, dark: true, size: 14).equatable().padding(.trailing, 6).padding(.top, 4)
        }
        DynamicIslandExpandedRegion(.center) {
          CallWords(agentName: a.agentName, line: s.line, failed: s.phase == "failed", dark: true)
            .equatable()
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, 2)
        }
        DynamicIslandExpandedRegion(.bottom) {
          HStack(spacing: 12) {
            CallWave(phase: s.phase, muted: s.muted, height: 26).equatable()
            Spacer(minLength: 8)
            CallButtons(muted: s.muted, dark: true).equatable()
          }
          .padding(.horizontal, 6)
          .padding(.top, 4)
        }
      } compactLeading: {
        PreloadedCallFace(image: callFace, name: a.agentName, color: a.agentColor, dark: true, size: 24)
          .equatable()
          .padding(.leading, 2)
      } compactTrailing: {
        CallWave(phase: s.phase, muted: s.muted, height: 14).equatable().frame(width: 30)
      } minimal: {
        PreloadedCallFace(image: callFace, name: a.agentName, color: a.agentColor, dark: true, size: 22).equatable()
      }
      .keylineTint(Palette.green)
    }
    .watchSmartStack()
  }
}

private func callFaceLook(_ phase: String) -> String {
  phase == "speaking" ? "trabalhando" : "ok"
}

private struct PreloadedCallFace: View, Equatable {
  let image: UIImage?
  let name: String
  let color: String
  let dark: Bool
  let size: CGFloat

  static func == (lhs: Self, rhs: Self) -> Bool {
    lhs.image === rhs.image && lhs.name == rhs.name && lhs.color == rhs.color && lhs.dark == rhs.dark
      && lhs.size == rhs.size
  }

  var body: some View {
    if let image {
      Image(uiImage: image)
        .resizable()
        .interpolation(.high)
        .scaledToFit()
        .frame(width: size, height: size)
        .shadow(color: .black.opacity(dark ? 0.45 : 0.18), radius: size * 0.1, y: size * 0.08)
    } else {
      RoundedRectangle(cornerRadius: size * 0.3, style: .continuous)
        .fill(Palette.color(hex: color) ?? Palette.green)
        .frame(width: size * 0.86, height: size * 0.86)
        .overlay(
          Text(String(name.prefix(1)))
            .textCase(.uppercase)
            .font(.system(size: size * 0.4, weight: .bold, design: .rounded))
            .foregroundStyle(Color(red: 0.04, green: 0.04, blue: 0.04))
        )
        .frame(width: size, height: size)
    }
  }
}

private struct CallCardRouter: View {
  let context: ActivityViewContext<DougCallAttributes>

  var body: some View {
    if #available(iOS 18.0, *) {
      WatchAwareCallCard(context: context)
    } else {
      CallCard(context: context)
    }
  }
}

@available(iOS 18.0, *)
private struct WatchAwareCallCard: View {
  let context: ActivityViewContext<DougCallAttributes>
  @Environment(\.activityFamily) private var activityFamily

  var body: some View {
    switch activityFamily {
    case .small:
      WatchCallCard(context: context)
    default:
      CallCard(context: context)
    }
  }
}

@available(iOS 18.0, *)
private struct WatchCallCard: View {
  let context: ActivityViewContext<DougCallAttributes>
  @Environment(\.isLuminanceReduced) private var dimmed

  private static let tint = Color(red: 0x14 / 255, green: 0x16 / 255, blue: 0x15 / 255)

  var body: some View {
    let s = context.state
    let a = context.attributes
    let ink = Ink(dark: true)
    let tone = s.phase == "failed" ? ink.error : Palette.green

    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        CallFace(
          agentId: a.agentId, agentName: a.agentName, agentColor: a.agentColor, look: callFaceLook(s.phase), dark: true,
          size: 24
        )
        .equatable()
        Text(a.agentName)
          .font(.system(size: 12, weight: .bold))
          .foregroundStyle(ink.text)
          .lineLimit(1)
        Spacer(minLength: 4)
        CallTime(startedAt: a.startedAt, dark: true, size: 11).equatable()
      }
      HStack(spacing: 6) {
        Text(s.line)
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(tone)
          .lineLimit(1)
        Spacer(minLength: 6)
        CallWave(phase: s.phase, muted: s.muted, height: 15, dimmed: dimmed)
          .equatable()
          .opacity(dimmed ? 0.5 : 1)
      }
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 9)
    .overlay(alignment: .bottom) {
      if !dimmed { Glow(color: Palette.green, inset: 18) }
    }
    .activityBackgroundTint(Self.tint)
    .activitySystemActionForegroundColor(ink.text)
  }
}

private struct CallCard: View {
  let context: ActivityViewContext<DougCallAttributes>
  @Environment(\.colorScheme) private var scheme
  @Environment(\.isLuminanceReduced) private var dimmed

  var body: some View {
    let s = context.state
    let a = context.attributes
    let ink = Ink(scheme)
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 6) {
        Circle().fill(Palette.green).frame(width: 6, height: 6)
          .shadow(color: Palette.green.opacity(dimmed ? 0 : 0.9), radius: dimmed ? 0 : 3)
        (Text("call.label", tableName: "DougTalk") + Text(" · \(a.brand)"))
          .textCase(.uppercase)
          .font(.system(size: 10, weight: .semibold, design: .monospaced))
          .tracking(1.2)
          .foregroundStyle(ink.text3)
          .lineLimit(1)
      }
      .padding(.bottom, 9)
      HStack(alignment: .center, spacing: 10) {
        CallFace(
          agentId: a.agentId, agentName: a.agentName, agentColor: a.agentColor, look: callFaceLook(s.phase),
          dark: ink.dark, size: 42
        )
        .equatable()
        CallWords(agentName: a.agentName, line: s.line, failed: s.phase == "failed", dark: ink.dark).equatable()
        Spacer(minLength: 8)
        CallTime(startedAt: a.startedAt, dark: ink.dark, size: 14).equatable()
      }
      HStack(spacing: 12) {
        CallWave(phase: s.phase, muted: s.muted, height: 28, dimmed: dimmed).equatable()
        Spacer(minLength: 8)
        CallButtons(muted: s.muted, dark: ink.dark).equatable()
      }
      .padding(.top, 10)
    }
    .padding(.horizontal, 16)
    .padding(.top, 13)
    .padding(.bottom, 14)
    .overlay(alignment: .bottom) {
      if !dimmed { Glow(color: Palette.green) }
    }
    .activityBackgroundTint(ink.glass)
    .activitySystemActionForegroundColor(ink.text)
  }
}

private struct CallFace: View, Equatable {
  let agentId: String
  let agentName: String
  let agentColor: String
  let look: String
  let dark: Bool
  let size: CGFloat

  var body: some View {
    AgentFace(agentId: agentId, name: agentName, color: agentColor, look: look, dark: dark, size: size)
  }
}

private struct CallWords: View, Equatable {
  let agentName: String
  let line: String
  let failed: Bool
  let dark: Bool

  var body: some View {
    let ink = Ink(dark: dark)
    VStack(alignment: .leading, spacing: 2) {
      Text(agentName).font(.system(size: 15, weight: .bold)).foregroundStyle(ink.text)
        .lineLimit(1)
      Text(line)
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(failed ? ink.error : ink.green)
        .lineLimit(1)
    }
  }
}

private struct CallTime: View, Equatable {
  let startedAt: Date
  let dark: Bool
  let size: CGFloat

  var body: some View {
    let ink = Ink(dark: dark)
    Text(startedAt, style: .timer)
      .font(.system(size: size, weight: .semibold, design: .monospaced))
      .monospacedDigit()
      .foregroundStyle(ink.text)
      .multilineTextAlignment(.trailing)
      .frame(width: 62, alignment: .trailing)
  }
}

/// The call's wave in green: tall while the agent talks, low while it listens, flat with the microphone off. A
/// drawing of the state, never the sound itself (the card can't move with it).
private struct CallWave: View, Equatable {
  let phase: String
  let muted: Bool
  let height: CGFloat
  var dimmed: Bool = false

  private static let speaking: [CGFloat] = [0.3, 0.6, 0.9, 0.45, 0.75, 1, 0.5, 0.8, 0.35, 0.65, 0.95, 0.45, 0.25, 0.6]
  private static let listening: [CGFloat] = [0.2, 0.3, 0.4, 0.25, 0.35, 0.45, 0.3, 0.4, 0.2, 0.3, 0.4, 0.25, 0.2, 0.3]
  private static let flat: [CGFloat] = Array(repeating: 0.12, count: 14)

  var body: some View {
    let bars = muted || phase == "connecting" || phase == "failed"
      ? Self.flat
      : phase == "speaking" ? Self.speaking : Self.listening
    let barColor = Palette.green.opacity(muted ? 0.45 : 1)
    HStack(alignment: .center, spacing: 3) {
      ForEach(bars.indices, id: \.self) { index in
        Capsule()
          .fill(barColor)
          .frame(width: 3, height: max(3, height * bars[index]))
      }
    }
    .frame(height: height)
    .shadow(color: Palette.green.opacity(dimmed ? 0 : 0.5), radius: dimmed ? 0 : 4)
  }
}

private struct CallButtons: View, Equatable {
  let muted: Bool
  let dark: Bool

  var body: some View {
    if #available(iOS 17.0, *) {
      let ink = Ink(dark: dark)
      HStack(spacing: 8) {
        Button(intent: DougCallMuteIntent()) {
          Image(systemName: muted ? "mic.slash.fill" : "mic.fill")
            .font(.system(size: 15, weight: .semibold))
            .foregroundStyle(ink.text)
            .frame(width: 40, height: 40)
            .background(Circle().fill(ink.plate))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text("call.mute", tableName: "DougTalk"))
        Button(intent: DougCallEndIntent()) {
          Image(systemName: "xmark")
            .font(.system(size: 15, weight: .bold))
            .foregroundStyle(.white)
            .frame(width: 40, height: 40)
            .background(Circle().fill(Palette.error))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text("call.end", tableName: "DougTalk"))
      }
    }
  }
}
