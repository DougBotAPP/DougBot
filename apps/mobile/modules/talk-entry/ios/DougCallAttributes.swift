import ActivityKit
import Foundation

/// A voice call with an agent, on the lock screen and in the Dynamic Island
/// (docs/adr/doug-0126-talk-from-the-button.md). The same file is in the app's module (modules/talk-entry/ios): a test
/// keeps the copies equal. Never what was said: anyone can read a locked phone.
public struct DougCallAttributes: ActivityAttributes {
  public struct ContentState: Codable, Hashable {
    /// "Falando", "Ouvindo"…, in the app's language.
    public var line: String
    /// `connecting`, `speaking`, `listening`, `muted` or `failed`.
    public var phase: String
    public var muted: Bool

    public init(line: String, phase: String, muted: Bool) {
      self.line = line
      self.phase = phase
      self.muted = muted
    }
  }

  public var agentName: String
  public var agentColor: String
  public var startedAt: Date

  public init(agentName: String, agentColor: String, startedAt: Date) {
    self.agentName = agentName
    self.agentColor = agentColor
    self.startedAt = startedAt
  }
}
