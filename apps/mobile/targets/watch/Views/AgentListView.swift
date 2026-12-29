import SwiftUI

/// The way to one agent's conversation inside a navigation stack.
struct WatchAgentRoute: Hashable {
  let id: String
}

extension View {
  /// Where `WatchAgentRoute` leads: declared once, at the root of each navigation stack.
  func watchAgentDestinations() -> some View {
    navigationDestination(for: WatchAgentRoute.self) { route in
      AgentDetailView(agentId: route.id)
    }
  }
}

/// Every agent of the workspace: its face, where its work is, what it last said and how much is unread.
struct AgentListView: View {
  @EnvironmentObject private var store: WatchStore

  private var t: WatchStrings { WatchStrings(locale: store.locale) }

  var body: some View {
    let strings = t
    let faceRevision = store.faceRevision
    return List {
      if store.agents.isEmpty {
        Text(strings.noAgents)
          .font(.system(size: 14))
          .foregroundStyle(WatchTheme.ink2)
          .listRowBackground(Color.clear)
      }
      ForEach(store.agents) { agent in
        NavigationLink(value: WatchAgentRoute(id: agent.id)) {
          AgentListRow(
            agent: agent,
            fallbackName: strings.agentFallbackName,
            subtitle: subtitle(agent, t: strings),
            faceImageURL: agent.isRightHand ? nil : store.faceImageURL(for: agent.id),
            faceRevision: faceRevision
          )
          .equatable()
        }
        .watchGlassRow(glow: agent.status == "waiting" ? WatchTheme.amber : nil)
      }
      Section {
        Button {
          WatchHaptics.tap()
          store.requestSync()
        } label: {
          Label(strings.syncWithPhone, systemImage: "arrow.triangle.2.circlepath")
            .foregroundStyle(WatchTheme.ink)
        }
        .watchGlassRow()
      }
    }
    .scrollContentBackground(.hidden)
    .containerBackground(for: .navigation) { WatchStageCanvas(accent: WatchTheme.lime).equatable() }
    .navigationTitle(strings.agents)
  }

  /// The agent's own status words while it works, else what it last said, else where it is.
  private func subtitle(_ agent: WatchAgent, t: WatchStrings) -> String {
    if agent.status != "idle", let line = agent.statusLine, !line.isEmpty { return line }
    if let preview = agent.lastMessagePreview, !preview.isEmpty { return preview }
    if let line = agent.statusLine, !line.isEmpty { return line }
    return agent.role.isEmpty ? t.status(agent.status) : agent.role
  }
}

/// Equatable agent row so unrelated `WatchStore` publishes skip re-evaluating unchanged rows.
private struct AgentListRow: View, Equatable {
  let agent: WatchAgent
  let fallbackName: String
  let subtitle: String
  let faceImageURL: URL?
  let faceRevision: Int

  var body: some View {
    HStack(spacing: 8) {
      // The presence dot sits just outside the tile's bottom-right corner, ringed in the card's own glass
      // (docs/adr/doug-0057-redesign-vidro-celular.md, rule 7).
      ZStack(alignment: .bottomTrailing) {
        WatchDougFace(
          hex: WatchAgentColor.hex(agent.color),
          imageURL: faceImageURL,
          revision: faceRevision,
          size: 32,
          mood: WatchFaceMood.of(status: agent.status),
          animated: false,
          isDoug: agent.isRightHand
        )
        if WatchTheme.statusShows(agent.status) || agent.status == "queued" {
          Circle()
            .fill(WatchTheme.statusColor(for: agent.status))
            .frame(width: 8, height: 8)
            .padding(1.75)
            .background(Circle().fill(WatchTheme.card))
            .offset(x: 4, y: 4)
        }
      }
      VStack(alignment: .leading, spacing: 1) {
        Text(agent.name.isEmpty ? fallbackName : agent.name)
          .font(.system(size: 15, weight: .bold))
          .foregroundStyle(WatchTheme.ink)
          .lineLimit(1)
        Text(subtitle)
          .font(.system(size: 11))
          .foregroundStyle(agent.status == "waiting" ? WatchTheme.amber : WatchTheme.ink2)
          .lineLimit(1)
      }
      Spacer(minLength: 0)
      if agent.unreadCount > 0 {
        Text(agent.unreadCount > 99 ? "99+" : "\(agent.unreadCount)")
          .font(.system(size: 10, weight: .heavy, design: .monospaced))
          .foregroundStyle(WatchTheme.limeInk)
          .padding(.horizontal, 5)
          .frame(minWidth: 18, minHeight: 18)
          .background(Capsule().fill(WatchTheme.lime))
          .shadow(color: WatchTheme.lime.opacity(0.45), radius: 3)
      }
    }
    .padding(.vertical, 2)
    .accessibilityElement(children: .combine)
  }
}
