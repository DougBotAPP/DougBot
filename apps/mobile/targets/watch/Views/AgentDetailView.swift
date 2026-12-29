import SwiftUI

/// One agent's conversation on the wrist: who it is and where its work is, three ways to talk (live, a voice message,
/// dictated words), the last messages with the answer being written, and Ouvir to hear one in its voice.
struct AgentDetailView: View {
  @EnvironmentObject private var store: WatchStore
  let agentId: String

  @State private var draftScrollTask: Task<Void, Never>?

  private var t: WatchStrings { WatchStrings(locale: store.locale) }
  private var agent: WatchAgent? { store.agents.first(where: { $0.id == agentId }) }

  var body: some View {
    Group {
      if let agent {
        content(agent)
      } else {
        Text(t.noAgents)
          .font(.system(size: 14))
          .foregroundStyle(WatchTheme.ink2)
      }
    }
    .navigationTitle(agent?.name ?? t.agentFallbackName)
    .task(id: agentId) {
      guard let agent else { return }
      await store.loadMessages(for: agent)
    }
    .onDisappear {
      draftScrollTask?.cancel()
      draftScrollTask = nil
    }
  }

  private func messages(_ agent: WatchAgent) -> ArraySlice<WatchMessage> {
    guard let channel = agent.dmChannelId, let all = store.messagesByChannel[channel] else { return [] }
    return all.suffix(20)
  }

  private func draft(_ agent: WatchAgent) -> String? {
    guard let channel = agent.dmChannelId, let text = store.streamingDraftByChannel[channel],
      !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    else { return nil }
    return text
  }

  private func content(_ agent: WatchAgent) -> some View {
    let list = messages(agent)
    let writing = draft(agent)
    let strings = t
    let listenDisabled = store.callState != .idle
    return ScrollViewReader { proxy in
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 10) {
          header(agent, t: strings)
          actions(agent, t: strings)
          if list.isEmpty && writing == nil {
            empty(t: strings)
          }
          ForEach(list) { message in
            MessageRowView(
              message: message,
              listenLabel: strings.listen,
              listenDisabled: listenDisabled,
              onListen: {
                Task { await store.listenToMessage(message, agent: agent) }
              }
            )
            .equatable()
            .id(message.id)
          }
          if let writing {
            StreamingDraftBubbleView(text: writing, writingLabel: strings.writing)
              .equatable()
          }
          Color.clear.frame(height: 2).id("conversation-end")
        }
        .padding(.horizontal, 4)
      }
      .onChange(of: list.last?.id) { _, _ in
        draftScrollTask?.cancel()
        draftScrollTask = nil
        withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo("conversation-end", anchor: .bottom) }
      }
      .onChange(of: writing) { _, next in
        guard next != nil else {
          draftScrollTask?.cancel()
          draftScrollTask = nil
          return
        }
        guard draftScrollTask == nil else { return }
        draftScrollTask = Task { @MainActor in
          try? await Task.sleep(nanoseconds: 160_000_000)
          if !Task.isCancelled {
            proxy.scrollTo("conversation-end", anchor: .bottom)
          }
          draftScrollTask = nil
        }
      }
    }
    .containerBackground(for: .navigation) {
      WatchStageCanvas(accent: WatchTheme.agentColor(agent)).equatable()
    }
  }

  // MARK: Header and ways to talk

  private func header(_ agent: WatchAgent, t: WatchStrings) -> some View {
    HStack(spacing: 8) {
      WatchDougFace(agent: agent, store: store, size: 44, mood: WatchFaceMood.of(status: agent.status))
      VStack(alignment: .leading, spacing: 2) {
        Text(agent.name.isEmpty ? t.agentFallbackName : agent.name)
          .font(.system(size: 16, weight: .bold))
          .foregroundStyle(WatchTheme.ink)
          .lineLimit(1)
          .minimumScaleFactor(0.75)
        if !agent.role.isEmpty {
          Text(agent.role.uppercased())
            .font(WatchTheme.eyebrow(9))
            .tracking(0.8)
            .foregroundStyle(WatchTheme.ink3)
            .lineLimit(1)
        }
        HStack(spacing: 4) {
          Circle()
            .fill(WatchTheme.statusColor(for: agent.status))
            .frame(width: 5, height: 5)
          Text(statusWords(agent, t: t))
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(agent.status == "waiting" ? WatchTheme.amber : WatchTheme.ink2)
            .lineLimit(2)
        }
      }
      Spacer(minLength: 0)
    }
  }

  private func statusWords(_ agent: WatchAgent, t: WatchStrings) -> String {
    if let line = agent.statusLine, !line.isEmpty, agent.status != "idle" { return line }
    return t.status(agent.status)
  }

  private func actions(_ agent: WatchAgent, t: WatchStrings) -> some View {
    HStack(spacing: 0) {
      Button {
        Task { await store.startCall(agent: agent) }
      } label: {
        Image(systemName: "phone.fill")
      }
      .buttonStyle(WatchGlassCircleStyle(size: 34, foreground: WatchTheme.lime))
      .accessibilityLabel(t.talk)

      Spacer(minLength: 4)

      Button {
        Task { await store.startWalkieRecording(agent: agent) }
      } label: {
        Image(systemName: "waveform")
      }
      .buttonStyle(WatchGlassCircleStyle(size: 34))
      .disabled(!store.canUseVoiceMessages)
      .opacity(store.canUseVoiceMessages ? 1 : 0.4)
      .accessibilityLabel(store.canUseVoiceMessages ? t.walkie : t.voiceMessagesOff)

      Spacer(minLength: 4)

      TextFieldLink(prompt: Text(t.messagePrompt)) {
        Image(systemName: "keyboard")
      } onSubmit: { text in
        Task { await store.sendTextMessage(text, to: agent) }
      }
      .buttonStyle(WatchGlassCircleStyle(size: 34))
      .accessibilityLabel(t.dictate)
    }
    .padding(.horizontal, 6)
  }

  private func empty(t: WatchStrings) -> some View {
    VStack(spacing: 3) {
      Text(t.noMessages)
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(WatchTheme.ink)
      Text(t.noMessagesBody)
        .font(.system(size: 11))
        .foregroundStyle(WatchTheme.ink2)
        .multilineTextAlignment(.center)
    }
    .frame(maxWidth: .infinity)
    .padding(.vertical, 8)
  }
}

