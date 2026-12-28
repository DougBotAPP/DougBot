import Foundation

/// The App Group the watch app shares with its widgets and the phone's app (docs/adr/doug-0170-apple-watch.md §1):
/// `group.<the phone app's bundle id>`. What lives here is what the widgets may read: the snapshot, the cached
/// metadata and the agents' faces. Never a cookie, a token or a message's text.
enum WatchAppGroup {
  /// `group.<app>`: the watch app's id is the app's plus `.watchkitapp`, its widgets' plus `.watchkitapp.widgets`.
  static let groupID: String? = {
    guard let id = Bundle.main.bundleIdentifier, !id.isEmpty else { return nil }
    var base = id
    if base.hasSuffix(".watchkitapp.widgets") {
      base = String(base.dropLast(".watchkitapp.widgets".count))
    } else if base.hasSuffix(".watchkitapp") {
      base = String(base.dropLast(".watchkitapp".count))
    }
    return "group.\(base)"
  }()

  nonisolated(unsafe) static let defaults: UserDefaults =
    groupID.flatMap { UserDefaults(suiteName: $0) } ?? .standard

  /// `watch-faces/` in the group's container, made the first time it is asked for.
  static let facesDirectory: URL? = {
    guard let groupID,
      let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: groupID)
    else { return nil }
    let folder = container.appendingPathComponent("watch-faces", isDirectory: true)
    if !FileManager.default.fileExists(atPath: folder.path) {
      try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    }
    return folder
  }()

  static let widgetSnapshotKey = "doug.watch.snapshot"
  /// What the app shows before the network answers. Never a cookie: that lives in `WatchKeychain` alone.
  static let cachedMetadataKey = "doug.watch.metadata.v1"

  /// An agent's id as a file name: letters, digits and dashes only, lowercased.
  static func safeId(_ id: String) -> String {
    if id.utf8.allSatisfy({ ($0 >= 97 && $0 <= 122) || ($0 >= 48 && $0 <= 57) || $0 == 45 }) { return id }
    var bytes: [UInt8] = []
    bytes.reserveCapacity(id.utf8.count)
    for b in id.utf8 {
      if (b >= 97 && b <= 122) || (b >= 48 && b <= 57) || b == 45 {
        bytes.append(b)
      } else if b >= 65 && b <= 90 {
        bytes.append(b + 32)
      } else if b >= 128 {
        return id.filter { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }.lowercased()
      }
    }
    return String(decoding: bytes, as: UTF8.self)
  }

  /// `watch-faces/<agentId>.png`, whether or not it exists yet.
  static func faceFile(for agentId: String) -> URL? {
    let safe = safeId(agentId)
    guard !safe.isEmpty, let folder = facesDirectory else { return nil }
    return folder.appendingPathComponent("\(safe).png")
  }
}

/// What the complications and the Smart Stack draw (doug-0170 §4): counts, names and states, never a message's text,
/// a cookie or a token.
struct WatchWidgetSnapshot: Codable, Sendable, Equatable {
  var updatedAt: Date
  var signedIn: Bool
  var agentId: String
  var agentName: String
  var agentColor: String
  /// `idle`, `work`, `wait`, `queued`, `done` or `failed`.
  var phase: String
  var statusLine: String
  var stepsDone: Int
  var stepsTotal: Int
  var pendingApprovals: Int
  var activeRuns: Int
  var orgName: String

  static let signedOut = WatchWidgetSnapshot(
    updatedAt: Date(), signedIn: false, agentId: "", agentName: "", agentColor: "", phase: "idle", statusLine: "",
    stepsDone: 0, stepsTotal: 0, pendingApprovals: 0, activeRuns: 0, orgName: "")

  /// The same snapshot but for when it was written.
  func sameContent(as other: WatchWidgetSnapshot) -> Bool {
    signedIn == other.signedIn
      && stepsDone == other.stepsDone
      && stepsTotal == other.stepsTotal
      && pendingApprovals == other.pendingApprovals
      && activeRuns == other.activeRuns
      && phase == other.phase
      && agentId == other.agentId
      && agentName == other.agentName
      && agentColor == other.agentColor
      && statusLine == other.statusLine
      && orgName == other.orgName
  }

