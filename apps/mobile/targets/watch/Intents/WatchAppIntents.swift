import AppIntents
import Foundation

// "Falar com o agente" from the Ultra's Action Button, Siri and Shortcuts (docs/adr/doug-0170-apple-watch.md §4): the
// app opens already talking. The intents run in the app (`openAppWhenRun`) and hand the store the same link a
// complication opens, so every way in goes through one place (`WatchStore.handleDeepLink`).

/// Talk live with the agent chosen on the watch (else the phone's Atalhos choice, else the workspace's right hand).
struct DougWatchTalkIntent: AppIntent {
  static let title: LocalizedStringResource = "Falar com o agente"
  static let description = IntentDescription("Abre o DougBot no relógio já em ligação com o seu agente.")
  /// The microphone is the app's: it starts in front.
  static let openAppWhenRun = true

  init() {}

  @MainActor
  func perform() async throws -> some IntentResult {
    DougWatchIntentLink.open("talk")
    return .result()
  }
}

/// Record a voice message for the agent (the walkie-talkie), for when a live call isn't the moment.
struct DougWatchVoiceNoteIntent: AppIntent {
  static let title: LocalizedStringResource = "Gravar recado para o agente"
  static let description = IntentDescription("Abre o DougBot no relógio já gravando uma mensagem de voz.")
  static let openAppWhenRun = true

  init() {}

  @MainActor
  func perform() async throws -> some IntentResult {
    DougWatchIntentLink.open("walkie")
    return .result()
  }
}

/// The two offered to Siri, Shortcuts and the Action Button with no setup.
struct DougWatchShortcuts: AppShortcutsProvider {
  static var appShortcuts: [AppShortcut] {
    AppShortcut(
      intent: DougWatchTalkIntent(),
      phrases: [
        "Falar com o agente no \(.applicationName)",
        "Ligar para o agente no \(.applicationName)",
        "Talk to my agent in \(.applicationName)",
      ],
      shortTitle: "Falar com o agente",
      systemImageName: "waveform"
    )
    AppShortcut(
      intent: DougWatchVoiceNoteIntent(),
      phrases: [
        "Gravar recado no \(.applicationName)",
        "Record a voice message in \(.applicationName)",
      ],
      shortTitle: "Gravar recado",
      systemImageName: "mic.fill"
    )
  }
}

/// The link an intent hands the store, started first in case the intent woke the app.
enum DougWatchIntentLink {
  @MainActor
  static func open(_ host: String) {
    let store = WatchStore.shared
    store.start()
    guard let url = URL(string: "\(WatchDeepLink.scheme)://\(host)") else { return }
    store.handleDeepLink(url)
  }
}

#if compiler(>=6.2)
  @available(watchOS 26.0, *)
  extension DougWatchTalkIntent {
    static var supportedModes: IntentModes { .foreground(.immediate) }
  }

  @available(watchOS 26.0, *)
  extension DougWatchVoiceNoteIntent {
    static var supportedModes: IntentModes { .foreground(.immediate) }
  }
#endif
