import SwiftUI

/// The home (docs/adr/doug-0170-apple-watch.md §3): voice first. One agent per full page on the OLED stage, a faint
/// light of its color at the top left, its face in a glass orb in the middle (a tap calls it, a tap on its name opens
/// the conversation); the Digital Crown glides from agent to agent. Four compact glass corners: Operations (what waits
/// on the person and what runs), the agents, the call and a voice message to the centered agent.
struct VoiceHomeView: View {
  @EnvironmentObject private var store: WatchStore
  @Environment(\.isLuminanceReduced) private var isLuminanceReduced
  @Binding var tab: WatchRootTab
  @Binding var sheet: WatchHomeSheet?

  @State private var selection = ""

  private var t: WatchStrings { WatchStrings(locale: store.locale) }

  private var centered: WatchAgent? {
    store.agents.first(where: { $0.id == selection }) ?? store.selectedAgent
  }

  var body: some View {
    NavigationStack {
      Group {
        if store.agents.isEmpty {
          empty
        } else {
          stage
        }
      }
      .toolbar { corners }
    }
  }

  // MARK: The stage

  private var stage: some View {
    let locale = store.locale
    let faceRevision = store.faceRevision
    return TabView(selection: $selection) {
      ForEach(store.agents) { agent in
        AgentStagePage(
          agent: agent,
          isFocused: selection == agent.id,
          locale: locale,
          faceImageURL: agent.isRightHand ? nil : store.faceImageURL(for: agent.id),
          faceRevision: faceRevision,
          onCall: {
            Task { await store.startCall(agent: agent) }
          },
          onOpenConversation: {
            WatchHaptics.tap()
            sheet = .agent(agentId: agent.id)
          }
        )
        .equatable()
        .tag(agent.id)
        .containerBackground(for: .tabView) {
          WatchStageCanvas(accent: WatchTheme.agentColor(agent), dimmed: isLuminanceReduced).equatable()
        }
      }
    }
    .tabViewStyle(.verticalPage)
    .onAppear { syncFromStore() }
    .onChange(of: selection) { _, id in
      guard !id.isEmpty else { return }
      if store.selectedAgentId != id { store.selectAgent(id) }
    }
    .onChange(of: store.selectedAgentId) { _, _ in syncFromStore() }
    .onChange(of: store.agents) { _, _ in syncFromStore() }
  }

  /// The page follows the store's chosen agent (a link, Siri, or the first open).
  private func syncFromStore() {
    guard let id = store.selectedAgent?.id ?? store.agents.first?.id else { return }
    if selection != id { selection = id }
  }

  private var empty: some View {
    VStack(spacing: 10) {
      WatchVoiceOrb(orbSize: 88) {
        WatchDougFace(hex: "#9CFA05", size: 62, mood: .waiting)
      }
      Text(t.noAgents)
        .font(.system(size: 15, weight: .semibold))
        .foregroundStyle(WatchTheme.ink)
        .multilineTextAlignment(.center)
      Button {
        WatchHaptics.tap()
        store.requestSync()
        Task { await store.refresh() }
      } label: {
        Label(t.syncNow, systemImage: "arrow.triangle.2.circlepath")
      }
      .buttonStyle(WatchCapsuleStyle(kind: .glass, height: 34))
      .padding(.horizontal, 12)
    }
    .containerBackground(for: .navigation) {
      WatchStageCanvas(accent: WatchTheme.lime, dimmed: isLuminanceReduced).equatable()
    }
  }

  // MARK: The four corners

  @ToolbarContentBuilder private var corners: some ToolbarContent {
    ToolbarItem(placement: .topBarLeading) {
      Button {
        WatchHaptics.tap()
        withAnimation { tab = .operations }
      } label: {
        Image(systemName: "checklist")
      }
      .buttonStyle(WatchGlassCircleStyle(size: 34))
      .overlay(alignment: .topTrailing) { badge }
      .accessibilityLabel(t.operations)
      .accessibilityValue(badgeText ?? "")
      .opacity(isLuminanceReduced ? 0 : 1)
      .allowsHitTesting(!isLuminanceReduced)
      .animation(.easeInOut(duration: 0.25), value: isLuminanceReduced)
    }
    ToolbarItem(placement: .topBarTrailing) {
      Button {
        WatchHaptics.tap()
        sheet = .agents
      } label: {
        Image(systemName: "rectangle.stack")
      }
      .buttonStyle(WatchGlassCircleStyle(size: 34))
      .accessibilityLabel(t.agents)
      .opacity(isLuminanceReduced ? 0 : 1)
      .allowsHitTesting(!isLuminanceReduced)
      .animation(.easeInOut(duration: 0.25), value: isLuminanceReduced)
    }
    ToolbarItemGroup(placement: .bottomBar) {
      let activeAgent = centered
      Button {
        guard let agent = activeAgent else { return }
        Task { await store.startCall(agent: agent) }
      } label: {
        Image(systemName: "phone.fill")
      }
      .buttonStyle(WatchGlassCircleStyle(size: 34, foreground: WatchTheme.lime))
      .disabled(activeAgent == nil)
      .accessibilityLabel(t.call)
      .opacity(isLuminanceReduced ? 0 : 1)
      .allowsHitTesting(!isLuminanceReduced)
      .animation(.easeInOut(duration: 0.25), value: isLuminanceReduced)

      Spacer()

      Button {
        guard let agent = activeAgent else { return }
        Task { await store.startWalkieRecording(agent: agent) }
      } label: {
        Image(systemName: "mic.fill")
      }
      .buttonStyle(WatchGlassCircleStyle(size: 34, foreground: WatchTheme.ink))
      .disabled(activeAgent == nil || !store.canUseVoiceMessages)
      .opacity(isLuminanceReduced ? 0 : (store.canUseVoiceMessages ? 1 : 0.4))
      .allowsHitTesting(!isLuminanceReduced)
      .accessibilityLabel(store.canUseVoiceMessages ? t.voiceNote : t.voiceMessagesOff)
      .animation(.easeInOut(duration: 0.25), value: isLuminanceReduced)
    }
  }

