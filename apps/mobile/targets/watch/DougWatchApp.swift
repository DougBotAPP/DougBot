import SwiftUI
import WatchKit

/// The watch app (docs/adr/doug-0170-apple-watch.md): it starts the store at once (the session the phone handed over,
/// the cached workspace, the socket), follows the links of its complications, Siri and the Action Button, and reads
/// the server again whenever it comes to the front.
@main
@MainActor
struct DougWatchApp: App {
  @StateObject private var store: WatchStore
  @Environment(\.scenePhase) private var scenePhase

  init() {
    let store = WatchStore.shared
    store.start()
    _store = StateObject(wrappedValue: store)
  }

  var body: some Scene {
    WindowGroup {
      WatchRootView()
        .environmentObject(store)
        .environmentObject(store.audioMeter)
        // Dark charcoal glass, not ink or green: the system's close and back buttons keep dark glass discs with
        // white marks, while explicit ink labels inside rows stay readable.
        .tint(WatchTheme.clear)
        .preferredColorScheme(.dark)
        .onOpenURL { url in
          store.handleDeepLink(url)
        }
        .onChange(of: scenePhase) { _, phase in
          switch phase {
          case .active:
            store.handleForeground()
          case .background:
            store.enterBackground()
          case .inactive:
            break
          @unknown default:
            break
          }
        }
    }
  }
}
