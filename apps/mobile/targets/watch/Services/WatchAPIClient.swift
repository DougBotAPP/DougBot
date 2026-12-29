import Foundation

/// Why a call to the server failed. `server` carries the API's stable code (`live_voice.no_credits`…) and its English
/// fallback; `unauthorized` means the session is gone and the watch's copy is wiped (doug-0170 §2).
enum WatchAPIError: Error, Sendable, Equatable {
  case notSignedIn
  case badURL
  case unauthorized
  case server(status: Int, code: String, message: String)
  case decoding
  case transport(String)

  var code: String? {
    if case .server(_, let code, _) = self { return code }
    return nil
  }
}

/// What a workspace's first screen needs on the wrist, from one `…/boot` read. Each part may have failed alone:
/// `failedParts` names them, and what they fill keeps what it had.
struct WatchBootResult: Sendable {
  var agents: [WatchAgent]
  var approvals: [WatchApproval]
  var activeRuns: [WatchActiveRun]
  var failedParts: [String]
}

/// `GET …/live-activities/state`: the person's work as the lock screen's activity shows it.
struct WatchLiveState: Sendable, Equatable {
  var phase: String
  var agentId: String
  var agentName: String
  var color: String
  var line: String
  var detail: String
  var stepsDone: Int
  var steps: Int
  var stepLine: String
  var open: Int
  var answers: [String]
  var questionId: String
  var channelId: String
}

struct WatchLiveStateResponse: Sendable {
  var state: WatchLiveState?
  var ended: Bool
}

/// A voice session the server opened (`POST …/live-voice/sessions`).
enum WatchLiveSessionStart: Sendable, Equatable {
  struct Relay: Sendable, Equatable {
    var id: String
    var ticket: String
    var path: String
    var engine: String?
    var sampleRate: Int
    var inputSampleRate: Int?
    var voice: String
    var maxSeconds: Int
    var minSeconds: Int
  }

  /// The relay socket: PCM16 both ways.
  case relay(Relay)
  /// The workspace's voice takes only WebRTC: no live call from the wrist (doug-0170 §3).
  case offer
}

/// Lock-protected ETag cache for `…/boot` responses so unchanged polls return `304 Not Modified` without re-parsing JSON.
private final class WatchBootETagCache: @unchecked Sendable {
  private let lock = NSLock()
  private var entries: [String: (etag: String, result: WatchBootResult)] = [:]

  func entry(for key: String) -> (etag: String, result: WatchBootResult)? {
    lock.lock()
    defer { lock.unlock() }
    return entries[key]
  }

  func store(_ etag: String, result: WatchBootResult, for key: String) {
    lock.lock()
    defer { lock.unlock() }
    if entries.count >= 8, entries[key] == nil { entries.removeAll() }
    entries[key] = (etag, result)
  }

  func remove(for key: String) {
    lock.lock()
    defer { lock.unlock() }
    entries.removeValue(forKey: key)
  }
}

/// The app API as the phone calls it (`X-DougBot-Client: mobile`, the session cookie, no `Origin`): the server's
/// origin check lets an app session through on exactly that (`requestOriginAllowed`).
struct WatchAPIClient: Sendable {
  /// Dedicated URLSession with no disk/memory URLCache so authenticated responses stay out of CFURLCache on disk.
  static let session: URLSession = {
    let config = URLSessionConfiguration.default
    config.urlCache = nil
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    config.httpShouldSetCookies = false
    return URLSession(configuration: config)
  }()

  private static let bootCache = WatchBootETagCache()

  let serverUrl: String
  let cookie: String
  let locale: String

  init(serverUrl: String, cookie: String, locale: String) {
    self.serverUrl = serverUrl.hasSuffix("/") ? String(serverUrl.dropLast()) : serverUrl
    self.cookie = cookie
    self.locale = locale
  }

  init(credentials: WatchAuthCredentials, locale: String) {
    self.init(serverUrl: credentials.serverUrl, cookie: credentials.cookie, locale: locale)
  }

  // MARK: - Reads

