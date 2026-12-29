import SwiftUI

/// Operations (docs/adr/doug-0170-apple-watch.md §4), the home's second horizontal page: what only the phone can do
/// (a sign-in in a browser, a password or code) handed to it in one tap, approvals decided with a slide, the agents'
/// questions answered by voice or dictation, then the work under way, each run opening on its steps and its stop.
struct OperationsView: View {
  @EnvironmentObject private var store: WatchStore
  @Binding var tab: WatchRootTab

  init(tab: Binding<WatchRootTab> = .constant(.voice)) {
    _tab = tab
  }

  private var t: WatchStrings { WatchStrings(locale: store.locale) }

  var body: some View {
    let agentsById: [String: WatchAgent] = Dictionary(
      store.agents.map { ($0.id, $0) },
      uniquingKeysWith: { first, _ in first }
    )
    let pendingApprovals = store.approvals.filter { $0.status == "pending" }
    let openQuestions = store.questions.filter { $0.status == "open" }
    let isEmpty =
      store.attentionItems.isEmpty && pendingApprovals.isEmpty && openQuestions.isEmpty && store.activeRuns.isEmpty

    return NavigationStack {
      List {
        if isEmpty {
          allClear
        }

        if !store.attentionItems.isEmpty {
          Section {
            ForEach(store.attentionItems) { item in
              attentionRow(item, agentsById: agentsById)
            }
          } header: {
            WatchSectionHeader(title: t.needsAttention)
          }
        }

        if !pendingApprovals.isEmpty {
          Section {
            ForEach(pendingApprovals) { approval in
              approvalRow(approval, agentsById: agentsById)
            }
          } header: {
            WatchSectionHeader(title: t.approvals)
          }
        }

        if !openQuestions.isEmpty {
          Section {
            ForEach(openQuestions) { question in
              questionRow(question, agentsById: agentsById)
            }
          } header: {
            WatchSectionHeader(title: t.questions)
          }
        }

        if !store.activeRuns.isEmpty {
          Section {
            ForEach(store.activeRuns) { run in
              runRow(run, agentsById: agentsById)
            }
          } header: {
            WatchSectionHeader(title: t.runningNow)
          }
        }

        footer
      }
      .scrollContentBackground(.hidden)
      .containerBackground(for: .navigation) { WatchStageCanvas(accent: WatchTheme.lime) }
      .navigationTitle(t.operations)
      .watchAgentDestinations()
      .task { await store.refresh() }
    }
  }

  private var allClear: some View {
    VStack(spacing: 6) {
      WatchVoiceOrb(orbSize: 62) {
        WatchDougFace(hex: "#9CFA05", size: 44, mood: .happy)
      }
      .padding(.bottom, 2)
      Text(t.allUnderControl)
        .font(.system(size: 15, weight: .bold))
        .foregroundStyle(WatchTheme.ink)
        .multilineTextAlignment(.center)
      Text(t.noActiveTasks)
        .font(.system(size: 12))
        .foregroundStyle(WatchTheme.ink2)
        .multilineTextAlignment(.center)
    }
    .frame(maxWidth: .infinity)
    .padding(.vertical, 6)
    .listRowBackground(Color.clear)
  }

  private var footer: some View {
    Section {
      NavigationLink {
        AgentListView()
      } label: {
        Label(t.allAgents, systemImage: "person.2.fill")
          .foregroundStyle(WatchTheme.ink)
      }
      .watchGlassRow()
      Button {
        WatchHaptics.tap()
        Task { await store.refresh() }
      } label: {
        HStack {
          Label(t.refresh, systemImage: "arrow.clockwise")
            .foregroundStyle(WatchTheme.ink)
          Spacer()
          if store.isRefreshing {
            ProgressView()
              .tint(WatchTheme.ink2)
              .frame(width: 16, height: 16)
          }
        }
      }
      .disabled(store.isRefreshing)
      .watchGlassRow()
      Button {
        WatchHaptics.tap()
        store.requestSync()
      } label: {
        Label(t.syncWithPhone, systemImage: "arrow.triangle.2.circlepath")
          .foregroundStyle(WatchTheme.ink)
      }
      .watchGlassRow()
    }
  }