  static func read() -> WatchWidgetSnapshot? {
    guard let data = WatchAppGroup.defaults.data(forKey: WatchAppGroup.widgetSnapshotKey) else { return nil }
    return try? JSONDecoder().decode(WatchWidgetSnapshot.self, from: data)
  }

  func write() {
    guard let data = try? JSONEncoder().encode(self) else { return }
    WatchAppGroup.defaults.set(data, forKey: WatchAppGroup.widgetSnapshotKey)
  }
}

/// What the phone sends over WatchConnectivity (doug-0170 §2). Every field is optional: a message says only what
/// changed. `signedOut` wipes the watch's copy; `cookie` goes to the keychain and nowhere else.
struct WatchSyncPayload: Codable, Sendable {
  var signedOut: Bool?
  var serverUrl: String?
  var orgId: String?
  var orgName: String?
  var brand: String?
  var userId: String?
  var userName: String?
  var locale: String?
  var cookie: String?
  var defaultAgentId: String?
  var defaultChannelId: String?
  var liveVoiceEngine: String?
  var liveVoiceAvailable: Bool?
  var voiceMessagesAllowed: Bool?
  var approvalsOnWatch: Bool?
  var agents: [WatchAgent]?
}

struct WatchAgent: Codable, Identifiable, Hashable, Sendable {
  var id: String
  var name: String
  var handle: String
  var role: String
  /// `#rrggbb`.
  var color: String
  var dmChannelId: String?
  var isRightHand: Bool
  /// `idle`, `working`, `waiting` or `queued`.
  var status: String
  var statusLine: String?
  var unreadCount: Int
  var lastMessagePreview: String?

  init(
    id: String, name: String, handle: String, role: String, color: String, dmChannelId: String? = nil,
    isRightHand: Bool = false, status: String = "idle", statusLine: String? = nil, unreadCount: Int = 0,
    lastMessagePreview: String? = nil
  ) {
    self.id = id
    self.name = name
    self.handle = handle
    self.role = role
    self.color = color
    self.dmChannelId = dmChannelId
    self.isRightHand = isRightHand
    self.status = status
    self.statusLine = statusLine
    self.unreadCount = unreadCount
    self.lastMessagePreview = lastMessagePreview
  }

  private enum CodingKeys: String, CodingKey {
    case id, name, handle, role, color, dmChannelId, isRightHand, status, statusLine, unreadCount, lastMessagePreview
  }

  /// Lenient: the phone may leave out what it doesn't know; the server's read fills it in.
  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id)
    name = (try? c.decodeIfPresent(String.self, forKey: .name)) ?? ""
    handle = (try? c.decodeIfPresent(String.self, forKey: .handle)) ?? ""
    role = (try? c.decodeIfPresent(String.self, forKey: .role)) ?? ""
    color = (try? c.decodeIfPresent(String.self, forKey: .color)) ?? ""
    dmChannelId = (try? c.decodeIfPresent(String.self, forKey: .dmChannelId))
    isRightHand = (try? c.decodeIfPresent(Bool.self, forKey: .isRightHand)) ?? false
    status = (try? c.decodeIfPresent(String.self, forKey: .status)) ?? "idle"
    statusLine = (try? c.decodeIfPresent(String.self, forKey: .statusLine))
    unreadCount = (try? c.decodeIfPresent(Int.self, forKey: .unreadCount)) ?? 0
    lastMessagePreview = (try? c.decodeIfPresent(String.self, forKey: .lastMessagePreview))
  }

  var initial: String { name.first.map { String($0).uppercased() } ?? "?" }
}

struct WatchApproval: Codable, Identifiable, Hashable, Sendable {
  var id: String
  var agentId: String
  var channelId: String
  var title: String
  var detail: String
  var why: String?
  var connector: String?
  /// `pending`, `approved`, `refused`, `expired` or `canceled`.
  var status: String
  var canDecide: Bool
  /// Plain enough to approve with others in one tap (the server alone decides it).
  var routine: Bool
  var createdAt: String
}

/// A question an agent asked (`ask_user`), as the activity's state names it.
struct WatchQuestion: Codable, Identifiable, Hashable, Sendable {
  var id: String
  var agentId: String
  var channelId: String
  var text: String
  var choices: [String]?
  /// `open` or `answered`.
  var status: String
}