  func fetchBoot(orgId: String) async throws -> WatchBootResult {
    let cacheKey = "\(serverUrl)|\(orgId)|\(locale)|\(cookie)"
    let cached = Self.bootCache.entry(for: cacheKey)
    var req = try self.request(
      "GET", "/organizations/\(seg(orgId))/boot", query: [("parts", "agents,dms,agentStatus,working,approvals")])
    if let cached { req.setValue(cached.etag, forHTTPHeaderField: "If-None-Match") }
    let data: Data
    let response: URLResponse
    do {
      (data, response) = try await Self.session.data(for: req)
    } catch {
      throw WatchAPIError.transport(error.localizedDescription)
    }
    guard let http = response as? HTTPURLResponse else { throw WatchAPIError.transport("no response") }
    if http.statusCode == 304, let cached { return cached.result }
    if http.statusCode == 401 {
      Self.bootCache.remove(for: cacheKey)
      throw WatchAPIError.unauthorized
    }
    let bodyData = try validateResponse(data: data, http: http)
    guard !bodyData.isEmpty,
      let json = try? JSONSerialization.jsonObject(with: bodyData) as? [String: Any]
    else { throw WatchAPIError.decoding }
    let parts = json["parts"] as? [String: Any] ?? [:]
    var failed: [String] = []
    func body(_ name: String) -> [String: Any]? {
      guard let part = parts[name] as? [String: Any], let status = part["status"] as? Int, (200..<300).contains(status),
        let body = part["body"] as? [String: Any]
      else {
        failed.append(name)
        return nil
      }
      return body
    }
    let agentsBody = body("agents")
    let dmsBody = body("dms")
    let statusBody = body("agentStatus")
    let workingBody = body("working")
    let approvalsBody = body("approvals")

    // Each agent's DM: its channel, unread count and last line.
    var dms: [String: (channelId: String, unread: Int, last: String?)] = [:]
    for dm in dmsBody?["dms"] as? [[String: Any]] ?? [] {
      guard let with = dm["with"] as? [String: Any], with["type"] as? String == "agent", let id = with["id"] as? String,
        let channelId = dm["channelId"] as? String
      else { continue }
      let last = (dm["lastMessage"] as? [String: Any])?["body"] as? String
      dms[id] = (channelId, int(dm["unread"]), last.map(Self.preview))
    }

    // What each agent says it is doing.
    var lines: [String: String] = [:]
    for entry in statusBody?["agents"] as? [[String: Any]] ?? [] {
      guard let id = entry["agentId"] as? String, let status = entry["status"] as? [String: Any] else { continue }
      let text = (status["text"] as? String) ?? (status["subject"] as? String)
      if let text, !text.isEmpty { lines[id] = text }
    }

    var agents: [WatchAgent] = []
    for raw in agentsBody?["agents"] as? [[String: Any]] ?? [] {
      guard let id = raw["id"] as? String, let name = raw["name"] as? String else { continue }
      // One the person can't talk to has nothing to offer on the wrist.
      if raw["canTalk"] as? Bool == false { continue }
      let appearance = raw["appearance"] as? [String: Any]
      let dm = dms[id]
      agents.append(
        WatchAgent(
          id: id, name: name, handle: raw["handle"] as? String ?? "", role: raw["role"] as? String ?? "",
          color: WatchAgentColor.hex(appearance?["color"] as? String), dmChannelId: dm?.channelId,
          isRightHand: raw["builtin"] as? String == "right_hand", status: "idle", statusLine: lines[id],
          unreadCount: dm?.unread ?? 0, lastMessagePreview: dm?.last))
    }
    let names = Dictionary(agents.map { ($0.id, $0.name) }, uniquingKeysWith: { a, _ in a })

    var runs: [WatchActiveRun] = []
    for run in workingBody?["runs"] as? [[String: Any]] ?? [] {
      guard let id = run["runId"] as? String, let agentId = run["agentId"] as? String,
        let channelId = run["channelId"] as? String, let status = run["status"] as? String
      else { continue }
      if run["background"] as? Bool == true, run["work"] == nil || run["work"] is NSNull { continue }
      let work = run["work"] as? [String: Any]
      let plan = work?["plan"] as? [String: Any]
      let since = (work?["since"] as? String) ?? (run["startedAt"] as? String) ?? (run["createdAt"] as? String)
      let steps = (work?["steps"] as? [[String: Any]] ?? []).enumerated().compactMap { index, raw -> WatchRunStep? in
        guard let text = raw["text"] as? String, !text.isEmpty else { return nil }
        let detail = (raw["detail"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let state = raw["state"] as? String ?? "todo"
        if let given = raw["id"] as? String, !given.isEmpty {
          return WatchRunStep(id: given, text: text, state: state, detail: detail)
        }
        return WatchRunStep(index: index, text: text, state: state, detail: detail)
      }
      runs.append(
        WatchActiveRun(
          id: id, agentId: agentId, agentName: names[agentId] ?? "", channelId: channelId, status: status,
          phase: Self.phase(ofRunStatus: status),
          line: (work?["title"] as? String) ?? (run["label"] as? String) ?? "",
          stepsDone: int(plan?["done"]), stepsTotal: int(plan?["total"]), since: since.flatMap(Self.date),
          steps: steps, channelName: (run["channelName"] as? String).flatMap { $0.isEmpty ? nil : $0 }))
    }

    // Where each agent's work is, from its runs: waiting on someone first, then working, then in line.
    for index in agents.indices {
      let mine = runs.filter { $0.agentId == agents[index].id }
      if mine.contains(where: { $0.phase == "wait" }) {
        agents[index].status = "waiting"
      } else if mine.contains(where: { $0.phase == "work" }) {
        agents[index].status = "working"
      } else if mine.contains(where: { $0.phase == "queued" }) {
        agents[index].status = "queued"
      }
    }
    // The right hand first, as the phone lists it.
    agents.sort { a, b in a.isRightHand && !b.isRightHand }

    var approvals: [WatchApproval] = []
    for raw in approvalsBody?["approvals"] as? [[String: Any]] ?? [] {
      guard let id = raw["id"] as? String, raw["status"] as? String == "pending" else { continue }
      approvals.append(
        WatchApproval(
          id: id, agentId: raw["agentId"] as? String ?? "", channelId: raw["channelId"] as? String ?? "",
          title: raw["title"] as? String ?? "", detail: raw["detail"] as? String ?? "", why: raw["why"] as? String,
          connector: raw["connector"] as? String, status: "pending", canDecide: raw["canDecide"] as? Bool ?? false,
          routine: raw["routine"] as? Bool ?? false, createdAt: raw["createdAt"] as? String ?? ""))
    }
    approvals.sort { $0.createdAt > $1.createdAt }

    let result = WatchBootResult(agents: agents, approvals: approvals, activeRuns: runs, failedParts: failed)
    if let etag = http.value(forHTTPHeaderField: "ETag"), !etag.isEmpty {
      Self.bootCache.store(etag, result: result, for: cacheKey)
    }
    return result
  }

  /// `since`: seconds since 1970, where the activity starts following the person's work.
  func fetchLiveActivityState(orgId: String, since: Double, locale: String) async throws -> WatchLiveStateResponse? {
    let json = try await object(
      "GET", "/organizations/\(seg(orgId))/live-activities/state",
      query: [("since", String(max(1, Int(since)))), ("locale", locale.isEmpty ? "en" : locale)])
    let ended = json["ended"] as? Bool ?? true
    guard let s = json["state"] as? [String: Any] else { return WatchLiveStateResponse(state: nil, ended: ended) }
    let state = WatchLiveState(
      phase: s["phase"] as? String ?? "idle", agentId: s["agentId"] as? String ?? "",
      agentName: s["agentName"] as? String ?? "", color: s["color"] as? String ?? "", line: s["line"] as? String ?? "",
      detail: s["detail"] as? String ?? "", stepsDone: int(s["stepsDone"]), steps: int(s["steps"]),
      stepLine: s["stepLine"] as? String ?? "", open: int(s["open"]), answers: s["answers"] as? [String] ?? [],
      questionId: s["questionId"] as? String ?? "", channelId: s["channelId"] as? String ?? "")
    return WatchLiveStateResponse(state: state, ended: ended)
  }

  /// `GET …/waiting` (ADR 0172): what waits on the person, oldest first.
  func fetchWaiting(orgId: String) async throws -> [WatchWaitingItem] {
    let json = try await object("GET", "/organizations/\(seg(orgId))/waiting")
    return (json["items"] as? [[String: Any]] ?? []).compactMap { raw in
      guard let id = raw["id"] as? String, let kind = raw["kind"] as? String else { return nil }
      let asker = raw["asker"] as? [String: Any]
      let source = raw["source"] as? [String: Any] ?? [:]
      func text(_ key: String) -> String? {
        (source[key] as? String).flatMap { $0.isEmpty ? nil : $0 }
      }
      return WatchWaitingItem(
        id: id, kind: kind,
        agentId: asker?["type"] as? String == "agent" ? (asker?["id"] as? String ?? "") : "",
        question: raw["question"] as? String ?? "",
        detail: (raw["detail"] as? String).flatMap { $0.isEmpty ? nil : $0 },
        channelId: text("channelId"), threadId: text("threadId"), handoffId: text("handoffId"),
        approvalId: text("approvalId"), questionId: text("questionId"),
        since: (raw["since"] as? String).flatMap(Self.date))
    }
  }

  /// `GET …/questions/{id}`: a question an agent asked, with its choices. Nil when the answer has no id.
  func fetchQuestion(orgId: String, questionId: String) async throws -> WatchQuestion? {
    let json = try await object("GET", "/organizations/\(seg(orgId))/questions/\(seg(questionId))")
    guard let id = json["id"] as? String else { return nil }
    let choices = (json["choices"] as? [String]).flatMap { $0.isEmpty ? nil : $0 }
    return WatchQuestion(
      id: id, agentId: json["agentId"] as? String ?? "", channelId: json["channelId"] as? String ?? "",
      text: json["text"] as? String ?? "", choices: choices, status: json["status"] as? String ?? "open")
  }

  func openDm(orgId: String, agentId: String) async throws -> String {
    let json = try await object("POST", "/organizations/\(seg(orgId))/dms", body: ["agentId": agentId])
    guard let channelId = json["channelId"] as? String, !channelId.isEmpty else { throw WatchAPIError.decoding }
    return channelId
  }

  /// The latest messages of a conversation, oldest first.
  func fetchMessages(orgId: String, channelId: String, limit: Int = 12) async throws -> [WatchMessage] {
    let json = try await object(
      "GET", "/organizations/\(seg(orgId))/channels/\(seg(channelId))/messages",
      query: [("limit", String(min(max(limit, 1), 200)))])
    let list = (json["messages"] as? [[String: Any]] ?? []).compactMap(Self.message)
    return list.sorted { ($0.createdAt, $0.id) < ($1.createdAt, $1.id) }
  }

  // MARK: - Writes

  func postMessage(orgId: String, channelId: String, body: String) async throws {
    _ = try await send(
      "POST", "/organizations/\(seg(orgId))/channels/\(seg(channelId))/messages",
      json: ["body": body, "clientId": "watch-\(UUID().uuidString.lowercased())"])
  }

  /// A recorded voice message (AAC in M4A): the server transcribes it and posts it as the person's message.
  func uploadVoiceClip(
    orgId: String, channelId: String, fileUrl: URL, durationMs: Int, clientId: String, language: String?
  ) async throws {
    _ = try await sendRecording(
      "/organizations/\(seg(orgId))/channels/\(seg(channelId))/voice", fileUrl: fileUrl,
      fields: [("durationMs", String(max(1, durationMs))), ("clientId", clientId)], language: language)
  }

  /// Dictation: the words of a recording, back as text; nothing is stored or posted. Empty when nothing was said.
  func dictateVoiceClip(orgId: String, channelId: String, fileUrl: URL, durationMs: Int, language: String?)
    async throws -> String
  {
    let data = try await sendRecording(
      "/organizations/\(seg(orgId))/channels/\(seg(channelId))/voice/dictate", fileUrl: fileUrl,
      fields: [("durationMs", String(max(1, durationMs)))], language: language)
    guard let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      let text = json["text"] as? String
    else { throw WatchAPIError.decoding }
    return text
  }

  /// A recording as `multipart/form-data`: streams the fields and `file` (`voice.m4a`) into a temporary file so the
  /// watch never holds two full copies of the recording in memory, then uploads via `URLSession.upload(for:fromFile:)`.
  private func sendRecording(_ path: String, fileUrl: URL, fields: [(String, String)], language: String?)
    async throws -> Data
  {
    let boundary = "dougbot-watch-\(UUID().uuidString)"
    let tempUrl = FileManager.default.temporaryDirectory
      .appendingPathComponent("watch-upload-\(UUID().uuidString).multipart")
    defer { try? FileManager.default.removeItem(at: tempUrl) }

    do {
      guard FileManager.default.createFile(atPath: tempUrl.path, contents: nil) else {
        throw WatchAPIError.transport("upload buffer unavailable")
      }
      let writer = try FileHandle(forWritingTo: tempUrl)
      defer { try? writer.close() }
      let reader: FileHandle
      do {
        reader = try FileHandle(forReadingFrom: fileUrl)
      } catch {
        throw WatchAPIError.transport("recording unreadable")
      }
      defer { try? reader.close() }

      func writeField(_ name: String, _ value: String) throws {
        try writer.write(
          contentsOf: Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"\(name)\"\r\n\r\n\(value)\r\n".utf8)
        )
      }
      for (name, value) in fields { try writeField(name, value) }
      if let language, !language.isEmpty { try writeField("language", language) }
      try writer.write(
        contentsOf: Data(
          "--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"voice.m4a\"\r\nContent-Type: audio/mp4\r\n\r\n"
            .utf8))
      while let chunk = try reader.read(upToCount: 65_536), !chunk.isEmpty {
        try writer.write(contentsOf: chunk)
      }
      try writer.write(contentsOf: Data("\r\n--\(boundary)--\r\n".utf8))
    } catch let error as WatchAPIError {
      throw error
    } catch {
      throw WatchAPIError.transport("recording unreadable")
    }

    var request = try self.request("POST", path)
    request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
    request.timeoutInterval = 60
    return try await performUpload(request, fromFile: tempUrl)
  }

  /// Stops an agent's run (the person who asked, its owner or an admin); `reason` is told to the agent.
  func cancelRun(orgId: String, runId: String, reason: String? = nil) async throws {
    var body: [String: Any] = [:]
    if let reason, !reason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { body["reason"] = reason }
    _ = try await send("POST", "/organizations/\(seg(orgId))/runs/\(seg(runId))/cancel", json: body)
  }

  func decideApproval(orgId: String, approvalId: String, approve: Bool, reason: String?) async throws {
    var body: [String: Any] = [:]
    if let reason, !reason.isEmpty { body["reason"] = reason }
    _ = try await send(
      "POST", "/organizations/\(seg(orgId))/approvals/\(seg(approvalId))/\(approve ? "approve" : "refuse")", json: body)
  }

  func answerQuestion(orgId: String, questionId: String, choice: String?, text: String?) async throws {
    var body: [String: Any] = [:]
    if let choice, !choice.isEmpty { body["choice"] = choice }
    if let text, !text.isEmpty { body["text"] = text }
    _ = try await send("POST", "/organizations/\(seg(orgId))/questions/\(seg(questionId))/answer", json: body)
  }

  /// `kind`: `agent` (a call from the agent's conversation) or `listen` (a message told in its agent's voice).
  func startLiveSession(
    orgId: String, kind: String, agentId: String?, channelId: String?, messageId: String?, language: String?
  ) async throws -> WatchLiveSessionStart {
    var body: [String: Any] = ["kind": kind, "transports": ["relay"]]
    if let agentId { body["agentId"] = agentId }
    if let channelId { body["channelId"] = channelId }
    if let messageId { body["messageId"] = messageId }
    if let language, !language.isEmpty { body["language"] = String(language.prefix(16)) }
    let json = try await object("POST", "/organizations/\(seg(orgId))/live-voice/sessions", body: body)
    switch json["transport"] as? String {
    case "relay":
      guard let id = json["id"] as? String, let ticket = json["ticket"] as? String, let path = json["path"] as? String
      else { throw WatchAPIError.decoding }
      return .relay(
        .init(
          id: id, ticket: ticket, path: path, engine: json["engine"] as? String,
          sampleRate: int(json["sampleRate"], or: 24_000),
          inputSampleRate: json["inputSampleRate"] == nil ? nil : int(json["inputSampleRate"], or: 24_000),
          voice: json["voice"] as? String ?? "", maxSeconds: int(json["maxSeconds"], or: 600),
          minSeconds: int(json["minSeconds"])))
    case "offer", "webrtc":
      // `webrtc` is never answered without an offer; read it as the same "not from here".
      return .offer
    default:
      throw WatchAPIError.decoding
    }
  }

  /// Ends a session (the server settles what it cost). Best effort: the relay ends it too when its socket closes.
  func endLiveSession(orgId: String, sessionId: String) async {
    _ = try? await send("POST", "/organizations/\(seg(orgId))/live-voice/sessions/\(seg(sessionId))/end", json: [:])
  }

  // MARK: - Parsing

  static func message(_ raw: [String: Any]) -> WatchMessage? {
    guard let id = raw["id"] as? String, let channelId = raw["channelId"] as? String else { return nil }
    let author = raw["author"] as? [String: Any]
    let type = author?["type"] as? String ?? "app"
    let authorId = author?["id"] as? String
    return WatchMessage(
      id: id, channelId: channelId, authorType: type, authorAgentId: type == "agent" ? authorId : nil,
      authorUserId: type == "person" ? authorId : nil, body: raw["body"] as? String ?? "",
      createdAt: raw["createdAt"] as? String ?? "", isStreaming: false)
  }

  static func phase(ofRunStatus status: String) -> String {
    switch status {
    case "queued": return "queued"
    case "waiting_approval", "waiting_input": return "wait"
    default: return "work"
    }
  }

  /// One line, cut short: what a list shows of a message.
  static func preview(_ body: String) -> String {
    let line = body.split(whereSeparator: \.isNewline).first.map(String.init) ?? ""
    return line.count > 120 ? String(line.prefix(119)) + "…" : line
  }

  static func date(_ iso: String) -> Date? {
    let precise = ISO8601DateFormatter()
    precise.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let date = precise.date(from: iso) { return date }
    return ISO8601DateFormatter().date(from: iso)
  }

  // MARK: - Requests

  private func seg(_ value: String) -> String {
    value.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/")))
      ?? value
  }

  private func int(_ value: Any?, or fallback: Int = 0) -> Int {
    if let n = value as? Int { return n }
    if let n = value as? Double { return Int(n) }
    if let n = value as? NSNumber { return n.intValue }
    return fallback
  }

  private func request(_ method: String, _ path: String, query: [(String, String)] = []) throws -> URLRequest {
    guard !cookie.isEmpty else { throw WatchAPIError.notSignedIn }
    guard var components = URLComponents(string: "\(serverUrl)/api/app\(path)") else { throw WatchAPIError.badURL }
    if !query.isEmpty { components.queryItems = query.map { URLQueryItem(name: $0.0, value: $0.1) } }
    guard let url = components.url, url.scheme == "https" || url.scheme == "http" else { throw WatchAPIError.badURL }
    var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
    request.httpMethod = method
    request.timeoutInterval = 20
    request.httpShouldHandleCookies = false
    request.setValue(cookie, forHTTPHeaderField: "Cookie")
    // Both names (docs/adr/doug-0209-dougbot-wire-names.md): a server not yet updated reads only the second.
    request.setValue("mobile", forHTTPHeaderField: "X-DougBot-Client")
    request.setValue("mobile", forHTTPHeaderField: "X-Agentes-Client")
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    if !locale.isEmpty { request.setValue(locale, forHTTPHeaderField: "Accept-Language") }
    return request
  }

  private func object(_ method: String, _ path: String, query: [(String, String)] = [], body: [String: Any]? = nil)
    async throws -> [String: Any]
  {
    let data = try await send(method, path, query: query, json: body)
    guard !data.isEmpty else { return [:] }
    guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw WatchAPIError.decoding
    }
    return json
  }

