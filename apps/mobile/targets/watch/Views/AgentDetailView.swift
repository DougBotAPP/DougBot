import SwiftUI

/// One agent's conversation on the wrist: who it is and where its work is, three ways to talk (live, a voice message,
/// dictated words), the last messages with the answer being written, and Ouvir to hear one in its voice.
struct AgentDetailView: View {
  @EnvironmentObject private var store: WatchStore
  let agentId: String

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
  }

  private func messages(_ agent: WatchAgent) -> [WatchMessage] {
    guard let channel = agent.dmChannelId else { return [] }
    return Array((store.messagesByChannel[channel] ?? []).suffix(20))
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
    return ScrollViewReader { proxy in
      ScrollView {
        VStack(alignment: .leading, spacing: 10) {
          header(agent)
          actions(agent)
          if list.isEmpty && writing == nil {
            empty
          }
          ForEach(list) { message in
            messageRow(message, agent: agent)
              .id(message.id)
          }
          if let writing {
            draftRow(writing, agent: agent)
          }
          Color.clear.frame(height: 2).id("conversation-end")
        }
        .padding(.horizontal, 4)
      }
      .onChange(of: list.last?.id) { _, _ in
        withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo("conversation-end", anchor: .bottom) }
      }
      .onChange(of: writing) { _, _ in
        proxy.scrollTo("conversation-end", anchor: .bottom)
      }
    }
    .containerBackground(for: .navigation) {
      WatchStageCanvas(accent: WatchTheme.agentColor(agent))
    }
  }

  // MARK: Header and ways to talk

  private func header(_ agent: WatchAgent) -> some View {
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
          Text(statusWords(agent))
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(agent.status == "waiting" ? WatchTheme.amber : WatchTheme.ink2)
            .lineLimit(2)
        }
      }
      Spacer(minLength: 0)
    }
  }

  private func statusWords(_ agent: WatchAgent) -> String {
    if let line = agent.statusLine, !line.isEmpty, agent.status != "idle" { return line }
    return t.status(agent.status)
  }

  private func actions(_ agent: WatchAgent) -> some View {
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

  private var empty: some View {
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

  // MARK: Messages

  @ViewBuilder private func messageRow(_ message: WatchMessage, agent: WatchAgent) -> some View {
    if message.fromAgent {
      VStack(alignment: .leading, spacing: 5) {
        Text(message.body)
          .font(.system(size: 14))
          .foregroundStyle(WatchTheme.transcriptAgent)
          .fixedSize(horizontal: false, vertical: true)
          .frame(maxWidth: .infinity, alignment: .leading)
        if !message.isStreaming {
          Button {
            Task { await store.listenToMessage(message, agent: agent) }
          } label: {
            HStack(spacing: 4) {
              Image(systemName: "speaker.wave.2.fill")
                .foregroundStyle(WatchTheme.lime)
              Text(t.listen)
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
          .accessibilityLabel(t.listen)
          .disabled(store.callState != .idle)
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

  private func draftRow(_ text: String, agent: WatchAgent) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      HStack(spacing: 4) {
        ProgressView()
          .frame(width: 12, height: 12)
          .scaleEffect(0.6)
        Text(t.writing.uppercased())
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
