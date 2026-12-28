import Foundation
import WatchConnectivity

/// The watch's side of WatchConnectivity (doug-0170 §2). The phone sends the session, the workspace and its agents
/// (`WatchSyncPayload`, as a JSON string under `payload` or as the dictionary itself) by application context, user
/// info or message, and each agent's face as a file with `agentId` in its metadata. The watch asks for a new copy
/// (`action: sync`), hands a call over to the phone (`action: handoffCall`) and asks it to open what only the phone
/// can do (`action: openOnPhone`: a sign-in in a browser, a password or code).
///
/// The delegate's methods run on WatchConnectivity's own queue: each turns what came into `Sendable` values there
/// (a file must be moved before its method returns) and only then hops to the main actor.
@MainActor
final class WatchSessionBridge: NSObject {
  static let shared = WatchSessionBridge()

  var onPayload: ((WatchSyncPayload) -> Void)?
  var onFaceUpdated: ((String) -> Void)?
  var onReachabilityChanged: ((Bool) -> Void)?

  private(set) var isReachable = false
  private(set) var isActivated = false
  /// A sync asked for before the session was active: sent once it is.
  private var syncWanted = false
  /// What to open on the phone, asked for before the session was active: sent once it is (the latest only).
  private var openWanted: [String: String]?

  func activate() {
    guard WCSession.isSupported() else { return }
    let session = WCSession.default
    if session.delegate == nil { session.delegate = self }
    if session.activationState == .activated {
      activated(reachable: session.isReachable)
    } else {
      session.activate()
    }
  }

  /// Asks the phone for the session and the agents again.
  func requestSync() {
    guard WCSession.isSupported() else { return }
    guard isActivated else {
      syncWanted = true
      activate()
      return
    }
    Self.send(["action": "sync"])
  }

  /// Asks the phone to go on with the call to this agent there.
  func requestPhoneCallHandoff(orgId: String, agentId: String) {
    guard WCSession.isSupported(), isActivated else { return }
    Self.send(["action": "handoffCall", "orgId": orgId, "agentId": agentId])
  }

  /// Asks the phone to open what waits there: the conversation with its sign-in, an approval, else the activity.
  func requestOpenOnPhone(
    orgId: String, kind: String, channelId: String?, threadId: String?, handoffId: String?, approvalId: String?
  ) {
    guard WCSession.isSupported() else { return }
    var message = ["action": "openOnPhone", "orgId": orgId, "kind": kind]
    if let channelId, !channelId.isEmpty { message["channelId"] = channelId }
    if let threadId, !threadId.isEmpty { message["threadId"] = threadId }
    if let handoffId, !handoffId.isEmpty { message["handoffId"] = handoffId }
    if let approvalId, !approvalId.isEmpty { message["approvalId"] = approvalId }
    guard isActivated else {
      openWanted = message
      activate()
      return
    }
    Self.send(message)
  }

  // MARK: - On the main actor

  private func activated(reachable: Bool) {
    isActivated = true
    setReachable(reachable)
    if syncWanted {
      syncWanted = false
      Self.send(["action": "sync"])
    }
    if let open = openWanted {
      openWanted = nil
      Self.send(open)
    }
  }

  private func setReachable(_ reachable: Bool) {
    guard reachable != isReachable else { return }
    isReachable = reachable
    onReachabilityChanged?(reachable)
  }

  private func deliver(_ payload: WatchSyncPayload) {
    onPayload?(payload)
  }

  private func faceUpdated(_ agentId: String) {
    onFaceUpdated?(agentId)
  }

  // MARK: - Off the main actor

  private nonisolated static let sendQueue = DispatchQueue(label: "app.dougbot.watch.bridge", qos: .userInitiated)

  /// A message now if the phone is reachable, else queued for when it is. Runs on a dedicated serial queue so
  /// WatchConnectivity XPC calls never block the watchOS main actor.
  private nonisolated static func send(_ message: [String: String]) {
    sendQueue.async {
      let session = WCSession.default
      guard session.activationState == .activated else { return }
      guard session.isReachable else {
        session.transferUserInfo(message)
        return
      }
      session.sendMessage(
        message,
        replyHandler: { @Sendable reply in
          guard let payload = WatchSessionBridge.payload(from: reply) else { return }
          Task { @MainActor in WatchSessionBridge.shared.deliver(payload) }
        },
        errorHandler: { @Sendable _ in
          WCSession.default.transferUserInfo(message)
        })
    }
  }

  /// The payload in what came: a JSON string or data under `payload`, else the dictionary itself.
  nonisolated static func payload(from dictionary: [String: Any]) -> WatchSyncPayload? {
    guard !dictionary.isEmpty else { return nil }
    if let inner = dictionary["payload"] as? [String: Any] {
      return payload(from: inner)
    }
    if let text = dictionary["payload"] as? String, let data = text.data(using: .utf8) {
      return try? JSONDecoder().decode(WatchSyncPayload.self, from: data)
    }
    if let data = dictionary["payload"] as? Data {
      return try? JSONDecoder().decode(WatchSyncPayload.self, from: data)
    }
    var plain = dictionary
    plain.removeValue(forKey: "action")
    guard !plain.isEmpty, JSONSerialization.isValidJSONObject(plain),
      let data = try? JSONSerialization.data(withJSONObject: plain)
    else { return nil }
    return try? JSONDecoder().decode(WatchSyncPayload.self, from: data)
  }

  /// Writes a face the phone sent to `watch-faces/<agentId>.png` atomically, skipping the disk write (and the UI's
  /// redraw) when the bytes match what is already stored. Runs before the delegate's method returns: WatchConnectivity
  /// deletes the incoming file after that.
  nonisolated static func storeFace(_ file: WCSessionFile) -> String? {
    guard let raw = file.metadata?["agentId"] as? String else { return nil }
    let agentId = WatchAppGroup.safeId(raw)
    guard !agentId.isEmpty, let target = WatchAppGroup.faceFile(for: agentId) else { return nil }
    do {
      let incoming = try Data(contentsOf: file.fileURL)
      if let existing = try? Data(contentsOf: target), existing == incoming {
        return nil
      }
      try incoming.write(to: target, options: .atomic)
      return agentId
    } catch {
      return nil
    }
  }

  private nonisolated func received(_ dictionary: [String: Any]) {
    guard let payload = Self.payload(from: dictionary) else { return }
    Task { @MainActor in self.deliver(payload) }
  }
}

extension WatchSessionBridge: WCSessionDelegate {
  nonisolated func session(
    _ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: Error?
  ) {
    let active = activationState == .activated
    let reachable = session.isReachable
    let context = active ? Self.payload(from: session.receivedApplicationContext) : nil
    Task { @MainActor in
      guard active else { return }
      self.activated(reachable: reachable)
      if let context { self.deliver(context) }
    }
  }

  nonisolated func sessionReachabilityDidChange(_ session: WCSession) {
    let reachable = session.isReachable
    Task { @MainActor in self.setReachable(reachable) }
  }

  nonisolated func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
    received(applicationContext)
  }

  nonisolated func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any] = [:]) {
    received(userInfo)
  }

  nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
    received(message)
  }

  nonisolated func session(
    _ session: WCSession, didReceiveMessage message: [String: Any],
    replyHandler: @escaping ([String: Any]) -> Void
  ) {
    replyHandler(["ok": true])
    received(message)
  }

  nonisolated func session(_ session: WCSession, didReceive file: WCSessionFile) {
    guard let agentId = Self.storeFace(file) else { return }
    Task { @MainActor in self.faceUpdated(agentId) }
  }
}
