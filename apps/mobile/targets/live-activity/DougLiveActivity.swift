import ActivityKit
import AppIntents
import SwiftUI
import UIKit
import WidgetKit

/// A person's work in a workspace on the lock screen and in the Dynamic Island (docs/adr/doug-0021-lock-screen.md,
/// addendum 2026-12-04): a dark glass card with the green glow under it, the agent's face as the app draws it, the
/// product and workspace in small mono capitals, the agent's name and role, the line in the color of where the work
/// is (green at work, amber waiting on the person, ✓ done), the plan's steps as segments and the time in mono. Waiting
/// on the person, the agent's question and its answers as buttons (the main one green); done, what was delivered.
/// Everything it says comes from the server, in the phone's language.
struct DougLiveActivity: Widget {
  var body: some WidgetConfiguration {
    ActivityConfiguration(for: DougActivityAttributes.self) { context in
      ActivityCardRouter(context: context)
    } dynamicIsland: { context in
      let s = context.state
      let ink = Ink(dark: true)
      let stale = context.isStale
      let look = FaceLook.of(s.phase)
      // Decode the primary agent's PNG once per snapshot and reuse across expanded, compact, and minimal regions.
      let primaryFace = FaceStore.image(agentId: s.agentId, look: look, dark: true)
      return DynamicIsland {
        DynamicIslandExpandedRegion(.leading) {
          PreloadedFace(image: primaryFace, name: s.agentName, color: s.color, dark: true, size: 46)
            .equatable()
            .padding(.leading, 4)
            .padding(.top, 2)
        }
        DynamicIslandExpandedRegion(.trailing) {
          WhereMark(phase: s.phase, since: s.since, dark: true, size: 20, stale: stale)
            .equatable()
            .padding(.trailing, 6)
            .padding(.top, 4)
        }
        DynamicIslandExpandedRegion(.center) {
          VStack(alignment: .leading, spacing: 2) {
            NameLine(agentName: s.agentName, role: s.role, dark: true, size: 15).equatable()
            Text(stale ? s.stale : s.line)
              .font(.system(size: 13, weight: .medium))
              .foregroundStyle(stale ? ink.text2 : ink.tone(s.phase))
              .lineLimit(1)
          }
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(.top, 2)
        }
        DynamicIslandExpandedRegion(.bottom) {
          VStack(alignment: .leading, spacing: 8) {
            if !stale && s.steps > 0 && isOpen(s.phase) {
              StepSegments(done: s.stepsDone, total: s.steps, now: s.stepLine.contains("·"), ink: ink)
              HStack {
                Text(s.stepLine).font(.system(size: 11, weight: .medium, design: .monospaced)).foregroundStyle(ink.text3)
                  .lineLimit(1)
                Spacer(minLength: 8)
                if s.open > 1 { OthersCount(faces: Array(s.faces.dropFirst()), open: s.open, dark: true).equatable() }
              }
            } else if !stale && s.open > 1 {
              HStack {
                Spacer(minLength: 0)
                OthersCount(faces: Array(s.faces.dropFirst()), open: s.open, dark: true).equatable()
              }
            }
            if !stale && !s.detail.isEmpty {
              Detail(phase: s.phase, detail: s.detail, dark: true, lines: 2).equatable()
            }
            if !stale && s.phase == "wait" && !s.answers.isEmpty {
              AnswerButtons(orgId: context.attributes.orgId, questionId: s.questionId, answers: s.answers, dark: true)
                .equatable()
            }
          }
          .padding(.horizontal, 6)
          .padding(.top, 4)
        }
      } compactLeading: {
        Group {
          if s.open > 1 && !stale {
            // Two faces fit beside the camera; the count on the right says how many.
            PreloadedStackedFaces(
              ids: Array(s.faces.prefix(2)), primaryId: s.agentId, primaryImage: primaryFace, look: look, dark: true,
              size: 22)
          } else {
            PreloadedFace(image: primaryFace, name: s.agentName, color: s.color, dark: true, size: 24).equatable()
          }
        }
        .padding(.leading, 2)
      } compactTrailing: {
        CompactMark(
          phase: s.phase, open: s.open, stepsDone: s.stepsDone, steps: s.steps, since: s.since, dark: true, stale: stale
        )
        .equatable()
      } minimal: {
        PreloadedFace(image: primaryFace, name: s.agentName, color: s.color, dark: true, size: 22).equatable()
      }
      .widgetURL(link(context))
      .keylineTint(stale ? ink.text3 : ink.glow(s.phase))
    }
    .watchSmartStack()
  }
}

