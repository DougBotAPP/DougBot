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
  // `store.start()` already synced and refreshed on launch; seed timestamps so initial `.active` does not
  // duplicate the cold-launch burst and rapid wrist raises (`.inactive` -> `.active`) obey cooldowns.
  @State private var lastRefreshAt = Date()
  @State private var lastSyncAt = Date()

  private static let refreshCooldown: TimeInterval = 15
  private static let syncCooldown: TimeInterval = 60

  init() {
    let store = WatchStore.shared
    store.start()
    _store = StateObject(wrappedValue: store)
  }

  var body: some Scene {
    WindowGroup {
      WatchRootView()
        .environmentObject(store)
        // Dark charcoal glass, not ink or green: the system's close and back buttons keep dark glass discs with
        // white marks, while explicit ink labels inside rows stay readable.
        .tint(WatchTheme.clear)
        .preferredColorScheme(.dark)
        .onOpenURL { url in
          store.handleDeepLink(url)
        }
        .onChange(of: scenePhase) { oldPhase, phase in
          guard phase == .active, store.signedIn else { return }
          let now = Date()
          let fromBackground = oldPhase == .background
          if fromBackground || now.timeIntervalSince(lastSyncAt) >= Self.syncCooldown {
            lastSyncAt = now
            store.requestSync()
          }
          if fromBackground || now.timeIntervalSince(lastRefreshAt) >= Self.refreshCooldown {
            lastRefreshAt = now
            Task { await store.refresh() }
          }
        }
    }
  }
}
