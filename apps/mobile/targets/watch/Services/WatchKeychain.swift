import Foundation
import Security

/// The session the phone handed over (doug-0170 §2): the cookie and the server it belongs to.
struct WatchAuthCredentials: Sendable, Equatable {
  let cookie: String
  let serverUrl: String
}

/// The watch's own keychain item for the session: readable on the wrist after the first unlock, never synced to
/// another device or backed up (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`). The only place a cookie is kept.
enum WatchKeychain {
  private static let service = "app.dougbot.watch.auth"
  private static let account = "session"

  private struct Stored: Codable {
    let cookie: String
    let serverUrl: String
  }

  private static var baseQuery: [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account,
    ]
  }

  @discardableResult
  static func save(cookie: String, serverUrl: String) -> Bool {
    guard !cookie.isEmpty, !serverUrl.isEmpty,
      let data = try? JSONEncoder().encode(Stored(cookie: cookie, serverUrl: serverUrl))
    else { return false }
    let attributes: [String: Any] = [
      kSecValueData as String: data,
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    ]
    let updated = SecItemUpdate(baseQuery as CFDictionary, attributes as CFDictionary)
    if updated == errSecSuccess { return true }
    if updated != errSecItemNotFound {
      // An item made with other attributes: start over.
      SecItemDelete(baseQuery as CFDictionary)
    }
    var add = baseQuery
    for (key, value) in attributes { add[key] = value }
    return SecItemAdd(add as CFDictionary, nil) == errSecSuccess
  }

  static func load() -> WatchAuthCredentials? {
    var query = baseQuery
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var result: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess, let data = result as? Data,
      let stored = try? JSONDecoder().decode(Stored.self, from: data),
      !stored.cookie.isEmpty, !stored.serverUrl.isEmpty
    else { return nil }
    return WatchAuthCredentials(cookie: stored.cookie, serverUrl: stored.serverUrl)
  }

  static func clear() {
    SecItemDelete(baseQuery as CFDictionary)
  }
}