  private func send(_ method: String, _ path: String, query: [(String, String)] = [], json: [String: Any]?)
    async throws -> Data
  {
    var request = try self.request(method, path, query: query)
    var body: Data?
    if let json {
      // Every write is JSON, even an empty one: the server refuses anything else (`unsupported_media_type`).
      body = try? JSONSerialization.data(withJSONObject: json)
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
    return try await perform(request, body: body)
  }

  private func perform(_ request: URLRequest, body: Data?) async throws -> Data {
    var request = request
    request.httpBody = body
    let data: Data
    let response: URLResponse
    do {
      (data, response) = try await Self.session.data(for: request)
    } catch {
      throw WatchAPIError.transport(error.localizedDescription)
    }
    guard let http = response as? HTTPURLResponse else { throw WatchAPIError.transport("no response") }
    return try validateResponse(data: data, http: http)
  }

  private func performUpload(_ request: URLRequest, fromFile fileUrl: URL) async throws -> Data {
    let data: Data
    let response: URLResponse
    do {
      (data, response) = try await Self.session.upload(for: request, fromFile: fileUrl)
    } catch {
      throw WatchAPIError.transport(error.localizedDescription)
    }
    guard let http = response as? HTTPURLResponse else { throw WatchAPIError.transport("no response") }
    return try validateResponse(data: data, http: http)
  }

  private func validateResponse(data: Data, http: HTTPURLResponse) throws -> Data {
    if (200..<300).contains(http.statusCode) { return data }
    if http.statusCode == 401 { throw WatchAPIError.unauthorized }
    // `{ error: { code, message } }`, or the same at the top.
    let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    let error = json?["error"] as? [String: Any] ?? json
    throw WatchAPIError.server(
      status: http.statusCode, code: error?["code"] as? String ?? "http_\(http.statusCode)",
      message: error?["message"] as? String ?? HTTPURLResponse.localizedString(forStatusCode: http.statusCode))
  }
}

// MARK: - Realtime

/// What the watch reads from the workspace's socket.
enum WatchRealtimeEvent: Sendable, Equatable {
  /// The socket is up (again): subscriptions were sent; what was missed is read over HTTP.
  case ready
  /// `message` is nil when it was too large for the socket: read it over HTTP.
  case messageCreated(channelId: String, message: WatchMessage?)
  /// The reply as written so far, whole.
  case agentDraft(channelId: String, agentId: String, runId: String, text: String)
  case agentRun(channelId: String, agentId: String, runId: String, status: String)
  case approvalCreated(approvalId: String?)
  case approvalDecided(approvalId: String?)
  case agentStatus(agentId: String)
  case disconnected
}

/// `GET /api/ws?orgId=` (docs/adr/0010-realtime.md) as the phone opens it: the cookie and `X-DougBot-Client: mobile`,
/// no `Origin`. Subscribes to the conversations the watch shows, pings every 25 seconds and comes back by itself.
@MainActor
final class WatchRealtimeSocket {
  var onEvent: ((WatchRealtimeEvent) -> Void)?

