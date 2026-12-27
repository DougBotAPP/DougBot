import UserNotifications

/// A push about a live block brings its buttons' words (`actions` beside `aps`, docs/adr/doug-0021-lock-screen.md):
/// they are registered here as the push's category, so the notification shows them. A button that answers on its own
/// asks the phone to be unlocked first and leaves the app closed; "Abrir" opens it. Anything else passes untouched.
class NotificationService: UNNotificationServiceExtension {
  private let lock = NSLock()
  private var contentHandler: ((UNNotificationContent) -> Void)?
  private var bestAttempt: UNMutableNotificationContent?

  /// Categories of block buttons kept at once: older ones go, the app's own stay.
  private static let keptBlockCategories = 24
  private static let blockPrefix = "doug.block."

  private func deliver(_ content: UNNotificationContent) {
    let handler: ((UNNotificationContent) -> Void)?
    lock.lock()
    handler = contentHandler
    contentHandler = nil
    bestAttempt = nil
    lock.unlock()
    handler?(content)
  }

  private static func sameActions(_ lhs: [UNNotificationAction], _ rhs: [UNNotificationAction]) -> Bool {
    guard lhs.count == rhs.count else { return false }
    for (a, b) in zip(lhs, rhs) {
      if a.identifier != b.identifier || a.title != b.title || a.options != b.options {
        return false
      }
    }
    return true
  }

  override func didReceive(
    _ request: UNNotificationRequest,
    withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
  ) {
    let category = request.content.categoryIdentifier
    guard category.hasPrefix(Self.blockPrefix),
      let raw = request.content.userInfo["actions"] as? [[String: Any]], !raw.isEmpty
    else {
      contentHandler(request.content)
      return
    }
    let actions: [UNNotificationAction] = raw.prefix(4).compactMap { item in
      guard let id = item["id"] as? String, let title = item["title"] as? String, !id.isEmpty, !title.isEmpty
      else { return nil }
      let background = item["background"] as? Bool ?? false
      let options: UNNotificationActionOptions = background ? [.authenticationRequired] : [.foreground]
      return UNNotificationAction(identifier: id, title: String(title.prefix(40)), options: options)
    }
    guard !actions.isEmpty, let content = request.content.mutableCopy() as? UNMutableNotificationContent else {
      contentHandler(request.content)
      return
    }
    lock.lock()
    self.contentHandler = contentHandler
    self.bestAttempt = content
    lock.unlock()

    let center = UNUserNotificationCenter.current()
    center.getNotificationCategories { [weak self] existing in
      guard let self else { return }
      if let current = existing.first(where: { $0.identifier == category }),
        Self.sameActions(current.actions, actions)
      {
        self.deliver(content)
        return
      }
      var blockCount = 0
      for item in existing where item.identifier != category && item.identifier.hasPrefix(Self.blockPrefix) {
        blockCount += 1
      }
      let resetBlocks = blockCount >= Self.keptBlockCategories
      var others = existing.filter { item in
        if item.identifier == category { return false }
        return !resetBlocks || !item.identifier.hasPrefix(Self.blockPrefix)
      }
      others.insert(UNNotificationCategory(identifier: category, actions: actions, intentIdentifiers: [], options: []))
      center.setNotificationCategories(others)
      // The system reads the categories as it shows the notification: a moment for the new one to land.
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { [weak self] in
        self?.deliver(content)
      }
    }
  }

  override func serviceExtensionTimeWillExpire() {
    let fallback: UNNotificationContent?
    let handler: ((UNNotificationContent) -> Void)?
    lock.lock()
    fallback = bestAttempt
    handler = contentHandler
    contentHandler = nil
    bestAttempt = nil
    lock.unlock()
    if let handler, let fallback { handler(fallback) }
  }
}