  /// Amber with what waits on the person; else green with the tasks under way; else nothing.
  private var badgeText: String? {
    if store.attentionCount > 0 { return store.attentionCount > 9 ? "9+" : "\(store.attentionCount)" }
    if store.activeTasksCount > 0 { return store.activeTasksCount > 9 ? "9+" : "\(store.activeTasksCount)" }
    return nil
  }

  @ViewBuilder private var badge: some View {
    if let text = badgeText {
      let color = store.attentionCount > 0 ? WatchTheme.amber : WatchTheme.lime
      Text(text)
        .font(.system(size: 9, weight: .heavy, design: .monospaced))
        .foregroundStyle(WatchTheme.limeInk)
        .padding(.horizontal, 4)
        .frame(minWidth: 15, minHeight: 15)
        .background(Capsule().fill(color))
        .overlay(Capsule().strokeBorder(WatchTheme.black, lineWidth: 1.5))
        .shadow(color: color.opacity(0.5), radius: 3)
        .offset(x: 4, y: -3)
        .allowsHitTesting(false)
    }
  }
}

/// One agent's page: its face, alive, in the glass orb, its name and one quiet line. Nothing else.
/// Value-only props + `Equatable` isolate pages from high-frequency `WatchStore` publishes (audio level, streaming).
struct AgentStagePage: View, Equatable {
  @Environment(\.isLuminanceReduced) private var isLuminanceReduced
  let agent: WatchAgent
  let isFocused: Bool
  let locale: String
  let faceImageURL: URL?
  let faceRevision: Int
  var onCall: (@MainActor () -> Void)?
  /// Opens the agent's conversation (listen, dictate); the orb itself calls.
  var onOpenConversation: (@MainActor () -> Void)?

  @State private var greeting = false

  static func == (lhs: Self, rhs: Self) -> Bool {
    lhs.agent == rhs.agent
      && lhs.isFocused == rhs.isFocused
      && lhs.locale == rhs.locale
      && lhs.faceImageURL == rhs.faceImageURL
      && lhs.faceRevision == rhs.faceRevision
  }

  private var mood: WatchFaceMood {
    if greeting && agent.status == "idle" { return .happy }
    return WatchFaceMood.of(status: agent.status)
  }

  private var t: WatchStrings { WatchStrings(locale: locale) }

  /// Under the name: where the work is while it runs, else the agent's role.
  private var microLine: String {
    if WatchTheme.statusShows(agent.status) { return t.status(agent.status) }
    return agent.role.isEmpty ? t.status(agent.status) : agent.role
  }