  private var serverUrl = ""
  private var orgId = ""
  private var cookie = ""
  private var task: URLSessionWebSocketTask?
  private var receiving: Task<Void, Never>?
  private var pinging: Task<Void, Never>?
  private var reconnecting: Task<Void, Never>?
  private var channels: Set<String> = []
  private var wanted = false
  private var attempts = 0
  /// Each run's reply as written so far (`agent.draft` sends what changed from `at` on).
  private var drafts: [String: (key: String, text: String)] = [:]

  var isConnected: Bool { task != nil }

  func connect(serverUrl: String, orgId: String, cookie: String) {
    let same = self.serverUrl == serverUrl && self.orgId == orgId && self.cookie == cookie
    if same, wanted, task != nil { return }
    if !same { channels.removeAll() }
    self.serverUrl = serverUrl
    self.orgId = orgId
    self.cookie = cookie
    wanted = true
    attempts = 0
    open()
  }

  func subscribe(channelId: String) {
    guard !channelId.isEmpty, channels.insert(channelId).inserted else { return }
    sendJSON(["type": "subscribe", "channelId": channelId])
  }

  func unsubscribe(channelId: String) {
    guard channels.remove(channelId) != nil else { return }
    sendJSON(["type": "unsubscribe", "channelId": channelId])
  }

