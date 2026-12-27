import AppIntents
import Foundation

/// The app's shortcuts, ready with nothing to set up: Siri, Spotlight, the Shortcuts app and the Action Button list them
/// (docs/adr/doug-0126-talk-from-the-button.md). Only in the app's own target: the system reads them from there.
struct DougTalkShortcuts: AppShortcutsProvider {
  static var appShortcuts: [AppShortcut] {
    AppShortcut(
      intent: DougTalkIntent(),
      phrases: [
        "Talk to my agent in \(.applicationName)",
        "Talk to \(\.$agent) in \(.applicationName)",
      ],
      // Listed by the Action Button's Shortcut picker under this name, as the control is (doug-0155).
      shortTitle: LocalizedStringResource("control.talk", defaultValue: "Talk to DougBot", table: "DougTalk"),
      systemImageName: "waveform"
    )
    AppShortcut(
      intent: DougDictateIntent(),
      phrases: [
        "Dictate to my agent in \(.applicationName)",
        "Dictate to \(\.$agent) in \(.applicationName)",
      ],
      shortTitle: LocalizedStringResource("control.dictate", defaultValue: "Dictate to DougBot", table: "DougTalk"),
      systemImageName: "mic"
    )
  }
}

/// Called by name from the app's module (modules/talk-entry), which can't import the app's target: the agents Siri
/// knows by name changed.
@objc(DougTalkBridge)
final class DougTalkBridge: NSObject {
  private static let queue = DispatchQueue(label: "app.dougbot.talk-shortcuts.refresh", qos: .utility)
  private static var pending: DispatchWorkItem?
  private static var generation: UInt64 = 0
  private static let coalesceDelay: TimeInterval = 0.15

  @objc static func refresh() {
    Self.queue.async {
      Self.pending?.cancel()
      Self.generation &+= 1
      let expected = Self.generation
      let work = DispatchWorkItem {
        guard expected == Self.generation else { return }
        Self.pending = nil
        DougTalkShortcuts.updateAppShortcutParameters()
      }
      Self.pending = work
      Self.queue.asyncAfter(deadline: .now() + Self.coalesceDelay, execute: work)
    }
  }
}
