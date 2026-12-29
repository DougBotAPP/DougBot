import AVFoundation
import Combine
import Foundation
import WatchKit
import WidgetKit

/// High-frequency (20 Hz) voice and walkie-talkie amplitude meter isolated from `WatchStore` so live level ticks
/// invalidate only the orb and waveform leaf views rather than re-evaluating the entire Watch UI tree.
@MainActor
final class WatchAudioMeter: ObservableObject {
  @Published var level: Double = 0
}

/// Everything the watch app shows and does (docs/adr/doug-0170-apple-watch.md): the session the phone handed over,
/// the workspace's agents, their work, approvals and questions, the conversation with the chosen agent, and the call.
/// It wakes on what it cached (never a cookie: that is the keychain's), reads the server, follows the socket, and
/// writes the widgets' snapshot (counts, names and states only).
@MainActor
final class WatchStore: ObservableObject {
  static let shared = WatchStore()

  let audioMeter = WatchAudioMeter()

  @Published var signedIn = false
  @Published var serverUrl = ""
  @Published var orgId = ""
  @Published var orgName = ""
  @Published var brand = "DougBot"
  @Published var userName = ""
  @Published var locale = Locale.preferredLanguages.first ?? "en"
  @Published var agents: [WatchAgent] = []
  @Published var selectedAgentId: String?
  @Published var approvals: [WatchApproval] = []
  @Published var questions: [WatchQuestion] = []
  @Published var activeRuns: [WatchActiveRun] = []
  @Published var messagesByChannel: [String: [WatchMessage]] = [:]
  @Published var streamingDraftByChannel: [String: String] = [:]
  @Published var callState: WatchCallState = .idle
  @Published var callAgentId: String?
  @Published var callChannelId: String?
  @Published var callStartedAt: Date?
  @Published var isMuted = false
  @Published var isWorking = false
  @Published var activeDelegationText: String?
  @Published var transcript: [WatchTranscriptLine] = []
  @Published var isRefreshing = false
  @Published var isPhoneReachable = false
  @Published var lastError: String?
  @Published var activeDeepLink: WatchDeepLink?
  @Published var faceRevision = 0
  /// What only the phone can do (a sign-in in a browser first, then a password or code), oldest first in each.
  @Published private(set) var attentionItems: [WatchWaitingItem] = []
  /// The question a recording answers, while one is recorded or sent.
  @Published private(set) var walkieQuestion: WatchQuestion?
  /// The item just sent to the phone, for a moment's "Sent to iPhone".
  @Published private(set) var sentToPhoneId: String?

  // What the phone said about the workspace (doug-0170 §2–3).
  private var userId: String?
  private var defaultAgentId: String?
  private var defaultChannelId: String?
  private var liveVoiceEngine: String?
  private var liveVoiceAvailable: Bool?
  private var voiceMessagesAllowed: Bool?
  private var approvalsOnWatch: Bool?

  private var credentials: WatchAuthCredentials?
  private let bridge = WatchSessionBridge.shared
  private let socket = WatchRealtimeSocket()
  private let voice = WatchVoiceEngine()
  private var started = false
  private var refreshing: Task<Void, Never>?
  private var refreshSoon: Task<Void, Never>?
  private var callSessionId: String?
  /// A call that is Ouvir (a message told in its agent's voice): no microphone, no mute.
  @Published private(set) var isListenSession = false
  /// The runs a call handed work to: the call's "working" ends when they do.
  private var callRunIds: Set<String> = []
  private var lastSnapshot: WatchWidgetSnapshot?
  private var lastRefreshedAt: Date?
  private var lastSyncRequestedAt: Date?

  private static let selectedAgentKey = "doug.watch.selectedAgent"
  static let foregroundRefreshCooldown: TimeInterval = 20
  static let foregroundSyncCooldown: TimeInterval = 300
  static let signedOutSyncCooldown: TimeInterval = 30

  init() {}

  private func setAudioLevel(_ value: Double) {
    if audioMeter.level != value {
      audioMeter.level = value
    }
  }

  // MARK: - Derived

  var selectedAgent: WatchAgent? {
    if let id = selectedAgentId, let agent = agents.first(where: { $0.id == id }) { return agent }
    if let id = defaultAgentId, let agent = agents.first(where: { $0.id == id }) { return agent }
    return agents.first(where: { $0.isRightHand }) ?? agents.first
  }

  var callAgent: WatchAgent? {
    guard let id = callAgentId else { return nil }
    return agents.first(where: { $0.id == id })
  }

  var pendingApprovalsCount: Int { approvals.filter { $0.status == "pending" }.count }

  var openQuestionsCount: Int { questions.filter { $0.status == "open" }.count }

  /// Everything waiting on the person: approvals, questions and what only the phone can do.
  var attentionCount: Int { attentionItems.count + pendingApprovalsCount + openQuestionsCount }

  var activeTasksCount: Int { activeRuns.count }

  var firstName: String {
    userName.split(separator: " ").first.map(String.init) ?? userName
  }

  var canUseVoiceMessages: Bool { voiceMessagesAllowed != false }
  var canDecideApprovalsOnWatch: Bool { approvalsOnWatch != false }

  /// The agent's face as the phone drew it, once it came over.
  func faceImageURL(for agentId: String) -> URL? {
    guard let file = WatchAppGroup.faceFile(for: agentId), FileManager.default.fileExists(atPath: file.path) else {
      return nil
    }
    return file
  }

  private var client: WatchAPIClient? {
    guard let credentials, !orgId.isEmpty else { return nil }
    return WatchAPIClient(credentials: credentials, locale: locale)
  }

  private var isPortuguese: Bool { locale.lowercased().hasPrefix("pt") }

  private func words(_ pt: String, _ en: String) -> String { isPortuguese ? pt : en }

  // MARK: - Start