  func disconnect() {
    wanted = false
    reconnecting?.cancel()
    reconnecting = nil
    close()
    channels.removeAll()
    drafts.removeAll()
  }

  // MARK: - Socket

  private func open() {
    close()
    guard let url = Self.socketURL(serverUrl: serverUrl, path: "/api/ws", query: [("orgId", orgId)]) else { return }
    var request = URLRequest(url: url)
    request.timeoutInterval = 20
    request.httpShouldHandleCookies = false
    request.setValue(cookie, forHTTPHeaderField: "Cookie")
    // Both names (docs/adr/doug-0209-dougbot-wire-names.md): a server not yet updated reads only the second.
    request.setValue("mobile", forHTTPHeaderField: "X-DougBot-Client")
    request.setValue("mobile", forHTTPHeaderField: "X-Agentes-Client")
    let task = WatchAPIClient.session.webSocketTask(with: request)
    self.task = task
    task.resume()
    receiving = Task { [weak self] in
      while !Task.isCancelled {
        let message: URLSessionWebSocketTask.Message
        do {
          message = try await task.receive()
        } catch {
          self?.lost(task)
          return
        }
        guard let self, self.task === task else { return }
        self.handle(message)
      }
    }
    pinging = Task { [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(nanoseconds: 25_000_000_000)
        guard !Task.isCancelled, let self, self.task === task else { return }
        self.sendJSON(["type": "ping"])
      }
    }
  }