  private func agentLine(_ id: String, agentsById: [String: WatchAgent], fallback: String = "") -> some View {
    let agent = agentsById[id]
    let name = agent?.name ?? fallback
    return HStack(spacing: 5) {
      Circle()
        .fill(WatchTheme.agentColor(agent))
        .frame(width: 6, height: 6)
      Text((name.isEmpty ? t.agentFallbackName : name).uppercased())
        .font(WatchTheme.eyebrow(10))
        .tracking(0.8)
        .foregroundStyle(WatchTheme.ink2)
        .lineLimit(1)
    }
  }

  // MARK: Needs you (on the phone)

  private func attentionRow(_ item: WatchWaitingItem, agentsById: [String: WatchAgent]) -> some View {
    let browser = item.kind == "browser_handoff"
    let sent = store.sentToPhoneId == item.id
    return VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 5) {
        agentLine(item.agentId, agentsById: agentsById)
        Spacer(minLength: 2)
        HStack(spacing: 3) {
          Image(systemName: browser ? "globe" : "key.fill")
            .font(.system(size: 9, weight: .bold))
          Text((browser ? t.browserLogin : t.secretNeeded).uppercased())
            .font(WatchTheme.eyebrow(8.5))
            .lineLimit(1)
            .minimumScaleFactor(0.7)
        }
        .foregroundStyle(WatchTheme.amber)
        .padding(.horizontal, 5)
        .padding(.vertical, 2)
        .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(WatchTheme.amber.opacity(0.14)))
      }
      Text(item.question)
        .font(.system(size: 14, weight: .semibold))
        .foregroundStyle(WatchTheme.ink)
        .fixedSize(horizontal: false, vertical: true)
      if let detail = item.detail, !detail.isEmpty {
        Text(detail)
          .font(.system(size: 12))
          .foregroundStyle(WatchTheme.ink2)
          .lineLimit(3)
      }
      Button {
        store.openOnPhone(item)
      } label: {
        if sent {
          Label(t.sentToPhone, systemImage: "checkmark.circle.fill")
        } else {
          Label(t.openOnPhone, systemImage: "iphone")
        }
      }
      .buttonStyle(WatchCapsuleStyle(kind: sent ? .glass : .lime, height: 32))
    }
    .padding(.vertical, 4)
    .watchGlassRow(tint: WatchTheme.amber.opacity(0.08), glow: WatchTheme.amber)
  }

  // MARK: Approvals

  private func approvalRow(_ approval: WatchApproval, agentsById: [String: WatchAgent]) -> some View {
    let decides = store.canDecideApprovalsOnWatch && approval.canDecide
    return VStack(alignment: .leading, spacing: 6) {
      agentLine(approval.agentId, agentsById: agentsById)
      Text(approval.title)
        .font(.system(size: 14, weight: .semibold))
        .foregroundStyle(WatchTheme.ink)
        .fixedSize(horizontal: false, vertical: true)
      if !approval.detail.isEmpty {
        Text(approval.detail)
          .font(.system(size: 12))
          .foregroundStyle(WatchTheme.ink2)
          .lineLimit(3)
      }
      if decides {
        WatchSlideToApprove(
          title: t.slideToApprove, approveLabel: t.approve, accessibilityId: "slide-to-approve-\(approval.id)"
        ) {
          Task { await store.approve(approval) }
        }
        .padding(.top, 2)
        Button(t.refuse) {
          Task { await store.refuse(approval) }
        }
        .buttonStyle(WatchCapsuleStyle(kind: .glass, height: 28))
      } else {
        Label(t.decideOnPhone, systemImage: "iphone")
          .font(.system(size: 11, weight: .medium))
          .foregroundStyle(WatchTheme.amber)
        Button {
          store.openOnPhone(phoneItem(for: approval))
        } label: {
          if store.sentToPhoneId == "apr-\(approval.id)" {
            Label(t.sentToPhone, systemImage: "checkmark.circle.fill")
          } else {
            Label(t.openOnPhone, systemImage: "iphone")
          }
        }
        .buttonStyle(WatchCapsuleStyle(kind: .glass, height: 30))
      }
    }
    .padding(.vertical, 4)
    .watchGlassRow(glow: WatchTheme.amber)
  }

  private func phoneItem(for approval: WatchApproval) -> WatchWaitingItem {
    WatchWaitingItem(
      id: "apr-\(approval.id)", kind: "approval", agentId: approval.agentId, question: approval.title, detail: nil,
      channelId: approval.channelId, threadId: nil, handoffId: nil, approvalId: approval.id, questionId: nil,
      since: nil)
  }

  // MARK: Questions

  private func questionRow(_ question: WatchQuestion, agentsById: [String: WatchAgent]) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      agentLine(question.agentId, agentsById: agentsById)
      Text(question.text)
        .font(.system(size: 14, weight: .medium))
        .foregroundStyle(WatchTheme.ink)
        .fixedSize(horizontal: false, vertical: true)
      if let choices = question.choices, !choices.isEmpty {
        ForEach(Array(choices.prefix(4).enumerated()), id: \.offset) { _, choice in
          Button {
            Task { await store.answerQuestion(question, choice: choice, text: nil) }
          } label: {
            Text(choice)
              .lineLimit(2)
          }
          .buttonStyle(WatchCapsuleStyle(kind: .glass, height: 30))
        }
      }
      HStack(spacing: 6) {
        Button {
          Task { await store.startWalkieAnswer(for: question) }
        } label: {
          Label(t.replyByAudioShort, systemImage: "mic.fill")
        }
        .accessibilityLabel(t.replyByAudio)
        .buttonStyle(WatchCapsuleStyle(kind: .lime, height: 34))
        .disabled(!store.canUseVoiceMessages)
        .opacity(store.canUseVoiceMessages ? 1 : 0.4)

        TextFieldLink(prompt: Text(t.answerPrompt)) {
          Image(systemName: "keyboard")
        } onSubmit: { text in
          let answer = text.trimmingCharacters(in: .whitespacesAndNewlines)
          guard !answer.isEmpty else { return }
          Task { await store.answerQuestion(question, choice: nil, text: answer) }
        }
        .buttonStyle(WatchGlassCircleStyle(size: 34, fill: WatchTheme.clear))
        .accessibilityLabel(t.dictateShort)
      }
    }
    .padding(.vertical, 4)
    .watchGlassRow(tint: WatchTheme.amber.opacity(0.06), glow: WatchTheme.amber)
  }

  // MARK: Running now

  private func runRow(_ run: WatchActiveRun, agentsById: [String: WatchAgent]) -> some View {
    let color = WatchTheme.statusColor(for: run.phase)
    return NavigationLink {
      TaskDetailView(runId: run.id)
    } label: {
      VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: 5) {
          WatchPulseDot(color: color)
          Text(run.agentName.isEmpty ? (agentsById[run.agentId]?.name ?? t.agentFallbackName) : run.agentName)
            .font(.system(size: 12, weight: .bold))
            .foregroundStyle(WatchTheme.ink2)
            .lineLimit(1)
          Spacer(minLength: 0)
          if run.stepsTotal > 0 {
            Text(t.steps(run.stepsDone, run.stepsTotal))
              .font(.system(size: 10, weight: .medium, design: .monospaced))
              .foregroundStyle(WatchTheme.ink3)
          }
        }
        if !run.line.isEmpty {
          Text(run.line)
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(WatchTheme.ink)
            .lineLimit(2)
        }
        if let step = run.currentStep {
          Text("▸ " + step.text)
            .font(.system(size: 11))
            .foregroundStyle(WatchTheme.ink2)
            .lineLimit(1)
        }
        if run.stepsTotal > 0 {
          WatchStepBar(done: run.stepsDone, total: run.stepsTotal, color: color)
        }
      }
      .padding(.vertical, 2)
    }
    .accessibilityHint(t.openTask)
    .watchGlassRow(glow: Self.glowPhases.contains(run.phase) ? color : nil)
  }

  /// The phases whose card gets the glow under it: at work or waiting on the person.
  static let glowPhases: Set<String> = [
    "working", "work", "running", "waiting", "wait", "waiting_approval", "waiting_input",
  ]
}