  var body: some View {
    VStack(spacing: 6) {
      Spacer(minLength: 0)
      Button {
        onCall?()
      } label: {
        WatchVoiceOrb(color: WatchTheme.agentColor(agent), orbSize: 104, isDimmed: isLuminanceReduced) {
          WatchDougFace(
            hex: WatchAgentColor.hex(agent.color),
            imageURL: faceImageURL,
            revision: faceRevision,
            size: 74,
            mood: mood,
            isDoug: agent.isRightHand
          )
          .opacity(isLuminanceReduced ? 0.78 : 1)
        }
      }
      .buttonStyle(.plain)
      .accessibilityLabel(t.call + " " + agent.name)

      Button {
        onOpenConversation?()
      } label: {
        VStack(spacing: 6) {
          if !isLuminanceReduced {
            Text(agent.name.isEmpty ? t.agentFallbackName : agent.name)
              .font(.system(size: 17, weight: .bold))
              .foregroundStyle(WatchTheme.ink)
              .lineLimit(1)
              .minimumScaleFactor(0.7)
              .padding(.horizontal, 24)
          }

          HStack(spacing: 5) {
            if isLuminanceReduced || WatchTheme.statusShows(agent.status) {
              Circle()
                .fill(WatchTheme.statusColor(for: agent.status))
                .frame(width: 5, height: 5)
                .shadow(color: WatchTheme.statusColor(for: agent.status), radius: isLuminanceReduced ? 0 : 3)
                .accessibilityLabel(t.status(agent.status))
            }
            Text((isLuminanceReduced ? t.status(agent.status) : microLine).uppercased())
              .font(WatchTheme.eyebrow(10))
              .tracking(0.8)
              .foregroundStyle(WatchTheme.ink2)
              .lineLimit(1)
              .minimumScaleFactor(0.7)
          }
          .padding(.horizontal, 28)
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .disabled(isLuminanceReduced || onOpenConversation == nil)
      .accessibilityLabel(agent.name.isEmpty ? t.agentFallbackName : agent.name)
      .accessibilityHint(t.conversation)
      Spacer(minLength: 0)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .animation(.easeInOut(duration: 0.25), value: isLuminanceReduced)
    .task(id: isFocused) {
      guard isFocused, agent.status == "idle" else {
        greeting = false
        return
      }
      greeting = true
      try? await Task.sleep(nanoseconds: 850_000_000)
      if !Task.isCancelled { greeting = false }
    }
  }
}

/// The centered agent's other ways in: a voice message, a dictated one, the conversation, and the phone's sync.
struct AgentActionsSheet: View {
  @EnvironmentObject private var store: WatchStore
  let agentId: String

  private var t: WatchStrings { WatchStrings(locale: store.locale) }
  private var agent: WatchAgent? { store.agents.first(where: { $0.id == agentId }) }

  var body: some View {
    NavigationStack {
      List {
        if let agent {
          header(agent)

          if store.canUseVoiceMessages {
            Button {
              Task { await store.startWalkieRecording(agent: agent) }
            } label: {
              row(t.walkie, systemImage: "waveform", tint: WatchTheme.lime)
            }
            .watchGlassRow()
          } else {
            row(
              t.voiceMessagesOff, systemImage: "waveform.slash", tint: WatchTheme.ink3, textColor: WatchTheme.ink2)
              .watchGlassRow()
          }

          TextFieldLink(prompt: Text(t.messagePrompt)) {
            row(t.dictate, systemImage: "mic.fill", tint: WatchTheme.ink)
          } onSubmit: { text in
            Task { await store.sendTextMessage(text, to: agent) }
          }
          .watchGlassRow()

          NavigationLink(value: WatchAgentRoute(id: agent.id)) {
            row(t.conversation, systemImage: "bubble.left.and.text.bubble.right.fill", tint: WatchTheme.ink)
          }
          .watchGlassRow()
        }

        Section {
          Button {
            WatchHaptics.tap()
            store.requestSync()
            Task { await store.refresh() }
          } label: {
            row(t.syncWithPhone, systemImage: "arrow.triangle.2.circlepath", tint: WatchTheme.ink)
          }
          .watchGlassRow()
          HStack(spacing: 6) {
            Circle()
              .fill(store.isPhoneReachable ? WatchTheme.lime : WatchTheme.ink3)
              .frame(width: 6, height: 6)
            Text((store.isPhoneReachable ? t.phoneNearby : t.phoneAway).uppercased())
              .font(WatchTheme.eyebrow(10))
              .tracking(0.8)
              .foregroundStyle(WatchTheme.ink2)
          }
          .listRowBackground(Color.clear)
          if !store.orgName.isEmpty {
            VStack(alignment: .leading, spacing: 2) {
              Text(t.workspace.uppercased())
                .font(WatchTheme.eyebrow(9))
                .tracking(1.2)
                .foregroundStyle(WatchTheme.ink3)
              Text(store.orgName)
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(WatchTheme.ink)
                .lineLimit(1)
            }
            .watchGlassRow()
          }
        }
      }
      .scrollContentBackground(.hidden)
      .containerBackground(for: .navigation) {
        WatchStageCanvas(accent: agent.map { WatchTheme.agentColor($0) } ?? WatchTheme.lime)
      }
      .navigationTitle(t.options)
      .watchAgentDestinations()
    }
  }

  private func header(_ agent: WatchAgent) -> some View {
    HStack(spacing: 8) {
      WatchDougFace(agent: agent, store: store, size: 34, mood: WatchFaceMood.of(status: agent.status))
      VStack(alignment: .leading, spacing: 2) {
        Text(agent.name)
          .font(.system(size: 15, weight: .bold))
          .foregroundStyle(WatchTheme.ink)
          .lineLimit(1)
        Text((agent.role.isEmpty ? t.status(agent.status) : agent.role).uppercased())
          .font(WatchTheme.eyebrow(9))
          .tracking(0.8)
          .foregroundStyle(WatchTheme.statusShows(agent.status) ? WatchTheme.statusColor(for: agent.status) : WatchTheme.ink2)
          .lineLimit(1)
      }
    }
    .listRowBackground(Color.clear)
  }

  private func row(
    _ title: String, systemImage: String, tint: Color, textColor: Color = WatchTheme.ink
  ) -> some View {
    HStack(spacing: 8) {
      Image(systemName: systemImage)
        .font(.system(size: 14, weight: .semibold))
        .foregroundStyle(tint)
        .frame(width: 20)
      Text(title)
        .font(.system(size: 15, weight: .medium))
        .foregroundStyle(textColor)
        .lineLimit(2)
    }
  }
}
