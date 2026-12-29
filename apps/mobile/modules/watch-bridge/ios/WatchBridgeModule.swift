import ExpoModulesCore
import Foundation
import WatchConnectivity

/// Hears the watch for the module: WatchConnectivity calls a delegate, on a queue of its own.
/// Caches the session's state under a lock so JS reads (`status`, `syncContext`, `transferFace`) never issue XPC
/// calls on the JS thread.
private final class WatchSessionDelegate: NSObject, WCSessionDelegate {
  struct Snapshot {
    var activated = false
    var paired = false
    var watchAppInstalled = false
    var reachable = false
  }

  weak var module: WatchBridgeModule?
  private let lock = NSLock()
  private var state = Snapshot()

  func currentSnapshot() -> Snapshot {
    lock.lock()
    defer { lock.unlock() }
    return state
  }

  @discardableResult
  private func update(from session: WCSession, activationState: WCSessionActivationState? = nil) -> Snapshot {
    let active = (activationState ?? session.activationState) == .activated
    let next =
      active
      ? Snapshot(
        activated: true,
        paired: session.isPaired,
        watchAppInstalled: session.isWatchAppInstalled,
        reachable: session.isReachable
      )
      : Snapshot()
    lock.lock()
    state = next
    lock.unlock()
    return next
  }

  private func clearActive() {
    lock.lock()
    state.activated = false
    state.reachable = false
    lock.unlock()
  }

  func session(
    _ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: Error?
  ) {
    let snap = update(from: session, activationState: error == nil ? activationState : .notActivated)
    module?.sendEvent("onReachabilityChange", ["reachable": snap.reachable])
  }

  func sessionDidBecomeInactive(_ session: WCSession) {
    clearActive()
  }

  /// Another watch was paired: the session starts again for it.
  func sessionDidDeactivate(_ session: WCSession) {
    clearActive()
    session.activate()
  }

  func sessionReachabilityDidChange(_ session: WCSession) {
    let snap = update(from: session)
    module?.sendEvent("onReachabilityChange", ["reachable": snap.reachable])
  }

  func sessionWatchStateDidChange(_ session: WCSession) {
    let snap = update(from: session)
    module?.sendEvent("onReachabilityChange", ["reachable": snap.reachable])
  }

  func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
    module?.sendEvent("onWatchMessage", message)
  }

  func session(
    _ session: WCSession, didReceiveMessage message: [String: Any], replyHandler: @escaping ([String: Any]) -> Void
  ) {
    module?.sendEvent("onWatchMessage", message)
    replyHandler(["ok": true])
  }

  /// What the watch queued while the phone was away arrives once, in order.
  func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any]) {
    module?.sendEvent("onWatchMessage", userInfo)
  }
}

/// The Apple Watch's link to the phone (apps/mobile/src/features/watch): the session and the agents go to the watch as
/// its application context, the agents' faces as files, and what the watch asks (a sync, a call handed to the phone)
/// comes back as `onWatchMessage`.
public class WatchBridgeModule: Module {
  private let delegate = WatchSessionDelegate()
  private let queue = DispatchQueue(label: "app.dougbot.watch-bridge", qos: .utility)
  private let activationLock = NSLock()
  private var activationRequested = false
  private var prunedFaces = false

  /// A face is a small PNG: anything bigger is refused rather than sent over the watch's link.
  private static let faceMaxBytes = 400_000
  /// Cached face PNGs untouched for two weeks are removed so old agents don't accumulate on disk.
  private static let faceMaxAgeSeconds: TimeInterval = 14 * 24 * 3600

  /// Only letters, digits and "-", lowercased: the id names a file, read the same way on the watch
  /// (`WatchAppGroup.safeId` in targets/watch).
  private static func safeId(_ id: String) -> String? {
    let kept = id.filter { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }.lowercased()
    return kept.isEmpty ? nil : String(kept.prefix(64))
  }

  private static var facesFolder: URL? {
    guard let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else { return nil }
    let folder = caches.appendingPathComponent("watch-faces", isDirectory: true)
    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    return folder
  }