/// A small status dot that breathes while its work goes on.
struct WatchPulseDot: View {
  let color: Color
  var size: CGFloat = 6

  @Environment(\.isLuminanceReduced) private var isLuminanceReduced
  @State private var pulse = false

  var body: some View {
    Circle()
      .fill(color)
      .frame(width: size, height: size)
      .shadow(color: color, radius: pulse ? 4 : 1.5)
      .opacity(pulse ? 1 : 0.7)
      .animation(
        isLuminanceReduced ? nil : .easeInOut(duration: 0.9).repeatForever(autoreverses: true), value: pulse)
      .onAppear { pulse = !isLuminanceReduced }
      .onChange(of: isLuminanceReduced) { _, reduced in pulse = !reduced }
      .accessibilityHidden(true)
  }
}

/// One run up close: who, what, its plan step by step, a call or a voice message to its agent, and the stop.
struct TaskDetailView: View {
  @EnvironmentObject private var store: WatchStore
  @Environment(\.dismiss) private var dismiss
  let runId: String

  @State private var stopping = false

  private var t: WatchStrings { WatchStrings(locale: store.locale) }
  private var run: WatchActiveRun? { store.activeRuns.first(where: { $0.id == runId }) }

  private func agentOf(_ id: String) -> WatchAgent? {
    store.agents.first(where: { $0.id == id })
  }

