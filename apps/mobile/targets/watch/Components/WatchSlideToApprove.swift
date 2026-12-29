import SwiftUI

/// Slide to approve (docs/adr/doug-0170-apple-watch.md §4): a recessed glass track with the identity's 12 pt corner, a
/// green thumb lit from above that is dragged to the right end. Its drag is a high-priority gesture, so the Operations
/// tab's horizontal paging never takes it; VoiceOver gets a named action instead of the drag.
struct WatchSlideToApprove: View {
  let title: String
  let approveLabel: String
  var accessibilityId: String = "slide-to-approve"
  let onApprove: @MainActor () -> Void

  @State private var progress: CGFloat = 0
  @State private var clicked = false
  @State private var done = false

  private let trackHeight: CGFloat = 36
  private let thumbSize: CGFloat = 32
  private let inset: CGFloat = 2

  private static let fillTint = WatchTheme.lime.opacity(0.22)
  private static let trackBevel = WatchTheme.bevel

  init(
    title: String, approveLabel: String, accessibilityId: String = "slide-to-approve",
    onApprove: @escaping @MainActor () -> Void
  ) {
    self.title = title
    self.approveLabel = approveLabel
    self.accessibilityId = accessibilityId
    self.onApprove = onApprove
  }

  var body: some View {
    GeometryReader { geo in
      let travel = max(0, geo.size.width - thumbSize - inset * 2)
      let offset = travel * progress
      ZStack(alignment: .leading) {
        RoundedRectangle(cornerRadius: 12, style: .continuous)
          .fill(WatchTheme.well)
        RoundedRectangle(cornerRadius: 12, style: .continuous)
          .fill(Self.fillTint)
          .frame(width: max(0, min(geo.size.width, offset + thumbSize + inset * 2)))
        RoundedRectangle(cornerRadius: 12, style: .continuous)
          .strokeBorder(Self.trackBevel, lineWidth: WatchTheme.bevelWidth)
        Text(title)
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(WatchTheme.ink2)
          .lineLimit(1)
          .minimumScaleFactor(0.7)
          .padding(.leading, thumbSize + inset * 2)
          .padding(.trailing, 6)
          .frame(maxWidth: .infinity)
          .opacity(Double(max(0, 1 - progress / 0.35)))
          .allowsHitTesting(false)
        SlideThumb(done: done, size: thumbSize)
          .equatable()
          .offset(x: inset + offset)
      }
      .contentShape(Rectangle())
      .highPriorityGesture(
        DragGesture(minimumDistance: 2, coordinateSpace: .local)
          .onChanged { value in
            guard !done, travel > 0 else { return }
            let next = min(1, max(0, value.translation.width / travel))
            if next != progress { progress = next }
            if next >= 0.45, !clicked {
              clicked = true
              WatchHaptics.click()
            }
          }
          .onEnded { _ in
            guard !done else { return }
            if progress >= 0.68 {
              triggerApprove()
            } else {
              clicked = false
              withAnimation(.spring(response: 0.35, dampingFraction: 0.8)) { progress = 0 }
            }
          }
      )
    }
    .frame(height: trackHeight)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(title)
    .accessibilityHint(approveLabel)
    .accessibilityAddTraits(.isButton)
    .accessibilityAction(named: approveLabel) { triggerApprove() }
    .accessibilityIdentifier(accessibilityId)
  }

  private func triggerApprove() {
    guard !done else { return }
    done = true
    withAnimation(.spring(response: 0.3, dampingFraction: 0.85)) { progress = 1 }
    WatchHaptics.success()
    onApprove()
  }
}

private struct SlideThumb: View, Equatable {
  let done: Bool
  let size: CGFloat

  private static let thumbFill = WatchTheme.limeButton
  private static let thumbStroke = LinearGradient(
    colors: [Color.white.opacity(0.72), Color.white.opacity(0.12), Color.black.opacity(0.12)],
    startPoint: .top, endPoint: .bottom)
  private static let thumbShadow = WatchTheme.lime.opacity(0.35)

  var body: some View {
    RoundedRectangle(cornerRadius: 10, style: .continuous)
      .fill(Self.thumbFill)
      .overlay(
        RoundedRectangle(cornerRadius: 10, style: .continuous)
          .strokeBorder(Self.thumbStroke, lineWidth: 0.9)
      )
      .overlay {
        Image(systemName: done ? "checkmark" : "chevron.right.2")
          .font(.system(size: 13, weight: .bold))
          .foregroundStyle(WatchTheme.limeInk)
          .contentTransition(.symbolEffect(.replace))
      }
      .frame(width: size, height: size)
      .shadow(color: Self.thumbShadow, radius: 4)
  }
}