  func start() {
    guard !started else { return }
    started = true

    if let cached = WatchCachedMetadata.read() { applyMetadata(cached) }
    credentials = WatchKeychain.load()
    selectedAgentId = WatchAppGroup.defaults.string(forKey: Self.selectedAgentKey)
    signedIn = credentials != nil && !orgId.isEmpty
    if let credentials, serverUrl.isEmpty { serverUrl = credentials.serverUrl }

    voice.setHandler { [weak self] event in self?.voiceEvent(event) }
    socket.onEvent = { [weak self] event in self?.realtime(event) }
    bridge.onPayload = { [weak self] payload in self?.apply(payload) }
    bridge.onFaceUpdated = { [weak self] _ in self?.faceRevision += 1 }
    bridge.onReachabilityChanged = { [weak self] reachable in self?.isPhoneReachable = reachable }
    bridge.activate()
    bridge.requestSync()

    writeSnapshot()
    if signedIn {
      connectSocket()
      Task { await refresh() }
    }
  }

  func requestSync() {
    lastSyncRequestedAt = Date()
    bridge.requestSync()
  }

  /// Called when the watch app returns to `.active`: reconnects the realtime socket if needed and throttles wrist-raise
  /// HTTPS refreshes and iPhone BLE syncs so quick glances do not wake the radio or phone repeatedly.
  func handleForeground() {
    let now = Date()
    guard signedIn else {
      if lastSyncRequestedAt.map({ now.timeIntervalSince($0) >= Self.signedOutSyncCooldown }) ?? true {
        requestSync()
      }
      return
    }
    if !socket.isConnected {
      connectSocket()
    }
    if lastSyncRequestedAt.map({ now.timeIntervalSince($0) >= Self.foregroundSyncCooldown }) ?? true {
      requestSync()
    }
    if lastRefreshedAt.map({ now.timeIntervalSince($0) >= Self.foregroundRefreshCooldown }) ?? true {
      Task { await refresh() }
    }
  }

  /// Called when the watch app enters `.background`: disconnects the idle realtime socket so its ping/reconnect loop
  /// does not drain battery while the screen is lowered.
  func enterBackground() {
    refreshSoon?.cancel()
    refreshSoon = nil
    if !callState.isLive && !callState.isWalkie {
      socket.disconnect()
    }
  }

  // MARK: - What the phone sends

  private func apply(_ payload: WatchSyncPayload) {
    if payload.signedOut == true {
      signOut()
      return
    }
    let before = (credentials, orgId)
    if let cookie = payload.cookie, !cookie.isEmpty {
      let server = payload.serverUrl ?? credentials?.serverUrl ?? serverUrl
      if !server.isEmpty, WatchKeychain.save(cookie: cookie, serverUrl: server) {
        credentials = WatchAuthCredentials(cookie: cookie, serverUrl: server)
      }
    } else if let server = payload.serverUrl, let current = credentials, current.serverUrl != server {
      // Another server with no cookie for it: the old one is no good there.
      WatchKeychain.clear()
      credentials = nil
    }
    var meta = currentMetadata()
    if let v = payload.serverUrl { meta.serverUrl = v }
    if let v = payload.orgId { meta.orgId = v }
    if let v = payload.orgName { meta.orgName = v }
    if let v = payload.brand { meta.brand = v }
    if let v = payload.userId { meta.userId = v }
    if let v = payload.userName { meta.userName = v }
    if let v = payload.locale { meta.locale = v }
    if let v = payload.defaultAgentId { meta.defaultAgentId = v }
    if let v = payload.defaultChannelId { meta.defaultChannelId = v }
    if let v = payload.liveVoiceEngine { meta.liveVoiceEngine = v }
    if let v = payload.liveVoiceAvailable { meta.liveVoiceAvailable = v }
    if let v = payload.voiceMessagesAllowed { meta.voiceMessagesAllowed = v }
    if let v = payload.approvalsOnWatch { meta.approvalsOnWatch = v }
    if let incoming = payload.agents { meta.agents = mergeAgents(incoming, into: agents) }
    if before.1 != (meta.orgId ?? "") {
      // Another workspace: nothing of the last one stays on screen.
      approvals = []
      questions = []
      activeRuns = []
      attentionItems = []
      sentToPhoneId = nil
      messagesByChannel = [:]
      streamingDraftByChannel = [:]
      if payload.agents == nil { meta.agents = [] }
    }
    applyMetadata(meta)
    meta.write()
    signedIn = credentials != nil && !orgId.isEmpty
    lastSyncRequestedAt = Date()
    writeSnapshot()
    guard signedIn else { return }
    if before.0 != credentials || before.1 != orgId {
      connectSocket()
    }
    scheduleRefresh(after: 0.2)
  }

