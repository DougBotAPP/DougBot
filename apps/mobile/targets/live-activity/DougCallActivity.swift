import ActivityKit
import AppIntents
import SwiftUI
import WidgetKit

/// A voice call with an agent on the lock screen and in the Dynamic Island: who, whether it talks or listens, for how
/// long, the microphone and the end (docs/adr/doug-0126-talk-from-the-button.md).
struct DougCallActivity: Widget {
  var body: some WidgetConfiguration {
    ActivityConfiguration(for: DougCallAttributes.self) { context in
      HStack(spacing: 12) {
        CallMark(context: context, size: 40)
        CallWords(context: context)
        Spacer(minLength: 8)
        CallButtons(context: context)
      }
      .padding(16)
      .activityBackgroundTint(Palette.stage.opacity(0.92))
      .activitySystemActionForegroundColor(Palette.ink)
    } dynamicIsland: { context in
      DynamicIsland {
        DynamicIslandExpandedRegion(.leading) { CallMark(context: context, size: 40).padding(.leading, 4) }
        DynamicIslandExpandedRegion(.center) {
          CallWords(context: context).frame(maxWidth: .infinity, alignment: .leading)
        }
        DynamicIslandExpandedRegion(.trailing) { CallButtons(context: context) }
      } compactLeading: {
        CallMark(context: context, size: 22)
      } compactTrailing: {
        Image(systemName: context.state.muted ? "mic.slash.fill" : "waveform").foregroundStyle(Palette.green)
      } minimal: {
        CallMark(context: context, size: 22)
      }
      .keylineTint(Palette.green)
    }
  }
}

private struct CallMark: View {
  let context: ActivityViewContext<DougCallAttributes>
  let size: CGFloat

  var body: some View {
    RoundedRectangle(cornerRadius: size * 0.28, style: .continuous)
      .fill(Palette.color(hex: context.attributes.agentColor) ?? Palette.green)
      .frame(width: size, height: size)
      .overlay(
        Text(String(context.attributes.agentName.prefix(1)).uppercased())
          .font(.system(size: size * 0.46, weight: .bold))
          .foregroundStyle(Palette.stage)
      )
  }
}

private struct CallWords: View {
  let context: ActivityViewContext<DougCallAttributes>

  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(context.attributes.agentName).font(.system(size: 16, weight: .semibold)).foregroundStyle(Palette.ink)
        .lineLimit(1)
      HStack(spacing: 4) {
        Text(context.state.line)
        Text(context.attributes.startedAt, style: .timer).monospacedDigit()
      }
      .font(.system(size: 13)).foregroundStyle(Palette.ink2).lineLimit(1)
    }
  }
}

private struct CallButtons: View {
  let context: ActivityViewContext<DougCallAttributes>

  var body: some View {
    if #available(iOS 17.0, *) {
      HStack(spacing: 8) {
        Button(intent: DougCallMuteIntent()) {
          Image(systemName: context.state.muted ? "mic.slash.fill" : "mic.fill").frame(width: 28, height: 28)
        }
        .tint(Palette.ink)
        .accessibilityLabel(Text("call.mute", tableName: "DougTalk"))
        Button(intent: DougCallEndIntent()) {
          Image(systemName: "xmark").frame(width: 28, height: 28)
        }
        .tint(Palette.error)
        .accessibilityLabel(Text("call.end", tableName: "DougTalk"))
      }
      .buttonBorderShape(.circle)
    }
  }
}