private struct PreloadedFace: View, Equatable {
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

private struct PreloadedStackedFaces: View {
  let ids: [String]
  let primaryId: String
  let primaryImage: UIImage?
  let look: String
  let dark: Bool
  let size: CGFloat

  var body: some View {
    HStack(spacing: -size * 0.32) {
      ForEach(Array(ids.prefix(3).enumerated()), id: \.offset) { index, id in
        Group {
          if id == primaryId {
            PreloadedFace(image: primaryImage, name: "", color: "", dark: dark, size: size)
          } else {
            AgentFace(agentId: id, name: "", color: "", look: look, dark: dark, size: size)
          }
        }
        .zIndex(Double(3 - index))
      }
    }
  }
}

private struct ActivityCardRouter: View {
  let context: ActivityViewContext<DougActivityAttributes>

  var body: some View {
    if #available(iOS 18.0, *) {
      WatchAwareLockCard(context: context)
    } else {
      LockCard(context: context)
    }
  }
}

@available(iOS 18.0, *)
private struct WatchAwareLockCard: View {
  let context: ActivityViewContext<DougActivityAttributes>
  @Environment(\.activityFamily) private var activityFamily

  var body: some View {
    switch activityFamily {
    case .small:
      WatchLiveCard(context: context)
    default:
      LockCard(context: context)
    }
  }
}

/// Tailored Vidro Lima OLED card mirrored onto the Apple Watch Smart Stack (watchOS 11+).
@available(iOS 18.0, *)
private struct WatchLiveCard: View {
  let context: ActivityViewContext<DougActivityAttributes>
  @Environment(\.isLuminanceReduced) private var dimmed

  private static let waitingTint = Color(red: 0x1D / 255, green: 0x1A / 255, blue: 0x14 / 255)
  private static let idleTint = Color(red: 0x14 / 255, green: 0x16 / 255, blue: 0x15 / 255)
  private static let primaryAnswerInk = Color(red: 0.05, green: 0.08, blue: 0)