/// One step of a run's plan, in the agent's own words (`work.steps` of `GET …/boot`'s `working`).
struct WatchRunStep: Codable, Identifiable, Hashable, Sendable {
  var id: String
  var text: String
  /// `todo`, `doing` or `done`.
  var state: String
  var detail: String?

  init(id: String, text: String, state: String, detail: String? = nil) {
    self.id = id.isEmpty ? text : id
    self.text = text
    self.state = state
    self.detail = detail
  }

  /// The server's steps carry no id: their place and words make one that stays while the plan does.
  init(index: Int, text: String, state: String, detail: String?) {
    self.init(id: "\(index):\(text)", text: text, state: state, detail: detail)
  }
}

struct WatchActiveRun: Codable, Identifiable, Hashable, Sendable {
  var id: String
  var agentId: String
  var agentName: String
  var channelId: String
  /// The server's: `queued`, `running`, `waiting_approval` or `waiting_input`.
  var status: String
  /// As the activity says it: `queued`, `work` or `wait`.
  var phase: String
  var line: String
  var stepsDone: Int
  var stepsTotal: Int
  var since: Date?
  /// The plan's steps, when the run has one.
  var steps: [WatchRunStep] = []
  /// The conversation's name; nil in a DM.
  var channelName: String? = nil

  /// The step under way, else the last one done.
  var currentStep: WatchRunStep? {
    steps.first(where: { $0.state == "doing" }) ?? steps.last(where: { $0.state == "done" })
  }
}

/// One thing waiting on the person (`GET …/waiting`, ADR 0172): a question, an approval, a sign-in in a browser, a
/// secret to give.
struct WatchWaitingItem: Codable, Identifiable, Hashable, Sendable {
  /// Its inbox row.
  var id: String
  /// The inbox's kind: `agent_question`, `approval`, `browser_handoff`, `secret_request`…
  var kind: String
  /// The agent that asks; empty when a person or nobody does.
  var agentId: String
  var question: String
  var detail: String?
  var channelId: String?
  var threadId: String?
  var handoffId: String?
  var approvalId: String?
  var questionId: String?
  var since: Date?

  /// Done only on the phone: a sign-in in a browser, or a password or code typed there.
  var isAttentionOnPhone: Bool { kind == "browser_handoff" || kind == "secret_request" }
}

struct WatchMessage: Codable, Identifiable, Hashable, Sendable {
  var id: String
  var channelId: String
  /// `person`, `agent` or `app`.
  var authorType: String
  var authorAgentId: String?
  var authorUserId: String?
  var body: String
  var createdAt: String
  var isStreaming: Bool

  var fromAgent: Bool { authorType == "agent" }
}

/// One line of a call's live transcript.
struct WatchTranscriptLine: Identifiable, Hashable, Sendable {
  enum Speaker: String, Sendable {
    case me, agent, system
  }

  var id: String
  var who: Speaker
  var text: String
  var timestamp: Date
  /// Work handed to the agent mid-call: it goes on after the call ends.
  var isDelegation: Bool

  init(id: String = UUID().uuidString, who: Speaker, text: String, timestamp: Date = Date(), isDelegation: Bool = false)
  {
    self.id = id
    self.who = who
    self.text = text
    self.timestamp = timestamp
    self.isDelegation = isDelegation
  }
}

enum WatchCallState: Equatable, Sendable {
  case idle
  case connecting
  case listening
  case speaking
  case working
  case muted
  case walkieRecording
  case walkieSending
  /// No live voice to give here: a voice message, or the iPhone.
  case offerFallback
  case failed(String)

  /// A live call is open (or opening).
  var isLive: Bool {
    switch self {
    case .connecting, .listening, .speaking, .working, .muted: return true
    default: return false
    }
  }

  var isWalkie: Bool { self == .walkieRecording || self == .walkieSending }
}