  private func close() {
    receiving?.cancel()
    pinging?.cancel()
    receiving = nil
    pinging = nil
    task?.cancel(with: .normalClosure, reason: nil)
    task = nil
  }

  private func lost(_ lostTask: URLSessionWebSocketTask) {
    guard task === lostTask else { return }
    close()
    drafts.removeAll()
    onEvent?(.disconnected)
    guard wanted else { return }
    attempts += 1
    let delay = min(30.0, 2.0 * pow(1.6, Double(min(attempts, 8))))
    reconnecting?.cancel()
    reconnecting = Task { [weak self] in
      try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
      guard !Task.isCancelled, let self, self.wanted, self.task == nil else { return }
      self.open()
    }
  }

  private func sendJSON(_ object: [String: String]) {
    guard let task, let data = try? JSONSerialization.data(withJSONObject: object),
      let text = String(data: data, encoding: .utf8)
    else { return }
    task.send(.string(text)) { _ in }
  }

  private func handle(_ message: URLSessionWebSocketTask.Message) {
    let data: Data
    switch message {
    case .string(let text): data = Data(text.utf8)
    case .data(let bytes): data = bytes
    @unknown default: return
    }
    guard let frame = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      let type = frame["type"] as? String
    else { return }
    switch type {
    case "ready":
      attempts = 0
      for channelId in channels { sendJSON(["type": "subscribe", "channelId": channelId]) }
      onEvent?(.ready)
    case "event":
      guard let event = frame["event"] as? [String: Any] else { return }
      if let parsed = parse(event, channelId: frame["channelId"] as? String) { onEvent?(parsed) }
    default:
      return
    }
  }