  var body: some View {
    let ink = Ink(dark: true)
    let s = context.state
    let stale = context.isStale
    let accent = stale ? ink.text3 : ink.glow(s.phase)
    let waiting = !stale && s.phase == "wait"
    let answering = waiting && !s.answers.isEmpty
    let tint = waiting ? Self.waitingTint : Self.idleTint

    VStack(alignment: .leading, spacing: 5) {
      HStack(spacing: 6) {
        AgentFace(
          agentId: s.agentId, name: s.agentName, color: s.color, look: FaceLook.of(s.phase), dark: true, size: 22
        )
        Text(s.agentName)
          .textCase(.uppercase)
          .font(.system(size: 10, weight: .bold, design: .monospaced))
          .tracking(0.6)
          .foregroundStyle(ink.text2)
          .lineLimit(1)
        Spacer(minLength: 4)
        statusBadge(state: s, accent: accent, stale: stale, waiting: waiting)
      }

      if dimmed {
        Text(stale ? s.stale : s.line)
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(stale ? ink.text3 : ink.tone(s.phase))
          .lineLimit(1)
          .opacity(0.8)
        if !stale && s.steps > 0 && isOpen(s.phase) {
          StepSegments(done: s.stepsDone, total: s.steps, now: s.stepLine.contains("·"), ink: ink)
            .opacity(0.75)
        }
      } else {
        if waiting && !s.detail.isEmpty {
          Text(s.detail)
            .font(.system(size: 13, weight: .bold))
            .foregroundStyle(ink.text)
            .lineLimit(2)
            .fixedSize(horizontal: false, vertical: true)
          Text(s.line)
            .font(.system(size: 10.5, weight: .semibold))
            .foregroundStyle(Palette.attention)
            .lineLimit(1)
        } else {
          Text(stale ? s.stale : s.line)
            .font(.system(size: 12.5, weight: .semibold))
            .foregroundStyle(stale ? ink.text3 : ink.text)
            .lineLimit(2)
            .fixedSize(horizontal: false, vertical: true)
          if !stale && s.steps > 0 && isOpen(s.phase) {
            StepSegments(done: s.stepsDone, total: s.steps, now: s.stepLine.contains("·"), ink: ink)
            if !s.stepLine.isEmpty {
              Text(s.stepLine)
                .font(.system(size: 10, weight: .medium, design: .monospaced))
                .foregroundStyle(ink.text3)
                .lineLimit(1)
            }
          } else if !stale && !s.detail.isEmpty {
            Detail(phase: s.phase, detail: s.detail, dark: true, lines: 1).equatable()
          }
        }

        if answering {
          HStack(spacing: 6) {
            ForEach(Array(s.answers.prefix(2).enumerated().reversed()), id: \.offset) { index, answer in
              Button(
                intent: DougAnswerIntent(orgId: context.attributes.orgId, questionId: s.questionId, answer: answer)
              ) {
                Text(answer)
                  .font(.system(size: 11.5, weight: .semibold))
                  .lineLimit(1)
                  .minimumScaleFactor(0.8)
                  .frame(maxWidth: .infinity)
                  .frame(height: 26)
                  .foregroundStyle(index == 0 ? Self.primaryAnswerInk : ink.text)
                  .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                      .fill(index == 0 ? Palette.green : ink.plate)
                  )
                  .overlay {
                    if index != 0 {
                      RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .stroke(ink.plateLine, lineWidth: 1)
                    }
                  }
              }
              .buttonStyle(.plain)
            }
          }
          .padding(.top, 2)
        }
      }
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 8)
    .overlay(alignment: .bottom) {
      if !stale && !dimmed { Glow(color: accent, inset: 18) }
    }
    .activityBackgroundTint(tint)
    .activitySystemActionForegroundColor(ink.text)
    .widgetURL(link(context))
  }

  @ViewBuilder
  private func statusBadge(
    state: DougActivityAttributes.ContentState, accent: Color, stale: Bool, waiting: Bool
  ) -> some View {
    if stale {
      EmptyView()
    } else if state.phase == "done" {
      RoundMark(symbol: "checkmark", fill: Palette.green, size: 16)
    } else if state.phase == "failed" {
      RoundMark(symbol: "xmark", fill: Palette.error, size: 16)
    } else if waiting {
      RoundMark(symbol: "hand.raised.fill", fill: Palette.attention, size: 16)
    } else if state.open > 1 {
      Text("+\(state.open - 1)")
        .font(.system(size: 10, weight: .bold, design: .monospaced))
        .foregroundStyle(Palette.green)
    } else {
      Circle()
        .fill(accent)
        .frame(width: 6, height: 6)
        .shadow(color: accent.opacity(dimmed ? 0 : 0.85), radius: dimmed ? 0 : 3)
    }
  }
}

private func isOpen(_ phase: String) -> Bool { phase == "work" || phase == "wait" || phase == "queued" }

/// The conversation of the work in front, through the app's own `/link` (it switches to the workspace first).
private func link(_ context: ActivityViewContext<DougActivityAttributes>) -> URL? {
  let s = context.state
  guard !s.channelId.isEmpty else { return URL(string: "dougbot://link?org=\(context.attributes.orgId)") }
  var url = "dougbot://link?org=\(context.attributes.orgId)&to=%2Fchat%2F\(s.channelId)"
  if !s.threadId.isEmpty { url += "&thread=\(s.threadId)" }
  return URL(string: url)
}

private struct LockCard: View {
  let context: ActivityViewContext<DougActivityAttributes>
  @Environment(\.colorScheme) private var scheme
  @Environment(\.isLuminanceReduced) private var dimmed

