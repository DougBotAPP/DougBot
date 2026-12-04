import AppIntents
import Foundation

/// The call's buttons on the lock screen and in the Dynamic Island (docs/adr/doug-0126-talk-from-the-button.md). The
/// system runs a Live Activity's intent inside the app, so it is compiled there too (plugins/with-talk-shortcuts.js).
@available(iOS 17.0, *)
struct DougCallMuteIntent: LiveActivityIntent {
  static let title = LocalizedStringResource("call.mute", defaultValue: "Microphone", table: "DougTalk")
  static let isDiscoverable = false

  init() {}

  @MainActor
  func perform() async throws -> some IntentResult {
    NotificationCenter.default.post(name: Notification.Name("doug.call.action"), object: "mute")
    return .result()
  }
}

@available(iOS 17.0, *)
struct DougCallEndIntent: LiveActivityIntent {
  static let title = LocalizedStringResource("call.end", defaultValue: "End", table: "DougTalk")
  static let isDiscoverable = false

  init() {}

  @MainActor
  func perform() async throws -> some IntentResult {
    NotificationCenter.default.post(name: Notification.Name("doug.call.action"), object: "end")
    return .result()
  }
}