  /// Activates WatchConnectivity at most once on the utility queue rather than blocking app launch in `OnCreate`.
  private func ensureActivated() {
    guard WCSession.isSupported() else { return }
    activationLock.lock()
    let shouldActivate = !activationRequested
    if shouldActivate { activationRequested = true }
    activationLock.unlock()
    guard shouldActivate else { return }
    queue.async { [weak self] in
      guard let self else { return }
      let session = WCSession.default
      session.delegate = self.delegate
      session.activate()
    }
  }

  /// Removes stale face PNGs once per launch on the serial utility queue.
  private func pruneStaleFacesIfNeeded(in folder: URL) {
    guard !prunedFaces else { return }
    prunedFaces = true
    guard
      let files = try? FileManager.default.contentsOfDirectory(
        at: folder, includingPropertiesForKeys: [.contentModificationDateKey])
    else { return }
    let cutoff = Date().addingTimeInterval(-Self.faceMaxAgeSeconds)
    for file in files {
      let modified = (try? file.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate
      if let modified, modified < cutoff {
        try? FileManager.default.removeItem(at: file)
      }
    }
  }

  public func definition() -> ModuleDefinition {
    Name("WatchBridge")
    Events("onWatchMessage", "onReachabilityChange")

    OnCreate {
      self.delegate.module = self
    }

    OnStartObserving {
      self.ensureActivated()
    }

    OnDestroy {
      self.delegate.module = nil
    }

    Function("available") { () -> Bool in
      WCSession.isSupported()
    }

    Function("status") { () -> [String: Any] in
      guard WCSession.isSupported() else {
        return ["supported": false, "paired": false, "watchAppInstalled": false, "reachable": false]
      }
      let snap = self.delegate.currentSnapshot()
      return [
        "supported": true,
        "paired": snap.paired,
        "watchAppInstalled": snap.watchAppInstalled,
        "reachable": snap.reachable,
      ]
    }

    /// The whole state the watch shows, as JSON: kept by the system for the watch's next launch, and sent at once when
    /// the watch app is open. Dispatched asynchronously onto the utility queue so JS never blocks on XPC.
    Function("syncContext") { (jsonString: String) -> Bool in
      self.ensureActivated()
      let snap = self.delegate.currentSnapshot()
      guard snap.activated, snap.paired, snap.watchAppInstalled else { return false }
      self.queue.async {
        guard WCSession.isSupported() else { return }
        let session = WCSession.default
        guard session.activationState == .activated, session.isPaired, session.isWatchAppInstalled else { return }
        do {
          try session.updateApplicationContext(["payload": jsonString])
        } catch {
          return
        }
        if session.isReachable {
          session.sendMessage(["payload": jsonString], replyHandler: nil, errorHandler: nil)
        }
      }
      return true
    }

    /// An agent's face (a PNG in base64) as a file the watch keeps; skips rewriting and re-transferring when the cached
    /// PNG already matches byte-for-byte, and prunes stale faces on the utility queue.
    Function("transferFace") { (agentId: String, pngBase64: String) -> Bool in
      self.ensureActivated()
      let snap = self.delegate.currentSnapshot()
      guard snap.activated, snap.paired, snap.watchAppInstalled else { return false }
      guard let id = Self.safeId(agentId) else { return false }
      guard let data = Data(base64Encoded: pngBase64), !data.isEmpty, data.count < Self.faceMaxBytes else {
        return false
      }
      self.queue.async { [weak self] in
        guard let self, WCSession.isSupported() else { return }
        let session = WCSession.default
        guard session.activationState == .activated, session.isPaired, session.isWatchAppInstalled else { return }
        guard let folder = Self.facesFolder else { return }
        self.pruneStaleFacesIfNeeded(in: folder)
        let url = folder.appendingPathComponent("\(id).png")
        if let existing = try? Data(contentsOf: url), existing == data {
          try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: url.path)
          return
        }
        for transfer in session.outstandingFileTransfers
        where (transfer.file.metadata?["agentId"] as? String) == id {
          transfer.cancel()
        }
        do {
          try data.write(to: url, options: .atomic)
        } catch {
          return
        }
        session.transferFile(url, metadata: ["agentId": id])
      }
      return true
    }
  }
}
