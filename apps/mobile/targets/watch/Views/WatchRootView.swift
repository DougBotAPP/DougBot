import SwiftUI

/// The two horizontal pages of the signed-in watch: the voice stage and the Operations list.
enum WatchRootTab: Hashable {
  case voice, operations
}

/// What the home opens over itself: the agents, one agent's actions or its conversation. Operations is a page of its
/// own, never a sheet.
enum WatchHomeSheet: Identifiable, Hashable {
  case agents
  case actions(agentId: String)
  case agent(agentId: String)

  var id: String {
    switch self {
    case .agents: return "agents"
    case .actions(let agentId): return "actions:\(agentId)"
    case .agent(let agentId): return "agent:\(agentId)"
    }
  }
}

/// The watch app's root (docs/adr/doug-0170-apple-watch.md): the phone's session or the way to get it, the agents'
/// stage, the call over everything while one is open, and where a link from a complication, Siri or the Action Button
/// leads.
struct WatchRootView: View {
  @EnvironmentObject private var store: WatchStore
  @State private var sheet: WatchHomeSheet?
  @State private var tab: WatchRootTab = .voice
  @State private var showCall = false

  private var t: WatchStrings { WatchStrings(locale: store.locale) }

  var body: some View {
    Group {
      if store.signedIn {
        TabView(selection: $tab) {
          VoiceHomeView(tab: $tab, sheet: $sheet)
            .tag(WatchRootTab.voice)
          OperationsView(tab: $tab)
            .tag(WatchRootTab.operations)
        }
        .tabViewStyle(.page)
      } else {
        signedOut
      }
    }
    .overlay(alignment: .top) { WatchErrorPill() }
    .sheet(item: $sheet) { sheet in
      sheetContent(sheet)
        .overlay(alignment: .top) { WatchErrorPill() }
        .environmentObject(store)
        .environmentObject(store.audioMeter)
        .tint(WatchTheme.clear)
    }
    .fullScreenCover(isPresented: callCover) {
      LiveCallView()
        .overlay(alignment: .top) { WatchErrorPill() }
        .environmentObject(store)
        .environmentObject(store.audioMeter)
        .tint(WatchTheme.clear)
    }
    .onAppear {
      if store.callState != .idle { showCall = true }
      route(store.activeDeepLink)
    }
    .onChange(of: store.callState) { _, state in callChanged(state) }
    .onChange(of: store.activeDeepLink) { _, link in route(link) }
    .onChange(of: store.signedIn) { _, signedIn in
      if signedIn {
        route(store.activeDeepLink)
      } else {
        sheet = nil
        tab = .voice
      }
    }
  }

  /// The call's cover; closing it by hand ends what it shows.
  private var callCover: Binding<Bool> {
    Binding(
      get: { showCall },
      set: { shown in
        showCall = shown
        guard !shown else { return }
        switch store.callState {
        case .walkieRecording: store.cancelWalkie()
        case .idle, .walkieSending: break
        default: store.endCall()
        }
      })
  }

  /// A call opening dismisses whatever sheet is up first, then covers the screen.
  private func callChanged(_ state: WatchCallState) {
    if state == .idle {
      showCall = false
      return
    }
    guard !showCall else { return }
    if sheet != nil {
      sheet = nil
      Task { @MainActor in
        try? await Task.sleep(nanoseconds: 450_000_000)
        if store.callState != .idle { showCall = true }
      }
    } else {
      showCall = true
    }
  }

  /// Where a link leads; the store already chose the agent and opened a call or a recording when it asked for one.
  private func route(_ link: WatchDeepLink?) {
    guard let link, store.signedIn else { return }
    switch link {
    case .approvals, .operations:
      if store.callState == .idle {
        sheet = nil
        tab = .operations
      }
    case .agent(let id):
      if store.callState == .idle, store.agents.contains(where: { $0.id == id }) {
        tab = .voice
        sheet = .agent(agentId: id)
      }
    case .talk, .walkie:
      sheet = nil
      tab = .voice
    }
    store.activeDeepLink = nil
  }