  var body: some View {
    let s = context.state
    let ink = Ink(scheme)
    let stale = context.isStale
    let tone = stale ? ink.text3 : ink.tone(s.phase)
    // Waiting on an answer the lock screen can give, the question and its buttons take the brand's line: the card
    // stays within the 160 points iOS gives it.
    let answering = !stale && s.phase == "wait" && !s.answers.isEmpty
    VStack(alignment: .leading, spacing: 0) {
      if !answering {
        HStack(spacing: 6) {
          Circle().fill(stale ? ink.text3 : ink.glow(s.phase)).frame(width: 6, height: 6)
            .shadow(color: ink.glow(s.phase).opacity(stale || dimmed ? 0 : 0.9), radius: (stale || dimmed) ? 0 : 3)
          Text("\(context.attributes.brand) · \(context.attributes.orgName)")
            .textCase(.uppercase)
            .font(.system(size: 10, weight: .semibold, design: .monospaced))
            .tracking(1.2)
            .foregroundStyle(ink.text3)
            .lineLimit(1)
          Spacer(minLength: 8)
          if s.open > 1 && !stale {
            OthersCount(faces: Array(s.faces.dropFirst()), open: s.open, dark: ink.dark).equatable()
          }
        }
        .padding(.bottom, 9)
      }
      HStack(alignment: .center, spacing: 10) {
        AgentFace(
          agentId: s.agentId, name: s.agentName, color: s.color, look: FaceLook.of(s.phase), dark: ink.dark, size: 42
        )
        VStack(alignment: .leading, spacing: 2) {
          NameLine(agentName: s.agentName, role: s.role, dark: ink.dark, size: 15).equatable()
          Text(stale ? s.stale : s.line)
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(tone)
            .lineLimit(1)
        }
        Spacer(minLength: 6)
        WhereMark(phase: s.phase, since: s.since, dark: ink.dark, size: 20, stale: stale).equatable()
      }
      if !stale && s.steps > 0 && isOpen(s.phase) {
        StepSegments(done: s.stepsDone, total: s.steps, now: s.stepLine.contains("·"), ink: ink)
          .padding(.top, 11)
        Text(s.stepLine)
          .font(.system(size: 11, weight: .medium, design: .monospaced))
          .foregroundStyle(ink.text3)
          .lineLimit(1)
          .padding(.top, 6)
      }
      if !stale && !s.detail.isEmpty {
        Detail(phase: s.phase, detail: s.detail, dark: ink.dark, lines: 2)
          .equatable()
          .padding(.top, 9)
      }
      if answering {
        AnswerButtons(orgId: context.attributes.orgId, questionId: s.questionId, answers: s.answers, dark: ink.dark)
          .equatable()
          .padding(.top, 10)
      }
    }
    .padding(.horizontal, 16)
    .padding(.top, 13)
    .padding(.bottom, 14)
    .overlay(alignment: .bottom) {
      if !stale && !dimmed { Glow(color: ink.glow(s.phase)) }
    }
    .activityBackgroundTint(ink.glass)
    .activitySystemActionForegroundColor(ink.text)
    .widgetURL(link(context))
  }
}

/// "Sony  Vídeo": the name, then the role quieter.
private struct NameLine: View, Equatable {
  let agentName: String
  let role: String
  let dark: Bool
  let size: CGFloat

  var body: some View {
    let ink = Ink(dark: dark)
    HStack(alignment: .firstTextBaseline, spacing: 5) {
      Text(agentName).font(.system(size: size, weight: .bold)).foregroundStyle(ink.text)
      if !role.isEmpty {
        Text(role).font(.system(size: size - 3.5, weight: .medium)).foregroundStyle(ink.text3)
      }
    }
    .lineLimit(1)
  }
}

/// The card's right side: the time it has been at it (mono, counting by itself), ✓ done, ✕ didn't finish.
private struct WhereMark: View, Equatable {
  let phase: String
  let since: Double
  let dark: Bool
  let size: CGFloat
  let stale: Bool

  var body: some View {
    let ink = Ink(dark: dark)
    if stale {
      EmptyView()
    } else if phase == "done" {
      RoundMark(symbol: "checkmark", fill: Palette.green, size: size)
    } else if phase == "failed" {
      RoundMark(symbol: "xmark", fill: Palette.error, size: size)
    } else if phase == "stopped" {
      EmptyView()
    } else {
      Text(Date(timeIntervalSince1970: since), style: .timer)
        .font(.system(size: 12, weight: .medium, design: .monospaced))
        .monospacedDigit()
        .foregroundStyle(phase == "wait" ? ink.attention : ink.text3)
        .multilineTextAlignment(.trailing)
        .frame(width: 58, alignment: .trailing)
    }
  }
}

/// "+2" beside the faces of the others at work.
private struct OthersCount: View, Equatable {
  let faces: [String]
  let open: Int
  let dark: Bool