  var body: some View {
    Group {
      if let run {
        details(run)
      } else {
        finished
      }
    }
    .containerBackground(for: .navigation) {
      WatchStageCanvas(accent: run.map { WatchTheme.agentColor(agentOf($0.agentId)) } ?? WatchTheme.lime)
    }
    .navigationTitle(t.openTask)
  }

  private func details(_ run: WatchActiveRun) -> some View {
    let agent = agentOf(run.agentId)
    let color = WatchTheme.statusColor(for: run.phase)
    let name = run.agentName.isEmpty ? (agent?.name ?? t.agentFallbackName) : run.agentName
    return ScrollView {
      VStack(alignment: .leading, spacing: 8) {
        HStack(spacing: 8) {
          WatchDougFace(agent: agent, store: store, size: 32, mood: WatchFaceMood.of(status: agent?.status ?? "working"))
          VStack(alignment: .leading, spacing: 2) {
            Text(name)
              .font(.system(size: 14, weight: .bold))
              .foregroundStyle(WatchTheme.ink)
              .lineLimit(1)
            HStack(spacing: 4) {
              WatchPulseDot(color: color, size: 5)
              if let since = run.since {
                Text(since, style: .timer)
                  .font(WatchTheme.eyebrow(10))
                  .foregroundStyle(WatchTheme.ink2)
              }
            }
          }
          Spacer(minLength: 0)
        }

        if !run.line.isEmpty {
          Text(run.line)
            .font(.system(size: 15, weight: .bold))
            .foregroundStyle(WatchTheme.ink)
            .fixedSize(horizontal: false, vertical: true)
        }
        if run.stepsTotal > 0 {
          HStack(spacing: 6) {
            WatchStepBar(done: run.stepsDone, total: run.stepsTotal, color: color)
            Text(t.steps(run.stepsDone, run.stepsTotal))
              .font(.system(size: 10, weight: .medium, design: .monospaced))
              .foregroundStyle(WatchTheme.ink3)
              .fixedSize()
          }
        }

        if !run.steps.isEmpty {
          WatchSectionHeader(title: t.stepsHeader)
            .padding(.top, 4)
          VStack(alignment: .leading, spacing: 6) {
            ForEach(run.steps) { step in
              stepRow(step)
            }
          }
          .padding(10)
          .frame(maxWidth: .infinity, alignment: .leading)
          .watchGlassCard(cornerRadius: 14)
        }

        HStack(spacing: 8) {
          Button {
            let target = agent
            Task { await store.startCall(agent: target) }
          } label: {
            Image(systemName: "phone.fill")
          }
          .buttonStyle(WatchGlassCircleStyle(size: 34, foreground: WatchTheme.lime, fill: WatchTheme.clear))
          .disabled(agent == nil)
          .accessibilityLabel(t.call)

          Button {
            let target = agent
            Task { await store.startWalkieRecording(agent: target) }
          } label: {
            Image(systemName: "mic.fill")
          }
          .buttonStyle(WatchGlassCircleStyle(size: 34, foreground: WatchTheme.ink, fill: WatchTheme.clear))
          .disabled(agent == nil || !store.canUseVoiceMessages)
          .opacity(store.canUseVoiceMessages ? 1 : 0.4)
          .accessibilityLabel(t.voiceNote)
          Spacer(minLength: 0)
        }
        .padding(.top, 4)

        Button {
          guard !stopping else { return }
          stopping = true
          Task { @MainActor in
            await store.cancelRun(run)
            stopping = false
            dismiss()
          }
        } label: {
          Label(t.stopTask, systemImage: "stop.fill")
        }
        .buttonStyle(WatchCapsuleStyle(kind: .danger, height: 34))
        .disabled(stopping)
      }
      .padding(.horizontal, 4)
      .padding(.bottom, 8)
    }
  }

