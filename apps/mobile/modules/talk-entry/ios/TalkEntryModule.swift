import ActivityKit
import ExpoModulesCore
import Foundation
import Security
import WidgetKit

struct CallStateInput: Record {
  @Field var line: String = ""
  @Field var phase: String = "connecting"
  @Field var muted: Bool = false

  var state: DougCallAttributes.ContentState {
    DougCallAttributes.ContentState(line: line, phase: phase, muted: muted)
  }
}

/// "Falar com o agente" (docs/adr/doug-0126-talk-from-the-button.md): hands the app's JavaScript the press an App
/// Intent left (targets/live-activity/DougTalkIntents.swift, which names the same keys), tells the intents and the
/// widgets which agents there are, and shows a voice call as a Live Activity.
public class TalkEntryModule: Module {
  private var observers: [NSObjectProtocol] = []

  private static var defaults: UserDefaults {
    guard let id = Bundle.main.bundleIdentifier else { return .standard }
    return UserDefaults(suiteName: "group.\(id)") ?? .standard
  }

  /// The proof a widget's link carries: made once on this phone, never sent anywhere.
  private static func key() -> String? {
    if let key = defaults.string(forKey: "doug.talk.key") { return key }
    var bytes = [UInt8](repeating: 0, count: 24)
    guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { return nil }
    let key = bytes.map { String(format: "%02x", $0) }.joined()
    defaults.set(key, forKey: "doug.talk.key")
    return key
  }

  public func definition() -> ModuleDefinition {
    Name("TalkEntry")
    Events("onTalk", "onCallAction")

    Function("consume") { (code: String) -> Bool in
      guard let key = Self.defaults.string(forKey: "doug.talk.key"), key.utf8.count == code.utf8.count else {
        return false
      }
      return zip(key.utf8, code.utf8).reduce(0 as UInt8) { $0 | ($1.0 ^ $1.1) } == 0
    }

    Function("configure") { (config: [String: Any]?) in
      // Sort dictionary keys deterministically so Swift's per-process random hash seed does not cause false cache
      // misses on cold launch, and run App Group UserDefaults + cross-process XPC reloads off the JS thread.
      let data: Data? = config.flatMap {
        try? JSONSerialization.data(
          withJSONObject: $0.filter { !($0.value is NSNull) },
          options: [.sortedKeys]
        )
      }
      DispatchQueue.global(qos: .utility).async {
        let defaults = Self.defaults
        if let data {
          _ = Self.key()
          if defaults.data(forKey: "doug.talk.config") == data { return }
          defaults.set(data, forKey: "doug.talk.config")
        } else {
          // Signed out: the buttons forget every name, and old links stop proving anything.
          for name in ["doug.talk.config", "doug.talk.key"] { defaults.removeObject(forKey: name) }
        }
        WidgetCenter.shared.reloadAllTimelines()
        // The controls show the chosen agent's name too (docs/adr/doug-0155-iphone-action-button-dictation.md).
        #if canImport(WidgetKit)
          if #available(iOS 18.0, *) { ControlCenter.shared.reloadAllControls() }
        #endif
        // The app's own target holds the shortcuts; a pod can't import it.
        if let bridge = NSClassFromString("DougTalkBridge") as? NSObject.Type {
          let refresh = NSSelectorFromString("refresh")
          if bridge.responds(to: refresh) { bridge.perform(refresh) }
        }
      }
    }

    Function("take") { () -> String? in
      let defaults = Self.defaults
      guard let data = defaults.data(forKey: "doug.talk.press") else { return nil }
      defaults.removeObject(forKey: "doug.talk.press")
      return String(data: data, encoding: .utf8)
    }

    AsyncFunction("callStart") {
      (name: String, color: String, startedAt: Double, input: CallStateInput, agentId: String, brand: String) -> Bool in
      await Self.endCalls()
      guard ActivityAuthorizationInfo().areActivitiesEnabled else { return false }
      let attributes = DougCallAttributes(
        agentName: name, agentColor: color, startedAt: Date(timeIntervalSince1970: startedAt / 1000),
        agentId: agentId, brand: brand)
      do {
        _ = try Activity.request(
          attributes: attributes, content: ActivityContent(state: input.state, staleDate: nil), pushType: nil)
        return true
      } catch {
        // No widget extension in this build, or the person turned them off.
        return false
      }
    }

    AsyncFunction("callUpdate") { (input: CallStateInput) in
      for activity in Activity<DougCallAttributes>.activities {
        await activity.update(ActivityContent(state: input.state, staleDate: nil))
      }
    }

    AsyncFunction("callEnd") { () in
      await Self.endCalls()
    }

    OnCreate {
      let center = NotificationCenter.default
      self.observers = [
        center.addObserver(forName: Notification.Name("doug.talk.pressed"), object: nil, queue: .main) { [weak self] _ in
          self?.sendEvent("onTalk", [:])
        },
        center.addObserver(forName: Notification.Name("doug.call.action"), object: nil, queue: .main) { [weak self] n in
          self?.sendEvent("onCallAction", ["action": (n.object as? String) ?? ""])
        },
      ]
      // A call never outlives the app: what an app that was closed left behind goes.
      Task { await Self.endCalls() }
    }

    OnDestroy {
      for observer in self.observers { NotificationCenter.default.removeObserver(observer) }
    }
  }

  private static func endCalls() async {
    for activity in Activity<DougCallAttributes>.activities {
      await activity.end(nil, dismissalPolicy: .immediate)
    }
  }
}