  var body: some View {
    let ink = Ink(dark: dark)
    HStack(spacing: 5) {
      StackedFaces(ids: faces, look: "trabalhando", dark: dark, size: 16)
      Text("+\(open - 1)")
        .font(.system(size: 11, weight: .bold, design: .monospaced))
        .foregroundStyle(ink.green)
    }
  }
}

/// The question in the agent's words, or what was delivered (its first item in green).
private struct Detail: View, Equatable {
  let phase: String
  let detail: String
  let dark: Bool
  let lines: Int

  var body: some View {
    let ink = Ink(dark: dark)
    if phase == "done" {
      if let split = detail.range(of: " · ") {
        (Text(detail[..<split.lowerBound]).foregroundColor(ink.green).fontWeight(.semibold)
          + Text(detail[split.lowerBound...]).foregroundColor(ink.text2))
          .font(.system(size: 13, weight: .medium))
          .lineLimit(1)
      } else {
        Text(detail)
          .foregroundColor(ink.green)
          .fontWeight(.semibold)
          .font(.system(size: 13, weight: .medium))
          .lineLimit(1)
      }
    } else {
      Text(detail)
        .font(.system(size: 14, weight: phase == "wait" ? .medium : .regular))
        .foregroundStyle(phase == "wait" ? ink.text : ink.text2)
        .lineLimit(lines)
        .fixedSize(horizontal: false, vertical: true)
    }
  }
}

/// The question's answers: each one answers it through the app (`DougAnswerIntent`), the phone's owner checked first;
/// the main one in green, on the right.
private struct AnswerButtons: View, Equatable {
  let orgId: String
  let questionId: String
  let answers: [String]
  let dark: Bool

  private static let primaryInk = Color(red: 0.05, green: 0.08, blue: 0)

  var body: some View {
    if #available(iOS 17.0, *) {
      let ink = Ink(dark: dark)
      HStack(spacing: 8) {
        ForEach(Array(answers.enumerated().reversed()), id: \.offset) { index, answer in
          Button(
            intent: DougAnswerIntent(orgId: orgId, questionId: questionId, answer: answer)
          ) {
            Text(answer)
              .font(.system(size: 14, weight: .semibold))
              .lineLimit(1)
              .minimumScaleFactor(0.85)
              .frame(maxWidth: .infinity)
              .frame(height: 34)
              .foregroundStyle(index == 0 ? Self.primaryInk : ink.text)
              .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                  .fill(index == 0 ? Palette.green : ink.plate)
              )
              .overlay {
                if index != 0 {
                  RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(ink.plateLine, lineWidth: 1)
                }
              }
          }
          .buttonStyle(.plain)
        }
      }
    }
  }
}

/// The compact island's right side: the others' count when several work, the plan's ring, the time, or how it ended.
private struct CompactMark: View, Equatable {
  let phase: String
  let open: Int
  let stepsDone: Int
  let steps: Int
  let since: Double
  let dark: Bool
  let stale: Bool

  var body: some View {
    let ink = Ink(dark: dark)
    Group {
      if stale {
        Image(systemName: "ellipsis").font(.system(size: 13, weight: .bold)).foregroundStyle(ink.text3)
      } else if phase == "wait" {
        RoundMark(symbol: "hand.raised.fill", fill: Palette.attention, size: 20)
      } else if phase == "done" {
        RoundMark(symbol: "checkmark", fill: Palette.green, size: 20)
      } else if phase == "failed" {
        RoundMark(symbol: "xmark", fill: Palette.error, size: 20)
      } else if open > 1 {
        HStack(spacing: 4) {
          Text("\(open)").font(.system(size: 13, weight: .bold, design: .monospaced))
          Circle().frame(width: 6, height: 6)
        }
        .foregroundStyle(Palette.green)
      } else if steps > 0 && isOpen(phase) {
        StepRing(fraction: Double(stepsDone) / Double(max(1, steps)), color: Palette.green)
      } else if isOpen(phase) {
        Text(Date(timeIntervalSince1970: since), style: .timer)
          .font(.system(size: 12, weight: .semibold, design: .monospaced))
          .monospacedDigit()
          .foregroundStyle(Palette.green)
          .multilineTextAlignment(.trailing)
          .frame(width: 42, alignment: .trailing)
      } else {
        EmptyView()
      }
    }
    .padding(.trailing, 2)
  }
}