  /// The phone's agents with what the server already told us about them (it knows more, and is read again next).
  private func mergeAgents(_ incoming: [WatchAgent], into current: [WatchAgent]) -> [WatchAgent] {
    let known = Dictionary(current.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
    return incoming.map { agent in
      guard let old = known[agent.id] else { return agent }
      var merged = agent
      if merged.dmChannelId == nil { merged.dmChannelId = old.dmChannelId }
      if merged.color.isEmpty { merged.color = old.color }
      if merged.statusLine == nil { merged.statusLine = old.statusLine }
      if merged.lastMessagePreview == nil { merged.lastMessagePreview = old.lastMessagePreview }
      if merged.status == "idle" { merged.status = old.status }
      return merged
    }
  }

  private func currentMetadata() -> WatchCachedMetadata {
    WatchCachedMetadata(
      serverUrl: serverUrl.isEmpty ? nil : serverUrl, orgId: orgId.isEmpty ? nil : orgId,
      orgName: orgName, brand: brand, userId: userId, userName: userName, locale: locale,
      defaultAgentId: defaultAgentId, defaultChannelId: defaultChannelId, liveVoiceEngine: liveVoiceEngine,
      liveVoiceAvailable: liveVoiceAvailable, voiceMessagesAllowed: voiceMessagesAllowed,
      approvalsOnWatch: approvalsOnWatch, agents: agents)
  }

  private func applyMetadata(_ meta: WatchCachedMetadata) {
    serverUrl = meta.serverUrl ?? serverUrl
    orgId = meta.orgId ?? ""
    orgName = meta.orgName ?? ""
    brand = (meta.brand?.isEmpty == false ? meta.brand : nil) ?? "DougBot"
    userId = meta.userId
    userName = meta.userName ?? ""
    if let v = meta.locale, !v.isEmpty { locale = v }
    defaultAgentId = meta.defaultAgentId
    defaultChannelId = meta.defaultChannelId
    liveVoiceEngine = meta.liveVoiceEngine
    liveVoiceAvailable = meta.liveVoiceAvailable
    voiceMessagesAllowed = meta.voiceMessagesAllowed
    approvalsOnWatch = meta.approvalsOnWatch
    agents = meta.agents ?? []
  }

  /// Signing out on the phone, or the server refusing the session, wipes the watch's copy (doug-0170 §2).
  private func signOut() {
    if callState.isLive { endCall() }
    if callState.isWalkie { cancelWalkie() }
    WatchKeychain.clear()
    WatchCachedMetadata.clear()
    credentials = nil
    socket.disconnect()
    refreshing?.cancel()
    refreshSoon?.cancel()
    lastRefreshedAt = nil
    lastSyncRequestedAt = nil
    setAudioLevel(0)
    signedIn = false
    orgId = ""
    orgName = ""
    userId = nil
    userName = ""
    agents = []
    approvals = []
    questions = []
    activeRuns = []
    attentionItems = []
    walkieQuestion = nil
    sentToPhoneId = nil
    messagesByChannel = [:]
    streamingDraftByChannel = [:]
    selectedAgentId = nil
    WatchAppGroup.defaults.removeObject(forKey: Self.selectedAgentKey)
    WatchWidgetSnapshot.signedOut.write()
    lastSnapshot = .signedOut
    WidgetCenter.shared.reloadAllTimelines()
  }

  private func refused() {
    signOut()
    lastError = words("Abra o DougBot no iPhone para entrar de novo.", "Open DougBot on your iPhone to sign in again.")
    bridge.requestSync()
  }

  // MARK: - Reading the server

  func refresh() async {
    if let refreshing {
      await refreshing.value
      return
    }
    let task = Task { await self.read() }
    refreshing = task
    await task.value
    refreshing = nil
  }

  private func read() async {
    guard let client else { return }
    let org = orgId
    isRefreshing = true
    defer { isRefreshing = false }
    // The last day of the person's work: what waits on them now, with its question.
    let since = Date().timeIntervalSince1970 - 24 * 3600
    let language = locale
    async let bootRead = client.fetchBoot(orgId: org)
    async let liveRead = client.fetchLiveActivityState(orgId: org, since: since, locale: language)
    async let waitingRead = client.fetchWaiting(orgId: org)
    do {
      let boot = try await bootRead
      guard org == orgId else { return }
      if !boot.failedParts.contains("agents") {
        agents = boot.agents.map { agent in
          var fresh = agent
          // A DM the phone opened that the server's list doesn't have yet.
          if fresh.dmChannelId == nil { fresh.dmChannelId = agents.first(where: { $0.id == agent.id })?.dmChannelId }
          return fresh
        }
      }
      if !boot.failedParts.contains("approvals") { approvals = boot.approvals }
      if !boot.failedParts.contains("working") { activeRuns = boot.activeRuns }
      lastError = nil
    } catch WatchAPIError.unauthorized {
      refused()
      return
    } catch {
      lastError = describe(error)
    }
    let live = try? await liveRead
    let waiting = try? await waitingRead
    guard org == orgId else { return }
    if let waiting {
      attentionItems = Self.attention(from: waiting)
    }
    if live != nil || waiting != nil {
      questions = await mergedQuestions(live: live.map(Self.questions(from:)), waiting: waiting, client: client)
      guard org == orgId else { return }
    }
    var meta = currentMetadata()
    meta.agents = agents
    meta.write()
    lastRefreshedAt = Date()
    subscribeVisible()
    writeSnapshot()
  }

  private static func questions(from live: WatchLiveStateResponse) -> [WatchQuestion] {
    guard let state = live.state, state.phase == "wait", !state.questionId.isEmpty else { return [] }
    let text = state.line.isEmpty ? state.detail : state.line
    return [
      WatchQuestion(
        id: state.questionId, agentId: state.agentId, channelId: state.channelId, text: text,
        choices: state.answers.isEmpty ? nil : state.answers, status: "open")
    ]
  }

  /// A sign-in in a browser first, then a password or code; the oldest first in each.
  private static func attention(from waiting: [WatchWaitingItem]) -> [WatchWaitingItem] {
    func rank(_ item: WatchWaitingItem) -> Int { item.kind == "browser_handoff" ? 0 : 1 }
    return waiting.filter(\.isAttentionOnPhone).sorted { a, b in
      if rank(a) != rank(b) { return rank(a) < rank(b) }
      return (a.since ?? .distantPast) < (b.since ?? .distantPast)
    }
  }

  /// The live activity's question first, then every other open question the waiting list names, read whole (its
  /// choices) when it can be, else as the list words it. With no live read, the questions kept are the ones still
  /// waiting.
  private func mergedQuestions(live: [WatchQuestion]?, waiting: [WatchWaitingItem]?, client: WatchAPIClient) async
    -> [WatchQuestion]
  {
    let asked = (waiting ?? []).filter { $0.kind == "agent_question" && $0.questionId?.isEmpty == false }
    let waitingIds = Set(asked.compactMap(\.questionId))
    var merged = live ?? questions.filter { waiting == nil || waitingIds.contains($0.id) }
    let known = Dictionary(questions.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
    let missing = asked.filter { item in !merged.contains(where: { $0.id == item.questionId }) }
    // A few at a time is all the wrist shows; a question already read keeps its choices without another read.
    let org = orgId
    let fetched = await withTaskGroup(of: (Int, WatchQuestion?).self) { group in
      for (index, item) in missing.prefix(6).enumerated() {
        guard let questionId = item.questionId else { continue }
        if known[questionId] != nil { continue }
        group.addTask { (index, try? await client.fetchQuestion(orgId: org, questionId: questionId)) }
      }
      var found: [Int: WatchQuestion] = [:]
      for await (index, question) in group { if let question { found[index] = question } }
      return found
    }
    for (index, item) in missing.prefix(6).enumerated() {
      guard let questionId = item.questionId else { continue }
      let question =
        fetched[index] ?? known[questionId]
        ?? WatchQuestion(
          id: questionId, agentId: item.agentId, channelId: item.channelId ?? "", text: item.question, choices: nil,
          status: "open")
      guard question.status == "open", !merged.contains(where: { $0.id == question.id }) else { continue }
      merged.append(question)
    }
    return merged
  }

  /// One read soon for many events at once.
  private func scheduleRefresh(after seconds: Double = 1) {
    refreshSoon?.cancel()
    refreshSoon = Task { [weak self] in
      try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
      guard !Task.isCancelled, let self else { return }
      await self.refresh()
    }
  }

  private func connectSocket() {
    guard let credentials, !orgId.isEmpty else { return }
    socket.connect(serverUrl: credentials.serverUrl, orgId: orgId, cookie: credentials.cookie)
    subscribeVisible()
  }

  /// The conversations the watch shows: the chosen agent's and the call's.
  private func subscribeVisible() {
    if let channel = selectedAgent?.dmChannelId { socket.subscribe(channelId: channel) }
    if let channel = callChannelId { socket.subscribe(channelId: channel) }
  }

  // MARK: - Agents and conversations

  func selectAgent(_ agentId: String) {
    guard agents.contains(where: { $0.id == agentId }) else { return }
    selectedAgentId = agentId
    WatchAppGroup.defaults.set(agentId, forKey: Self.selectedAgentKey)
    subscribeVisible()
    writeSnapshot()
  }

  func loadMessages(for agent: WatchAgent) async {
    guard let client else { return }
    do {
      let channelId = try await channel(for: agent)
      socket.subscribe(channelId: channelId)
      let list = try await client.fetchMessages(orgId: orgId, channelId: channelId)
      messagesByChannel[channelId] = list
      if let last = list.last(where: { $0.fromAgent }), let index = agents.firstIndex(where: { $0.id == agent.id }) {
        agents[index].lastMessagePreview = WatchAPIClient.preview(last.body)
        agents[index].unreadCount = 0
      }
    } catch WatchAPIError.unauthorized {
      refused()
    } catch {
      lastError = describe(error)
    }
  }

  func sendTextMessage(_ text: String, to agent: WatchAgent?) async {
    let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !body.isEmpty, let agent = agent ?? selectedAgent, let client else { return }
    do {
      let channelId = try await channel(for: agent)
      socket.subscribe(channelId: channelId)
      try await client.postMessage(orgId: orgId, channelId: channelId, body: body)
      haptic(.success)
      // The socket brings it; without one, it is read.
      if !socket.isConnected { await loadMessages(for: agent) }
    } catch WatchAPIError.unauthorized {
      refused()
    } catch {
      haptic(.failure)
      lastError = describe(error)
    }
  }

  /// The agent's DM, opened on the server the first time.
  private func channel(for agent: WatchAgent) async throws -> String {
    if let id = agents.first(where: { $0.id == agent.id })?.dmChannelId ?? agent.dmChannelId { return id }
    guard let client else { throw WatchAPIError.notSignedIn }
    let id = try await client.openDm(orgId: orgId, agentId: agent.id)
    if let index = agents.firstIndex(where: { $0.id == agent.id }) { agents[index].dmChannelId = id }
    return id
  }

  // MARK: - The call

  func startCall(agent: WatchAgent?) async {
    guard !callState.isLive, !callState.isWalkie, let agent = agent ?? selectedAgent, let client else { return }
    resetCall()
    callAgentId = agent.id
    if liveVoiceAvailable == false {
      // No live voice to give here: a voice message, or the iPhone.
      callState = .offerFallback
      return
    }
    callState = .connecting
    guard await microphoneAllowed() else {
      fallBack(words("Permita o microfone nos Ajustes do relógio.", "Allow the microphone in the watch's Settings."))
      return
    }
    do {
      let channelId = try await channel(for: agent)
      callChannelId = channelId
      socket.subscribe(channelId: channelId)
      guard callState == .connecting, callAgentId == agent.id else { return }
      let session = try await client.startLiveSession(
        orgId: orgId, kind: "agent", agentId: agent.id, channelId: channelId, messageId: nil,
        language: languageHint)
      guard callState == .connecting, callAgentId == agent.id else {
        // Ended while it opened.
        if case .relay(let relay) = session { await client.endLiveSession(orgId: orgId, sessionId: relay.id) }
        return
      }
      switch session {
      case .offer:
        callState = .offerFallback
      case .relay(let relay):
        callSessionId = relay.id
        try await voice.startRelaySession(
          serverUrl: client.serverUrl, path: relay.path, ticket: relay.ticket, sampleRate: relay.sampleRate,
          inputSampleRate: relay.inputSampleRate, cookie: client.cookie)
        guard callState == .connecting, callSessionId == relay.id else {
          voice.stop()
          await client.endLiveSession(orgId: orgId, sessionId: relay.id)
          return
        }
      }
    } catch is CancellationError {
      return
    } catch WatchAPIError.unauthorized {
      resetCall()
      refused()
    } catch let WatchAPIError.server(_, code, message) {
      // `live_voice.*_app`: the workspace's voice takes only WebRTC, which the watch doesn't carry.
      if code.hasPrefix("live_voice."), code.hasSuffix("_app") {
        callState = .offerFallback
      } else {
        fallBack(serverWords(code: code, message: message))
      }
    } catch {
      fallBack(describe(error))
    }
  }

  func endCall() {
    guard callState.isLive || callState == .offerFallback || isFailed else { return }
    let sessionId = callSessionId
    let org = orgId
    let wasLive = callState.isLive
    voice.stop()
    if let sessionId, let client {
      Task { await client.endLiveSession(orgId: org, sessionId: sessionId) }
    }
    resetCall()
    callState = .idle
    if wasLive { haptic(.stop) }
  }

  func toggleMute() {
    guard callState.isLive, !isListenSession, callState != .connecting else { return }
    isMuted.toggle()
    voice.setMuted(isMuted)
    callState = isMuted ? .muted : (isWorking ? .working : .listening)
    haptic(.click)
  }

  /// Stops the agent mid-sentence; the call goes on, listening.
  func hushAgent() {
    guard callState.isLive, callState != .connecting else { return }
    voice.hush()
    setAudioLevel(0)
    callState = isMuted ? .muted : .listening
    haptic(.click)
  }

  /// Ouvir: a message told in its agent's voice.
  func listenToMessage(_ message: WatchMessage, agent: WatchAgent?) async {
    guard !callState.isLive, !callState.isWalkie, let client else { return }
    let agentId = agent?.id ?? message.authorAgentId ?? selectedAgent?.id
    resetCall()
    isListenSession = true
    callAgentId = agentId
    callChannelId = message.channelId
    callState = .connecting
    do {
      let session = try await client.startLiveSession(
        orgId: orgId, kind: "listen", agentId: agentId, channelId: message.channelId, messageId: message.id,
        language: languageHint)
      guard callState == .connecting, isListenSession else {
        if case .relay(let relay) = session { await client.endLiveSession(orgId: orgId, sessionId: relay.id) }
        return
      }
      switch session {
      case .offer:
        resetCall()
        callState = .idle
        lastError = words("Ouça esta mensagem no iPhone.", "Listen to this message on your iPhone.")
      case .relay(let relay):
        callSessionId = relay.id
        try await voice.startListenSession(
          serverUrl: client.serverUrl, path: relay.path, ticket: relay.ticket, sampleRate: relay.sampleRate,
          cookie: client.cookie)
        guard callState == .connecting, isListenSession, callSessionId == relay.id else {
          voice.stop()
          await client.endLiveSession(orgId: orgId, sessionId: relay.id)
          return
        }
      }
    } catch is CancellationError {
      return
    } catch WatchAPIError.unauthorized {
      resetCall()
      refused()
    } catch let WatchAPIError.server(_, code, message) {
      resetCall()
      callState = .idle
      lastError = serverWords(code: code, message: message)
    } catch {
      resetCall()
      callState = .idle
      lastError = describe(error)
    }
  }

  /// Goes on with the call on the iPhone (doug-0170 §3).
  func handoffCallToPhone() {
    guard !orgId.isEmpty, let agentId = callAgentId ?? selectedAgent?.id else { return }
    if callState.isLive || callState == .offerFallback || isFailed { endCall() }
    bridge.requestPhoneCallHandoff(orgId: orgId, agentId: agentId)
    haptic(.directionUp)
  }

  private func voiceEvent(_ event: WatchVoiceEvent) {
    switch event {
    case .started:
      guard callState == .connecting else { return }
      callStartedAt = Date()
      callState = isListenSession ? .speaking : .listening
      if !isListenSession { haptic(.start) }
    case .agentDelta(let delta):
      append(delta, from: .agent)
      if callState.isLive, callState != .connecting { callState = .speaking }
    case .userDelta(let delta):
      append(delta, from: .me)
    case .delegation(_, let request):
      isWorking = true
      let text = request?.trimmingCharacters(in: .whitespacesAndNewlines)
      activeDelegationText = text?.isEmpty == false ? text : words("Trabalhando nisso", "Working on it")
      transcript.append(
        WatchTranscriptLine(who: .system, text: activeDelegationText ?? "", isDelegation: true))
      haptic(.directionDown)
    case .speechStarted:
      if callState.isLive, callState != .connecting { callState = isMuted ? .muted : .listening }
    case .outputDone:
      closeLine(of: .agent)
      if isListenSession { return }
      if callState.isLive, callState != .connecting {
        callState = isMuted ? .muted : (isWorking ? .working : .listening)
      }
    case .level(let value):
      setAudioLevel(value)
    case .clipLevel(let value):
      if callState == .walkieRecording { setAudioLevel(value) }
    case .closed:
      guard callState.isLive else { return }
      let sessionId = callSessionId
      let org = orgId
      if let sessionId, let client { Task { await client.endLiveSession(orgId: org, sessionId: sessionId) } }
      resetCall()
      callState = .idle
      haptic(.stop)
    case .failed(let reason):
      guard callState.isLive else { return }
      let sessionId = callSessionId
      let org = orgId
      if let sessionId, let client { Task { await client.endLiveSession(orgId: org, sessionId: sessionId) } }
      let listen = isListenSession
      let agentId = callAgentId
      resetCall()
      callAgentId = agentId
      haptic(.failure)
      if listen {
        callState = .idle
        lastError = voiceWords(reason)
      } else {
        callState = .failed(voiceWords(reason))
      }
    }
  }

  /// A piece of a line: joined to the speaker's open line, or a new one.
  private func append(_ delta: String, from who: WatchTranscriptLine.Speaker) {
    if let last = transcript.indices.last, transcript[last].who == who, !transcript[last].isDelegation,
      openLines.contains(transcript[last].id)
    {
      transcript[last].text += delta
      return
    }
    let line = WatchTranscriptLine(who: who, text: String(delta.drop { $0.isWhitespace }))
    transcript.append(line)
    openLines.insert(line.id)
    if transcript.count > 60 { transcript.removeFirst(transcript.count - 60) }
  }

  private var openLines: Set<String> = []

  private func closeLine(of who: WatchTranscriptLine.Speaker) {
    for line in transcript where line.who == who { openLines.remove(line.id) }
  }

  private var isFailed: Bool {
    if case .failed = callState { return true }
    return false
  }

  private func fallBack(_ message: String) {
    let agentId = callAgentId
    voice.stop()
    if let sessionId = callSessionId, let client {
      let org = orgId
      Task { await client.endLiveSession(orgId: org, sessionId: sessionId) }
    }
    resetCall()
    callAgentId = agentId
    callState = .failed(message)
    haptic(.failure)
  }

  private func resetCall() {
    callSessionId = nil
    callAgentId = nil
    callChannelId = nil
    callStartedAt = nil
    isMuted = false
    isWorking = false
    isListenSession = false
    activeDelegationText = nil
    transcript = []
    openLines = []
    callRunIds = []
    setAudioLevel(0)
    walkieQuestion = nil
  }

  // MARK: - Walkie-talkie

  func startWalkieRecording(agent: WatchAgent?) async {
    guard !callState.isLive, !callState.isWalkie, let agent = agent ?? selectedAgent, client != nil else { return }
    if voiceMessagesAllowed == false {
      lastError = words("Mensagens de voz estão desligadas neste espaço.", "Voice messages are off in this workspace.")
      return
    }
    guard await microphoneAllowed() else {
      lastError = words("Permita o microfone nos Ajustes do relógio.", "Allow the microphone in the watch's Settings.")
      return
    }
    do {
      let channelId = try await channel(for: agent)
      try await voice.startClipRecording()
      guard !callState.isLive, !callState.isWalkie else {
        voice.cancelClipRecording()
        return
      }
      isWorking = false
      walkieQuestion = nil
      callAgentId = agent.id
      callChannelId = channelId
      callStartedAt = Date()
      callState = .walkieRecording
      haptic(.start)
    } catch is CancellationError {
      return
    } catch WatchAPIError.unauthorized {
      refused()
    } catch {
      callState = .failed(describe(error))
      haptic(.failure)
    }
  }

  func stopAndSendWalkie() async {
    guard callState == .walkieRecording else { return }
    guard let clip = voice.stopClipRecording(), let channelId = callChannelId, let client else {
      // Too short to say anything.
      callState = .idle
      setAudioLevel(0)
      walkieQuestion = nil
      haptic(.retry)
      return
    }
    callState = .walkieSending
    setAudioLevel(0)
    haptic(.stop)
    defer { try? FileManager.default.removeItem(at: clip.url) }
    if let question = walkieQuestion {
      await sendWalkieAnswer(question, clip: clip, channelId: channelId, client: client)
      return
    }
    do {
      try await client.uploadVoiceClip(
        orgId: orgId, channelId: channelId, fileUrl: clip.url, durationMs: clip.durationMs,
        clientId: "watch-\(UUID().uuidString.lowercased())", language: languageHint)
      haptic(.success)
      let agentId = callAgentId
      callState = .idle
      callStartedAt = nil
      socket.subscribe(channelId: channelId)
      if !socket.isConnected, let agent = agents.first(where: { $0.id == agentId }) {
        await loadMessages(for: agent)
      }
    } catch WatchAPIError.unauthorized {
      callState = .idle
      refused()
    } catch {
      callState = .failed(describe(error))
      haptic(.failure)
    }
  }

  func cancelWalkie() {
    guard callState == .walkieRecording else { return }
    voice.cancelClipRecording()
    callState = .idle
    callStartedAt = nil
    setAudioLevel(0)
    walkieQuestion = nil
    haptic(.click)
  }

  /// Answers an agent's question by voice: recording starts at once, and the words answer it when sent.
  func startWalkieAnswer(for question: WatchQuestion) async {
    guard !callState.isLive, !callState.isWalkie, client != nil else { return }
    guard !question.channelId.isEmpty else {
      lastError = words("Responda esta pergunta no iPhone.", "Answer this question on your iPhone.")
      return
    }
    if voiceMessagesAllowed == false {
      lastError = words("Mensagens de voz estão desligadas neste espaço.", "Voice messages are off in this workspace.")
      return
    }
    guard await microphoneAllowed() else {
      lastError = words("Permita o microfone nos Ajustes do relógio.", "Allow the microphone in the watch's Settings.")
      return
    }
    do {
      try await voice.startClipRecording()
      guard !callState.isLive, !callState.isWalkie else {
        voice.cancelClipRecording()
        return
      }
      isWorking = false
      walkieQuestion = question
      callAgentId = question.agentId
      callChannelId = question.channelId
      callStartedAt = Date()
      callState = .walkieRecording
      haptic(.start)
    } catch is CancellationError {
      return
    } catch {
      callState = .failed(describe(error))
      haptic(.failure)
    }
  }

  /// The recording's words answer the question. Where the server can't make out words (no engine), the recording goes
  /// to the conversation as a voice message, which the agent reads as the answer; nothing heard answers nothing.
  private func sendWalkieAnswer(
    _ question: WatchQuestion, clip: (url: URL, durationMs: Int), channelId: String, client: WatchAPIClient
  ) async {
    let org = orgId
    var heard: String?
    do {
      heard = try await client.dictateVoiceClip(
        orgId: org, channelId: channelId, fileUrl: clip.url, durationMs: clip.durationMs, language: languageHint)
    } catch WatchAPIError.unauthorized {
      finishWalkieAnswer()
      refused()
      return
    } catch {
      heard = nil
    }
    do {
      if let said = heard?.trimmingCharacters(in: .whitespacesAndNewlines), !said.isEmpty {
        try await client.answerQuestion(orgId: org, questionId: question.id, choice: nil, text: said)
      } else if heard == nil {
        try await client.uploadVoiceClip(
          orgId: org, channelId: channelId, fileUrl: clip.url, durationMs: clip.durationMs,
          clientId: "watch-\(UUID().uuidString.lowercased())", language: languageHint)
      } else {
        finishWalkieAnswer()
        lastError = words("Não deu para ouvir nada. Tente de novo.", "Nothing was heard. Try again.")
        haptic(.retry)
        return
      }
    } catch WatchAPIError.unauthorized {
      finishWalkieAnswer()
      refused()
      return
    } catch {
      walkieQuestion = nil
      callState = .failed(describe(error))
      haptic(.failure)
      return
    }
    questions.removeAll { $0.id == question.id }
    finishWalkieAnswer()
    haptic(.success)
    writeSnapshot()
    scheduleRefresh()
  }

  private func finishWalkieAnswer() {
    walkieQuestion = nil
    callState = .idle
    callStartedAt = nil
    setAudioLevel(0)
  }

  // MARK: - Approvals and questions

  func approve(_ approval: WatchApproval) async {
    await decide(approval, approve: true, reason: nil)
  }

  func refuse(_ approval: WatchApproval, reason: String? = nil) async {
    await decide(approval, approve: false, reason: reason)
  }

  private func decide(_ approval: WatchApproval, approve: Bool, reason: String?) async {
    guard approvalsOnWatch != false else {
      lastError = words("Decida esta aprovação no iPhone.", "Decide this approval on your iPhone.")
      return
    }
    guard approval.canDecide, let client else { return }
    let before = approvals
    approvals.removeAll { $0.id == approval.id }
    writeSnapshot()
    do {
      try await client.decideApproval(orgId: orgId, approvalId: approval.id, approve: approve, reason: reason)
      haptic(approve ? .success : .click)
    } catch WatchAPIError.unauthorized {
      refused()
    } catch {
      approvals = before
      writeSnapshot()
      haptic(.failure)
      lastError = describe(error)
      scheduleRefresh()
    }
  }

  func answerQuestion(_ question: WatchQuestion, choice: String?, text: String?) async {
    guard let client else { return }
    let before = questions
    questions.removeAll { $0.id == question.id }
    do {
      try await client.answerQuestion(orgId: orgId, questionId: question.id, choice: choice, text: text)
      haptic(.success)
    } catch WatchAPIError.unauthorized {
      refused()
    } catch {
      questions = before
      haptic(.failure)
      lastError = describe(error)
    }
  }

  // MARK: - Tasks and the phone

  /// Stops a run; it leaves the list at once and comes back if the server refuses.
  func cancelRun(_ run: WatchActiveRun) async {
    guard let client else { return }
    let before = activeRuns
    activeRuns.removeAll { $0.id == run.id }
    updateAgentStatus(run.agentId)
    writeSnapshot()
    do {
      try await client.cancelRun(orgId: orgId, runId: run.id)
      haptic(.stop)
      writeSnapshot()
      scheduleRefresh(after: 0.5)
    } catch WatchAPIError.unauthorized {
      refused()
    } catch {
      activeRuns = before
      updateAgentStatus(run.agentId)
      writeSnapshot()
      haptic(.failure)
      lastError = describe(error)
    }
  }

  /// Opens on the phone what only it can do (a sign-in in a browser, a password or code).
  func openOnPhone(_ item: WatchWaitingItem) {
    guard !orgId.isEmpty else { return }
    bridge.requestOpenOnPhone(
      orgId: orgId, kind: item.kind, channelId: item.channelId, threadId: item.threadId, handoffId: item.handoffId,
      approvalId: item.approvalId)
    haptic(.directionUp)
    let id = item.id
    sentToPhoneId = id
    Task { [weak self] in
      try? await Task.sleep(nanoseconds: 2_500_000_000)
      guard let self, self.sentToPhoneId == id else { return }
      self.sentToPhoneId = nil
    }
  }

  // MARK: - Deep links

  func handleDeepLink(_ url: URL) {
    guard let link = WatchDeepLink.parse(url) else { return }
    activeDeepLink = link
    switch link {
    case .talk(let agentId):
      if let agentId { selectAgent(agentId) }
      // The Action Button and Siri open the app already talking (doug-0170 §4).
      if signedIn, !callState.isLive, !callState.isWalkie {
        Task { await self.startCall(agent: self.selectedAgent) }
      }
    case .walkie(let agentId):
      if let agentId { selectAgent(agentId) }
      if signedIn, !callState.isLive, !callState.isWalkie {
        Task { await self.startWalkieRecording(agent: self.selectedAgent) }
      }
    case .agent(let id):
      selectAgent(id)
    case .approvals, .operations:
      scheduleRefresh(after: 0)
    }
  }

  // MARK: - Realtime

  private func realtime(_ event: WatchRealtimeEvent) {
    switch event {
    case .ready:
      subscribeVisible()
      scheduleRefresh(after: 0.5)
    case .messageCreated(let channelId, let message):
      guard let message else {
        if let agent = agents.first(where: { $0.dmChannelId == channelId }), messagesByChannel[channelId] != nil {
          Task { await self.loadMessages(for: agent) }
        }
        return
      }
      if var list = messagesByChannel[channelId], !list.contains(where: { $0.id == message.id }) {
        list.append(message)
        messagesByChannel[channelId] = Array(list.suffix(30))
      }
      guard message.fromAgent else { return }
      streamingDraftByChannel[channelId] = nil
      if let index = agents.firstIndex(where: { $0.dmChannelId == channelId }) {
        agents[index].lastMessagePreview = WatchAPIClient.preview(message.body)
        if selectedAgent?.id != agents[index].id { agents[index].unreadCount += 1 }
      }
      if !callState.isLive { haptic(.notification) }
    case .agentDraft(let channelId, _, _, let text):
      streamingDraftByChannel[channelId] = text
    case .agentRun(let channelId, let agentId, let runId, let status):
      let open = ["queued", "running", "waiting_approval", "waiting_input"].contains(status)
      if open {
        let phase = WatchAPIClient.phase(ofRunStatus: status)
        if let index = activeRuns.firstIndex(where: { $0.id == runId }) {
          activeRuns[index].status = status
          activeRuns[index].phase = phase
        } else {
          activeRuns.append(
            WatchActiveRun(
              id: runId, agentId: agentId, agentName: agents.first(where: { $0.id == agentId })?.name ?? "",
              channelId: channelId, status: status, phase: phase, line: "", stepsDone: 0, stepsTotal: 0,
              since: Date()))
        }
        if isWorking, channelId == callChannelId { callRunIds.insert(runId) }
      } else {
        activeRuns.removeAll { $0.id == runId }
        streamingDraftByChannel[channelId] = nil
        if callRunIds.remove(runId) != nil, callRunIds.isEmpty, isWorking {
          // The work handed over mid-call is done.
          isWorking = false
          activeDelegationText = nil
          if callState == .working { callState = isMuted ? .muted : .listening }
        }
        if status == "failed", !callState.isLive { haptic(.failure) }
      }
      updateAgentStatus(agentId)
      writeSnapshot()
      if status == "waiting_input" || status == "waiting_approval" { scheduleRefresh() }
    case .approvalCreated:
      if !callState.isLive { haptic(.notification) }
      scheduleRefresh()
    case .approvalDecided(let id):
      if let id { approvals.removeAll { $0.id == id } }
      writeSnapshot()
      scheduleRefresh()
    case .agentStatus:
      scheduleRefresh(after: 2)
    case .disconnected:
      break
    }
  }

  private func updateAgentStatus(_ agentId: String) {
    guard let index = agents.firstIndex(where: { $0.id == agentId }) else { return }
    let mine = activeRuns.filter { $0.agentId == agentId }
    if mine.contains(where: { $0.phase == "wait" }) {
      agents[index].status = "waiting"
    } else if mine.contains(where: { $0.phase == "work" }) {
      agents[index].status = "working"
    } else if mine.contains(where: { $0.phase == "queued" }) {
      agents[index].status = "queued"
    } else {
      agents[index].status = "idle"
    }
  }

  // MARK: - Widgets

  /// The complications' snapshot (doug-0170 §4): rewritten, and the widgets told, only when it changed.
  private func writeSnapshot() {
    let snapshot: WatchWidgetSnapshot
    if !signedIn {
      snapshot = .signedOut
    } else {
      let agent = selectedAgent
      let runs = agent.map { a in activeRuns.filter { $0.agentId == a.id } } ?? []
      let lead = runs.first(where: { $0.phase == "wait" }) ?? runs.first(where: { $0.phase == "work" }) ?? runs.first
      let waiting = attentionCount
      snapshot = WatchWidgetSnapshot(
        updatedAt: Date(), signedIn: true, agentId: agent?.id ?? "", agentName: agent?.name ?? "",
        agentColor: agent?.color ?? "", phase: waiting > 0 ? "wait" : (lead?.phase ?? "idle"),
        // The agent's own status words, never a message's text.
        statusLine: agent?.statusLine ?? "", stepsDone: lead?.stepsDone ?? 0, stepsTotal: lead?.stepsTotal ?? 0,
        // Everything waiting on the person, not only approvals: the complication's badge is "needs you".
        pendingApprovals: waiting, activeRuns: activeRuns.count, orgName: orgName)
    }
    if let lastSnapshot, lastSnapshot.sameContent(as: snapshot) { return }
    snapshot.write()
    lastSnapshot = snapshot
    WidgetCenter.shared.reloadAllTimelines()
  }

  // MARK: - Helpers

  /// The app's language as the voice takes it (`pt`, `en`).
  private var languageHint: String? {
    let base = locale.split(whereSeparator: { $0 == "-" || $0 == "_" }).first.map(String.init)?.lowercased()
    return base?.isEmpty == false ? base : nil
  }

  private func microphoneAllowed() async -> Bool {
    switch AVAudioApplication.shared.recordPermission {
    case .granted: return true
    case .denied: return false
    default: return await AVAudioApplication.requestRecordPermission()
    }
  }

  private func haptic(_ kind: WKHapticType) {
    WKInterfaceDevice.current().play(kind)
  }

  private func describe(_ error: Error) -> String {
    if error is WatchVoiceEngine.VoiceError {
      return words("O microfone não abriu.", "The microphone didn't open.")
    }
    switch error as? WatchAPIError {
    case .server(_, let code, let message)?:
      return serverWords(code: code, message: message)
    case .transport?:
      return words("Sem conexão com o servidor.", "Can't reach the server.")
    case .notSignedIn?, .unauthorized?:
      return words("Abra o DougBot no iPhone para entrar.", "Open DougBot on your iPhone to sign in.")
    default:
      return words("Algo deu errado. Tente de novo.", "Something went wrong. Try again.")
    }
  }

  /// The server's stable codes the wrist can say; the rest in the server's own words.
  private func serverWords(code: String, message: String) -> String {
    if code.hasPrefix("live_voice.no_"), code.hasSuffix("_key") {
      return words("A voz ao vivo precisa de uma chave neste espaço.", "Live voice needs a key in this workspace.")
    }
    switch code {
    case "live_voice.no_credits":
      return words("Sem créditos para a voz ao vivo.", "No credits left for live voice.")
    case "live_voice.month_limit":
      return words("O limite do mês da voz ao vivo acabou.", "This month's live voice limit is used up.")
    case "rate_limited":
      return words("Muitas tentativas. Espere um minuto.", "Too many tries. Wait a minute.")
    default:
      return message.isEmpty ? words("Algo deu errado. Tente de novo.", "Something went wrong. Try again.") : message
    }
  }

  private func voiceWords(_ reason: String) -> String {
    switch reason {
    case "timeout", "connection":
      return words("A voz não respondeu. Tente de novo.", "The voice didn't answer. Try again.")
    case "connection_lost":
      return words("A ligação caiu.", "The call dropped.")
    case "audio":
      return words("O áudio do relógio parou.", "The watch's audio stopped.")
    default:
      return words("A ligação terminou.", "The call ended.")
    }
  }
}
