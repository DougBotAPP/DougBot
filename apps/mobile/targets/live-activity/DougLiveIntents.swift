import AppIntents
import Foundation

/// An answer pressed on the Live Activity (docs/adr/doug-0021-lock-screen.md, addendum 2026-12-04): the agent's
/// question answered with one of its choices, without opening the app. The system runs a Live Activity's intent inside
/// the app, so it is compiled there too (plugins/with-talk-shortcuts.js); the app's JavaScript sends the answer with
/// the session it has, and the intent waits for it. The phone's owner is checked first, as for a notification's
/// buttons (§1): whoever holds a locked phone can't answer as its owner.
@available(iOS 17.0, *)
struct DougAnswerIntent: LiveActivityIntent {
  static let title = LocalizedStringResource("live.answer", defaultValue: "Answer", table: "DougTalk")
  static let isDiscoverable = false
  static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

  @Parameter(title: "Workspace") var orgId: String
  @Parameter(title: "Question") var questionId: String
  @Parameter(title: "Answer") var answer: String

  init() {}

  init(orgId: String, questionId: String, answer: String) {
    self.orgId = orgId
    self.questionId = questionId
    self.answer = answer
  }

  func perform() async throws -> some IntentResult {
    _ = await DougLivePress.send(orgId: orgId, questionId: questionId, answer: answer)
    return .result()
  }
}

/// The presses waiting for the app's JavaScript, in the app group's defaults (they survive a launch in the
/// background), and the word that one was sent (`doug.live.pressed`, posted by the app's module).
enum DougLivePress {
  static let queueKey = "doug.live.presses"
  static let pressed = Notification.Name("doug.live.pressed")
  static let arrived = Notification.Name("doug.live.press")
  /// How long a press waits for the app to send it: what iOS gives an intent, with room to spare.
  static let wait: TimeInterval = 25

  static let defaults: UserDefaults = {
    guard let id = Bundle.main.bundleIdentifier else { return .standard }
    let app = id.hasSuffix(".live") ? String(id.dropLast(".live".count)) : id
    return UserDefaults(suiteName: "group.\(app)") ?? .standard
  }()

  /// Queues the press, tells the app, and waits until the app says it was sent (true) or failed (false), or time runs
  /// out (nil: it stays queued for the app's next launch).
  static func send(orgId: String, questionId: String, answer: String) async -> Bool? {
    let id = UUID().uuidString.lowercased()
    var queue = (defaults.array(forKey: queueKey) as? [[String: String]]) ?? []
    queue.append(["id": id, "orgId": orgId, "questionId": questionId, "answer": answer])
    defaults.set(Array(queue.suffix(20)), forKey: queueKey)
    return await withCheckedContinuation { (done: CheckedContinuation<Bool?, Never>) in
      let box = Once(done)
      let observer = NotificationCenter.default.addObserver(forName: pressed, object: nil, queue: .main) { note in
        guard let info = note.userInfo, info["id"] as? String == id else { return }
        box.finish(info["ok"] as? Bool ?? false)
      }
      box.cleanup = { NotificationCenter.default.removeObserver(observer) }
      NotificationCenter.default.post(name: arrived, object: nil)
      DispatchQueue.main.asyncAfter(deadline: .now() + wait) { box.finish(nil) }
    }
  }

  /// A continuation resumed once, whichever comes first.
  private final class Once: @unchecked Sendable {
    private var continuation: CheckedContinuation<Bool?, Never>?
    var cleanup: (() -> Void)?
    private let lock = NSLock()

    init(_ continuation: CheckedContinuation<Bool?, Never>) { self.continuation = continuation }

    func finish(_ value: Bool?) {
      lock.lock()
      let current = continuation
      continuation = nil
      let clean = cleanup
      cleanup = nil
      lock.unlock()
      clean?()
      current?.resume(returning: value)
    }
  }
}
