import ExpoModulesCore
import Foundation
import WatchConnectivity

/// Hears the watch for the module: WatchConnectivity calls a delegate, on a queue of its own.
private final class WatchSessionDelegate: NSObject, WCSessionDelegate {
  weak var module: WatchBridgeModule?

  func session(
    _ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: Error?
  ) {
    module?.sendEvent("onReachabilityChange", ["reachable": session.isReachable])
  }

  func sessionDidBecomeInactive(_ session: WCSession) {}

  /// Another watch was paired: the session starts again for it.
  func sessionDidDeactivate(_ session: WCSession) {
    session.activate()
  }

  func sessionReachabilityDidChange(_ session: WCSession) {
    module?.sendEvent("onReachabilityChange", ["reachable": session.isReachable])
  }

  func sessionWatchStateDidChange(_ session: WCSession) {
    module?.sendEvent("onReachabilityChange", ["reachable": session.isReachable])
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

  /// A face is a small PNG: anything bigger is refused rather than sent over the watch's link.
  private static let faceMaxBytes = 400_000

  private static var activated: Bool {
    WCSession.isSupported() && WCSession.default.activationState == .activated
  }

  /// Only letters, digits and "-", lowercased: the id names a file, read the same way on the watch
  /// (`WatchAppGroup.safeId` in targets/watch).
  private static func safeId(_ id: String) -> String? {
    let kept = id.filter { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }.lowercased()
    return kept.isEmpty ? nil : String(kept.prefix(64))
  }

  private static let facesFolder: URL? = {
    guard let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else { return nil }
    let folder = caches.appendingPathComponent("watch-faces", isDirectory: true)
    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    return folder
  }()

  public func definition() -> ModuleDefinition {
    Name("WatchBridge")
    Events("onWatchMessage", "onReachabilityChange")

    OnCreate {
      guard WCSession.isSupported() else { return }
      self.delegate.module = self
      let session = WCSession.default
      session.delegate = self.delegate
      session.activate()
    }

    Function("available") { () -> Bool in
      WCSession.isSupported()
    }

    Function("status") { () -> [String: Any] in
      guard Self.activated else {
        return ["supported": WCSession.isSupported(), "paired": false, "watchAppInstalled": false, "reachable": false]
      }
      let session = WCSession.default
      return [
        "supported": true,
        "paired": session.isPaired,
        "watchAppInstalled": session.isWatchAppInstalled,
        "reachable": session.isReachable,
      ]
    }

    /// The whole state the watch shows, as JSON: kept by the system for the watch's next launch, and sent at once when
    /// the watch app is open.
    Function("syncContext") { (jsonString: String) -> Bool in
      guard Self.activated else { return false }
      let session = WCSession.default
      guard session.isPaired, session.isWatchAppInstalled else { return false }
      do {
        try session.updateApplicationContext(["payload": jsonString])
      } catch {
        return false
      }
      if session.isReachable {
        session.sendMessage(["payload": jsonString], replyHandler: nil, errorHandler: nil)
      }
      return true
    }

    /// An agent's face (a PNG in base64) as a file the watch keeps; a face still on its way for the same agent is
    /// dropped first, so only the latest one arrives.
    AsyncFunction("transferFace") { (agentId: String, pngBase64: String) -> Bool in
      guard Self.activated, let id = Self.safeId(agentId) else { return false }
      let session = WCSession.default
      guard session.isPaired, session.isWatchAppInstalled else { return false }
      guard let data = Data(base64Encoded: pngBase64), !data.isEmpty, data.count < Self.faceMaxBytes else {
        return false
      }
      guard let folder = Self.facesFolder else { return false }
      for transfer in session.outstandingFileTransfers
      where (transfer.file.metadata?["agentId"] as? String) == id {
        transfer.cancel()
      }
      let url = folder.appendingPathComponent("\(id).png")
      do {
        try data.write(to: url, options: .atomic)
      } catch {
        return false
      }
      session.transferFile(url, metadata: ["agentId": id])
      return true
    }
  }
}