  @ViewBuilder private func stepRow(_ step: WatchRunStep) -> some View {
    HStack(alignment: .top, spacing: 6) {
      switch step.state {
      case "done":
        Image(systemName: "checkmark.circle.fill")
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(WatchTheme.lime)
        Text(step.text)
          .font(.system(size: 12))
          .foregroundStyle(WatchTheme.ink2)
          .fixedSize(horizontal: false, vertical: true)
      case "doing":
        Image(systemName: "circle.inset.filled")
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(WatchTheme.lime)
          .shadow(color: WatchTheme.lime.opacity(0.8), radius: 3)
        VStack(alignment: .leading, spacing: 2) {
          Text(step.text)
            .font(.system(size: 12, weight: .bold))
            .foregroundStyle(WatchTheme.ink)
            .fixedSize(horizontal: false, vertical: true)
          if let detail = step.detail, !detail.isEmpty {
            Text(detail)
              .font(.system(size: 11))
              .foregroundStyle(WatchTheme.ink2)
              .fixedSize(horizontal: false, vertical: true)
          }
        }
      default:
        Image(systemName: "circle")
          .font(.system(size: 12))
          .foregroundStyle(WatchTheme.ink3)
        Text(step.text)
          .font(.system(size: 12))
          .foregroundStyle(WatchTheme.ink3)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .accessibilityElement(children: .combine)
  }

  /// The run ended or was stopped while it was open.
  private var finished: some View {
    VStack(spacing: 8) {
      WatchVoiceOrb(orbSize: 62) {
        WatchDougFace(hex: "#9CFA05", size: 44, mood: .happy)
      }
      Text(t.allUnderControl)
        .font(.system(size: 15, weight: .bold))
        .foregroundStyle(WatchTheme.ink)
        .multilineTextAlignment(.center)
      Button(t.close) {
        dismiss()
      }
      .buttonStyle(WatchCapsuleStyle(kind: .glass, height: 32))
      .padding(.horizontal, 12)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }
}