  @ViewBuilder private func sheetContent(_ sheet: WatchHomeSheet) -> some View {
    switch sheet {
    case .agents:
      NavigationStack {
        AgentListView()
          .watchAgentDestinations()
      }
    case .actions(let agentId):
      AgentActionsSheet(agentId: agentId)
    case .agent(let agentId):
      NavigationStack {
        AgentDetailView(agentId: agentId)
          .watchAgentDestinations()
      }
    }
  }

  // MARK: Signed out

  /// The watch never signs in by itself: the phone hands its session over (doug-0170 §2).
  private var signedOut: some View {
    ScrollView {
      VStack(spacing: 10) {
        WatchVoiceOrb(orbSize: 86) {
          WatchDougFace(hex: "#9CFA05", size: 60, mood: store.isPhoneReachable ? .happy : .waiting)
        }
        .padding(.top, 4)
        Text("DOUGBOT · APPLE WATCH")
          .font(WatchTheme.eyebrow(9))
          .tracking(1.2)
          .foregroundStyle(WatchTheme.ink3)
        Text(t.signedOutTitle)
          .font(.system(size: 16, weight: .bold))
          .foregroundStyle(WatchTheme.ink)
          .multilineTextAlignment(.center)
          .fixedSize(horizontal: false, vertical: true)
        Text(t.signedOutBody)
          .font(.system(size: 13))
          .foregroundStyle(WatchTheme.ink2)
          .multilineTextAlignment(.center)
          .fixedSize(horizontal: false, vertical: true)
        Button {
          WatchHaptics.tap()
          store.requestSync()
        } label: {
          Label(t.syncNow, systemImage: "arrow.triangle.2.circlepath")
        }
        .buttonStyle(WatchCapsuleStyle(kind: .glass))
        .padding(.top, 4)
        HStack(spacing: 5) {
          Circle()
            .fill(store.isPhoneReachable ? WatchTheme.lime : WatchTheme.ink3)
            .frame(width: 6, height: 6)
          Text((store.isPhoneReachable ? t.phoneNearby : t.phoneAway).uppercased())
            .font(WatchTheme.eyebrow(9))
            .tracking(0.8)
            .foregroundStyle(WatchTheme.ink2)
        }
      }
      .padding(.horizontal, 6)
    }
    .background(WatchStageCanvas(accent: WatchTheme.lime))
  }
}

/// The last thing that went wrong, as a quiet pill under the clock; it goes by itself, or with a tap.
struct WatchErrorPill: View {
  @EnvironmentObject private var store: WatchStore

  var body: some View {
    Group {
      if let error = store.lastError, !error.isEmpty {
        Button {
          store.lastError = nil
        } label: {
          HStack(spacing: 5) {
            Image(systemName: "exclamationmark.circle.fill")
              .font(.system(size: 11, weight: .bold))
              .foregroundStyle(WatchTheme.amber)
            Text(error)
              .font(.system(size: 11, weight: .medium))
              .foregroundStyle(WatchTheme.ink)
              .lineLimit(2)
              .multilineTextAlignment(.leading)
          }
          .padding(.horizontal, 10)
          .padding(.vertical, 6)
          .watchGlassCard(cornerRadius: 14, tint: WatchTheme.amber.opacity(0.08))
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 8)
        .padding(.top, 2)
        .transition(.move(edge: .top).combined(with: .opacity))
        .accessibilityHint(WatchStrings(locale: store.locale).dismiss)
        .task(id: error) {
          try? await Task.sleep(nanoseconds: 5_000_000_000)
          if !Task.isCancelled, store.lastError == error { store.lastError = nil }
        }
      }
    }
    .animation(.spring(response: 0.35, dampingFraction: 0.85), value: store.lastError)
  }
}