/// Equatable message bubble row so unchanged historical messages skip redraws during streaming and audio updates.
private struct MessageRowView: View, Equatable {
  let message: WatchMessage
  let listenLabel: String
  let listenDisabled: Bool
  let onListen: () -> Void

  static func == (lhs: Self, rhs: Self) -> Bool {
    lhs.message == rhs.message
      && lhs.listenLabel == rhs.listenLabel
      && lhs.listenDisabled == rhs.listenDisabled
  }

  var body: some View {
    if message.fromAgent {
      VStack(alignment: .leading, spacing: 5) {
        Text(message.body)
          .font(.system(size: 14))
          .foregroundStyle(WatchTheme.transcriptAgent)
          .fixedSize(horizontal: false, vertical: true)
          .frame(maxWidth: .infinity, alignment: .leading)
        if !message.isStreaming {
          Button(action: onListen) {
            HStack(spacing: 4) {
              Image(systemName: "speaker.wave.2.fill")
                .foregroundStyle(WatchTheme.lime)
              Text(listenLabel)
                .foregroundStyle(WatchTheme.ink)
            }
            .font(.system(size: 11, weight: .semibold))
            .padding(.horizontal, 9)
            .padding(.vertical, 5)
            .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(WatchTheme.clear))
            .overlay(
              RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(WatchTheme.bevel, lineWidth: WatchTheme.bevelWidth)
            )
          }
          .buttonStyle(.plain)
          .accessibilityLabel(listenLabel)
          .disabled(listenDisabled)
        }
      }
      .padding(10)
      .watchGlassCard(cornerRadius: 14)
    } else {
      HStack {
        Spacer(minLength: 18)
        Text(message.body)
          .font(.system(size: 14))
          .foregroundStyle(WatchTheme.ink)
          .fixedSize(horizontal: false, vertical: true)
          .multilineTextAlignment(.leading)
          .padding(.horizontal, 10)
          .padding(.vertical, 8)
          .watchGlassCard(cornerRadius: 14, fill: WatchTheme.own)
      }
    }
  }
}

/// Isolated streaming draft leaf so per-token updates redraw only this bubble.
private struct StreamingDraftBubbleView: View, Equatable {
  let text: String
  let writingLabel: String

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      HStack(spacing: 4) {
        ProgressView()
          .frame(width: 12, height: 12)
          .scaleEffect(0.6)
        Text(writingLabel.uppercased())
          .font(WatchTheme.eyebrow(9))
          .tracking(1.2)
          .foregroundStyle(WatchTheme.ink2)
      }
      Text(text)
        .font(.system(size: 14))
        .foregroundStyle(WatchTheme.transcriptAgent.opacity(0.85))
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
    .padding(10)
    .watchGlassCard(cornerRadius: 14)
    .overlay(alignment: .bottom) {
      WatchBottomGlow(color: WatchTheme.lime, intensity: 0.7)
        .padding(.horizontal, 14)
    }
  }
}