  private func parse(_ event: [String: Any], channelId frameChannel: String?) -> WatchRealtimeEvent? {
    let channelId = event["channelId"] as? String ?? frameChannel ?? ""
    switch event["type"] as? String {
    case "message.created":
      let message = (event["message"] as? [String: Any]).flatMap(WatchAPIClient.message)
      if let runId = event["agentRunId"] as? String { drafts.removeValue(forKey: runId) }
      return .messageCreated(channelId: channelId, message: message)
    case "agent.draft":
      guard let runId = event["runId"] as? String, let agentId = event["agentId"] as? String else { return nil }
      let key = event["key"] as? String ?? ""
      let at = event["at"] as? Int ?? 0
      let piece = event["text"] as? String ?? ""
      var text = drafts[runId].flatMap { $0.key == key ? $0.text : nil } ?? ""
      text = String(text.prefix(max(0, at))) + piece
      drafts[runId] = (key, text)
      return .agentDraft(channelId: channelId, agentId: agentId, runId: runId, text: text)
    case "agent.run":
      guard let runId = event["runId"] as? String, let agentId = event["agentId"] as? String,
        let status = event["status"] as? String
      else { return nil }
      if !["queued", "running", "waiting_approval", "waiting_input"].contains(status) {
        drafts.removeValue(forKey: runId)
      }
      return .agentRun(channelId: channelId, agentId: agentId, runId: runId, status: status)
    case "approval.created":
      return .approvalCreated(approvalId: (event["approval"] as? [String: Any])?["id"] as? String)
    case "approval.decided":
      return .approvalDecided(approvalId: (event["approval"] as? [String: Any])?["id"] as? String)
    case "agent.status":
      guard let agentId = event["agentId"] as? String else { return nil }
      return .agentStatus(agentId: agentId)
    default:
      return nil
    }
  }

  /// `ws://` for an `http://` server (development), `wss://` otherwise. `path` may carry its own query.
  nonisolated static func socketURL(serverUrl: String, path: String, query: [(String, String)]) -> URL? {
    guard var components = URLComponents(string: serverUrl) else { return nil }
    components.scheme = components.scheme == "http" ? "ws" : "wss"
    let full = path.hasPrefix("/") ? path : "/\(path)"
    let pieces = full.split(separator: "?", maxSplits: 1).map(String.init)
    let base = components.path.hasSuffix("/") ? String(components.path.dropLast()) : components.path
    components.path = base + (pieces.first ?? full)
    var items = pieces.count > 1 ? (URLComponents(string: "?\(pieces[1])")?.queryItems ?? []) : []
    items.append(contentsOf: query.map { URLQueryItem(name: $0.0, value: $0.1) })
    components.queryItems = items.isEmpty ? nil : items
    return components.url
  }
}
