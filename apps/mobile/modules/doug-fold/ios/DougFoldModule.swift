import ExpoModulesCore
import UIKit

/// Where an iPhone Duo's fold lies across the app while it is half folded, as Android's module says it: the event
/// `change` with `axis` ("flat", "book", "table"), `start` and `end` in points (docs/adr/doug-0237-big-screens.md).
public class DougFoldModule: Module {
  private var hinge: DougFoldHinge?
  private var turned: NSObjectProtocol?

  public func definition() -> ModuleDefinition {
    Name("DougFold")
    Events("change")

    /// Lying, the clock and the buttons keep to the top, clear of the page.
    AsyncFunction("levelBars") { (level: Bool) in
      DougLevelBars.setLevel(level)
    }.runOnQueue(.main)

    OnStartObserving("change") {
      DispatchQueue.main.async { [weak self] in self?.start() }
    }
    OnStopObserving("change") {
      DispatchQueue.main.async { [weak self] in self?.stop() }
    }
    OnDestroy {
      DispatchQueue.main.async { [weak self] in self?.stop() }
    }
  }

  private func start() {
    guard hinge == nil, let window = UIApplication.shared.connectedScenes
      .compactMap({ ($0 as? UIWindowScene)?.windows.first { $0.isKeyWindow } }).first,
      let view = window.rootViewController?.view
    else { return }
    let hinge = DougFoldHinge { [weak self] axis, start, end in
      self?.sendEvent("change", ["axis": axis, "start": start, "end": end])
    }
    hinge.follow(view)
    self.hinge = hinge
    turned = NotificationCenter.default.addObserver(
      forName: UIDevice.orientationDidChangeNotification, object: nil, queue: .main
    ) { [weak self] _ in
      // After the window has its new shape.
      DispatchQueue.main.async { self?.hinge?.measure() }
    }
  }

  private func stop() {
    hinge?.stop()
    hinge = nil
    if let turned { NotificationCenter.default.removeObserver(turned) }
    turned = nil
  }
}
