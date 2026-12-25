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

/// The app's shortcuts on a keyboard, given to the system on the app's root so they work whatever has the focus and
/// show in its own list (docs/adr/doug-0237-big-screens.md). A press comes back as the event `key` with its `id`.
public class DeskKeysModule: Module {
  private var given: [UIKeyCommand] = []
  private weak var root: UIViewController?
  private var observer: NSObjectProtocol?

  public func definition() -> ModuleDefinition {
    Name("DeskKeys")
    Events("key")

    OnCreate {
      self.observer = NotificationCenter.default.addObserver(forName: pressed, object: nil, queue: .main) {
        [weak self] note in
        if let id = note.object as? String { self?.sendEvent("key", ["id": id]) }
      }
    }
    OnDestroy {
      if let observer = self.observer { NotificationCenter.default.removeObserver(observer) }
    }

    AsyncFunction("set") { (keys: [DeskKey]) in
      for command in self.given { self.root?.removeKeyCommand(command) }
      self.root = UIApplication.shared.connectedScenes
        .compactMap { ($0 as? UIWindowScene)?.windows.first { $0.isKeyWindow }?.rootViewController }.first
      self.given = keys.map { key in
        let command = UIKeyCommand(
          title: key.title, action: #selector(UIViewController.dougDeskKey(_:)), input: key.input,
          modifierFlags: .command, propertyList: key.id)
        command.discoverabilityTitle = key.title
        return command
      }
      for command in self.given { self.root?.addKeyCommand(command) }
    }.runOnQueue(.main)
  }
}
