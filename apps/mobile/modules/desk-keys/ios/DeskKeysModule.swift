import ExpoModulesCore
import UIKit

struct DeskKey: Record {
  @Field var id = ""
  /// The key pressed with ⌘.
  @Field var input = ""
  /// What the system's list of shortcuts (⌘ held) calls it.
  @Field var title = ""
}

private let pressed = Notification.Name("DougDeskKey")

extension UIViewController {
  @objc fileprivate func dougDeskKey(_ command: UIKeyCommand) {
    NotificationCenter.default.post(name: pressed, object: command.propertyList)
  }
}

private struct KeySpec: Equatable {
  let id: String
  let input: String
  let title: String
}

/// The app's shortcuts on a keyboard, given to the system on the app's root so they work whatever has the focus and
/// show in its own list (docs/adr/doug-0237-big-screens.md). A press comes back as the event `key` with its `id`.
public class DeskKeysModule: Module {
  private final class State {
    var given: [UIKeyCommand] = []
    var lastKeys: [KeySpec] = []
    weak var root: UIViewController?
    var observer: NSObjectProtocol?

    func clearCommands() {
      for command in given { root?.removeKeyCommand(command) }
      given = []
      lastKeys = []
      root = nil
    }

    func removeObserver() {
      if let observer { NotificationCenter.default.removeObserver(observer) }
      self.observer = nil
    }
  }

  private let state = State()

  public func definition() -> ModuleDefinition {
    Name("DeskKeys")
    Events("key")

    OnStartObserving("key") {
      DispatchQueue.main.async { [weak self] in
        guard let self, self.state.observer == nil else { return }
        self.state.observer = NotificationCenter.default.addObserver(forName: pressed, object: nil, queue: .main) {
          [weak self] note in
          if let id = note.object as? String { self?.sendEvent("key", ["id": id]) }
        }
      }
    }
    OnStopObserving("key") {
      let state = self.state
      DispatchQueue.main.async { state.removeObserver() }
    }
    OnDestroy {
      let state = self.state
      DispatchQueue.main.async {
        state.removeObserver()
        state.clearCommands()
      }
    }

    AsyncFunction("set") { (keys: [DeskKey]) in
      if keys.isEmpty {
        if !self.state.given.isEmpty { self.state.clearCommands() }
        return
      }
      let nextRoot = UIApplication.shared.connectedScenes
        .compactMap { ($0 as? UIWindowScene)?.windows.first { $0.isKeyWindow }?.rootViewController }.first
      let nextKeys = keys.map { KeySpec(id: $0.id, input: $0.input, title: $0.title) }
      if nextRoot === self.state.root && nextKeys == self.state.lastKeys { return }
      for command in self.state.given { self.state.root?.removeKeyCommand(command) }
      self.state.root = nextRoot
      self.state.lastKeys = nextKeys
      self.state.given = nextKeys.map { key in
        let command = UIKeyCommand(
          title: key.title, action: #selector(UIViewController.dougDeskKey(_:)), input: key.input,
          modifierFlags: .command, propertyList: key.id)
        command.discoverabilityTitle = key.title
        return command
      }
      for command in self.state.given { self.state.root?.addKeyCommand(command) }
    }.runOnQueue(.main)
  }
}
