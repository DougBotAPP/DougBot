import ActivityKit
import AppIntents
import SwiftUI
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
      let ink = Ink(dark: true)
      return DynamicIsland {
        DynamicIslandExpandedRegion(.leading) {
          CallFace(context: context, dark: true, size: 44).padding(.leading, 4).padding(.top, 2)
        }
        DynamicIslandExpandedRegion(.trailing) {
          CallTime(context: context, ink: ink, size: 14).padding(.trailing, 6).padding(.top, 4)
        }
        DynamicIslandExpandedRegion(.center) {
          CallWords(context: context, ink: ink).frame(maxWidth: .infinity, alignment: .leading).padding(.top, 2)
        }
        DynamicIslandExpandedRegion(.bottom) {
          HStack(spacing: 12) {
            CallWave(phase: context.state.phase, muted: context.state.muted, height: 26)
            Spacer(minLength: 8)
            CallButtons(context: context, ink: ink)
          }
          .padding(.horizontal, 6)
          .padding(.top, 4)
        }
      } compactLeading: {
        CallFace(context: context, dark: true, size: 24).padding(.leading, 2)
      } compactTrailing: {
        CallWave(phase: context.state.phase, muted: context.state.muted, height: 14).frame(width: 30)
      } minimal: {
        CallFace(context: context, dark: true, size: 22)
      }
      .keylineTint(Palette.green)
    }
    .watchSmartStack()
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

  var body: some View {
    let ink = Ink(dark: true)
    let tone = context.state.phase == "failed" ? ink.error : Palette.green
    let tint = Color(red: 0x14 / 255, green: 0x16 / 255, blue: 0x15 / 255)

    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        CallFace(context: context, dark: true, size: 24)
        Text(context.attributes.agentName)
          .font(.system(size: 12, weight: .bold))
          .foregroundStyle(ink.text)
          .lineLimit(1)
        Spacer(minLength: 4)
        CallTime(context: context, ink: ink, size: 11)
      }
      HStack(spacing: 6) {
        Text(context.state.line)
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(tone)
          .lineLimit(1)
        Spacer(minLength: 6)
        CallWave(phase: context.state.phase, muted: context.state.muted, height: 15)
          .opacity(dimmed ? 0.5 : 1)
      }
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 9)
    .overlay(alignment: .bottom) {
      if !dimmed { Glow(color: Palette.green, inset: 18) }
    }
    .activityBackgroundTint(tint)
    .activitySystemActionForegroundColor(ink.text)
  }
}

private struct CallCard: View {
  let context: ActivityViewContext<DougCallAttributes>
  @Environment(\.colorScheme) private var scheme
  @Environment(\.isLuminanceReduced) private var dimmed

  var body: some View {
    let ink = Ink(scheme)
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 6) {
        Circle().fill(Palette.green).frame(width: 6, height: 6).shadow(color: Palette.green.opacity(dimmed ? 0 : 0.9), radius: 3)
        (Text("call.label", tableName: "DougTalk") + Text(" · \(context.attributes.brand)"))
          .textCase(.uppercase)
          .font(.system(size: 10, weight: .semibold, design: .monospaced))
          .tracking(1.2)
          .foregroundStyle(ink.text3)
          .lineLimit(1)
      }
      .padding(.bottom, 9)
      HStack(alignment: .center, spacing: 10) {
        CallFace(context: context, dark: ink.dark, size: 42)
        CallWords(context: context, ink: ink)
        Spacer(minLength: 8)
        CallTime(context: context, ink: ink, size: 14)
      }
      HStack(spacing: 12) {
        CallWave(phase: context.state.phase, muted: context.state.muted, height: 28)
        Spacer(minLength: 8)
        CallButtons(context: context, ink: ink)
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

private struct CallFace: View {
  let context: ActivityViewContext<DougCallAttributes>
  let dark: Bool
  let size: CGFloat

  var body: some View {
    AgentFace(
      agentId: context.attributes.agentId, name: context.attributes.agentName, color: context.attributes.agentColor,
      look: context.state.phase == "speaking" ? "trabalhando" : "ok", dark: dark, size: size)
  }
}

private struct CallWords: View {
  let context: ActivityViewContext<DougCallAttributes>
  let ink: Ink

  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(context.attributes.agentName).font(.system(size: 15, weight: .bold)).foregroundStyle(ink.text)
        .lineLimit(1)
      Text(context.state.line)
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(context.state.phase == "failed" ? ink.error : ink.green)
        .lineLimit(1)
    }
  }
}

private struct CallTime: View {
  let context: ActivityViewContext<DougCallAttributes>
  let ink: Ink
  let size: CGFloat

  var body: some View {
    Text(context.attributes.startedAt, style: .timer)
      .font(.system(size: size, weight: .semibold, design: .monospaced))
      .monospacedDigit()
      .foregroundStyle(ink.text)
      .multilineTextAlignment(.trailing)
      .frame(width: 62, alignment: .trailing)
  }
}

/// The call's wave in green: tall while the agent talks, low while it listens, flat with the microphone off. A
/// drawing of the state, never the sound itself (the card can't move with it).
private struct CallWave: View {
  let phase: String
  let muted: Bool
  let height: CGFloat

  private static let speaking: [CGFloat] = [0.3, 0.6, 0.9, 0.45, 0.75, 1, 0.5, 0.8, 0.35, 0.65, 0.95, 0.45, 0.25, 0.6]
  private static let listening: [CGFloat] = [0.2, 0.3, 0.4, 0.25, 0.35, 0.45, 0.3, 0.4, 0.2, 0.3, 0.4, 0.25, 0.2, 0.3]

  var body: some View {
    let bars = muted || phase == "connecting" || phase == "failed"
      ? Array(repeating: CGFloat(0.12), count: 14)
      : phase == "speaking" ? Self.speaking : Self.listening
    HStack(alignment: .center, spacing: 3) {
      ForEach(Array(bars.enumerated()), id: \.offset) { _, level in
        Capsule()
          .fill(Palette.green.opacity(muted ? 0.45 : 1))
          .frame(width: 3, height: max(3, height * level))
      }
    }
    .frame(height: height)
    .shadow(color: Palette.green.opacity(0.5), radius: 4)
  }
}

private struct CallButtons: View {
  let context: ActivityViewContext<DougCallAttributes>
  let ink: Ink

  var body: some View {
    if #available(iOS 17.0, *) {
      HStack(spacing: 8) {
        Button(intent: DougCallMuteIntent()) {
          Image(systemName: context.state.muted ? "mic.slash.fill" : "mic.fill")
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