/// `dougbot-watch://talk?agent=…`, `dougbot-watch://walkie?agent=…`, `dougbot-watch://approvals`,
/// `dougbot-watch://agent/<id>`, `dougbot-watch://operations`.
enum WatchDeepLink: Equatable, Identifiable, Sendable {
  case talk(agentId: String?)
  case walkie(agentId: String?)
  case approvals
  case agent(id: String)
  /// What waits on the person and what runs now.
  case operations

  static let scheme = "dougbot-watch"

  var id: String {
    switch self {
    case .talk(let agentId): return "talk:\(agentId ?? "")"
    case .walkie(let agentId): return "walkie:\(agentId ?? "")"
    case .approvals: return "approvals"
    case .agent(let id): return "agent:\(id)"
    case .operations: return "operations"
    }
  }

  static func parse(_ url: URL) -> WatchDeepLink? {
    guard url.scheme?.lowercased() == scheme, let host = url.host?.lowercased() else { return nil }
    let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
    let agentParam = query.first(where: { $0.name == "agent" })?.value.map(WatchAppGroup.safeId)
    let agent = agentParam?.isEmpty == false ? agentParam : nil
    switch host {
    case "talk": return .talk(agentId: agent)
    case "walkie": return .walkie(agentId: agent)
    case "approvals": return .approvals
    case "operations": return .operations
    case "agent":
      let id = WatchAppGroup.safeId(url.pathComponents.first(where: { $0 != "/" }) ?? "")
      return id.isEmpty ? nil : .agent(id: id)
    default: return nil
    }
  }
}

/// What the app needs to wake at once, before the network answers. Never a cookie: `WatchKeychain` holds that, and
/// never a message's text (`lastMessagePreview` is left out when it is written).
struct WatchCachedMetadata: Codable, Sendable {
  var serverUrl: String?
  var orgId: String?
  var orgName: String?
  var brand: String?
  var userId: String?
  var userName: String?
  var locale: String?
  var defaultAgentId: String?
  var defaultChannelId: String?
  var liveVoiceEngine: String?
  var liveVoiceAvailable: Bool?
  var voiceMessagesAllowed: Bool?
  var approvalsOnWatch: Bool?
  var agents: [WatchAgent]?

  private final class WriteCache: @unchecked Sendable {
    private let lock = NSLock()
    private var lastWrittenData: Data?

    func shouldWrite(_ data: Data) -> Bool {
      lock.lock()
      defer { lock.unlock() }
      if lastWrittenData == data { return false }
      lastWrittenData = data
      return true
    }

    func record(_ data: Data) {
      lock.lock()
      lastWrittenData = data
      lock.unlock()
    }

    func clear() {
      lock.lock()
      lastWrittenData = nil
      lock.unlock()
    }
  }

  private static let writeCache = WriteCache()

  static func read() -> WatchCachedMetadata? {
    guard let data = WatchAppGroup.defaults.data(forKey: WatchAppGroup.cachedMetadataKey) else { return nil }
    writeCache.record(data)
    return try? JSONDecoder().decode(WatchCachedMetadata.self, from: data)
  }

  func write() {
    var copy = self
    copy.agents = agents?.map { agent in
      var a = agent
      a.lastMessagePreview = nil
      return a
    }
    guard let data = try? JSONEncoder().encode(copy) else { return }
    guard Self.writeCache.shouldWrite(data) else { return }
    WatchAppGroup.defaults.set(data, forKey: WatchAppGroup.cachedMetadataKey)
  }

  static func clear() {
    writeCache.clear()
    WatchAppGroup.defaults.removeObject(forKey: WatchAppGroup.cachedMetadataKey)
  }
}

/// An agent color the server names, as the hex the faces are drawn on (`AGENT_GRADIENTS` in packages/ui, its deeper
/// stop); a custom color passes through.
enum WatchAgentColor {
  static func hex(_ value: String?) -> String {
    guard let value, !value.isEmpty else { return "#9CFA05" }
    if value.hasPrefix("#") { return value }
    switch value {
    case "sky": return "#0063d1"
    case "indigo": return "#3f4fd6"
    case "violet": return "#6e45d1"
    case "rose": return "#c9406a"
    case "amber": return "#c07d0b"
    case "green": return "#1f8a4c"
    case "teal": return "#0f8f86"
    case "graphite": return "#4a4a47"
    default: return "#9CFA05"
    }
  }
}
