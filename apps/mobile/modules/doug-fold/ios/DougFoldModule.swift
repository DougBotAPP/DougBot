import ExpoModulesCore
import UIKit

/// Where an iPhone Duo's fold lies across the app while it is half folded, as Android's module says it: the event
/// `change` with `axis` ("flat", "book", "table"), `start` and `end` in points (docs/adr/doug-0237-big-screens.md).
public class DougFoldModule: Module {
  /// Owned by the module and mutated exclusively on the main queue so `OnDestroy` can tear down
  /// safely even after `self` deallocates before the async main-queue block runs.
  private final class State {
    var hinge: DougFoldHinge?
    var turned: NSObjectProtocol?

    func stop() {
      hinge?.stop()
      hinge = nil
      if let turned { NotificationCenter.default.removeObserver(turned) }
      turned = nil
    }
  }

  private let state = State()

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
      let state = self.state
      DispatchQueue.main.async { state.stop() }
    }
    OnDestroy {
      let state = self.state
      DispatchQueue.main.async { state.stop() }
    }
  }

  private func start() {
    guard state.hinge == nil, let window = UIApplication.shared.connectedScenes
      .compactMap({ ($0 as? UIWindowScene)?.windows.first { $0.isKeyWindow } }).first,
      let view = window.rootViewController?.view
    else { return }
    let hinge = DougFoldHinge { [weak self] axis, start, end in
      self?.sendEvent("change", ["axis": axis, "start": start, "end": end])
    }
    hinge.follow(view)
    // Non-foldables and iOS < 27.1 have no UIHingeInteraction: stay on JS's default `flat` without
    // waking the bridge on every physical tilt.
    guard hinge.active else { return }
    let state = self.state
    state.hinge = hinge
    state.turned = NotificationCenter.default.addObserver(
      forName: UIDevice.orientationDidChangeNotification, object: nil, queue: .main
    ) { [weak state] _ in
      // After the window has its new shape.
      DispatchQueue.main.async { state?.hinge?.measure() }
    }
  }
}
