import ImageIO
import SwiftUI
import UIKit
import WidgetKit

/// The look every activity of the extension shares (docs/adr/doug-0021-lock-screen.md, addendum 2026-12-04): the
/// identity's stage, ink and green (apps/mobile/src/brand/tokens.ts, `DB_DARK` and `DB_LIGHT`), the agent's face as the
/// app drew it, the green glow under the card the app's bars have, and the marks of where the work is.
enum Palette {
  static let stage = Color(red: 0x12 / 255, green: 0x12 / 255, blue: 0x12 / 255)
  static let ink = Color(red: 0xED / 255, green: 0xED / 255, blue: 0xED / 255)
  static let ink2 = Color(red: 0x99 / 255, green: 0x99 / 255, blue: 0x99 / 255)
  static let green = Color(red: 0x9C / 255, green: 0xFA / 255, blue: 0x05 / 255)
  static let attention = Color(red: 0xF5 / 255, green: 0xB5 / 255, blue: 0x44 / 255)
  static let error = Color(red: 0xF2 / 255, green: 0x55 / 255, blue: 0x5A / 255)

  static func color(hex: String) -> Color? {
    let digits = hex.hasPrefix("#") ? String(hex.dropFirst()) : hex
    guard digits.count == 6, let value = UInt32(digits, radix: 16) else { return nil }
    return Color(
      red: Double((value >> 16) & 0xFF) / 255,
      green: Double((value >> 8) & 0xFF) / 255,
      blue: Double(value & 0xFF) / 255
    )
  }
}

/// The card's colors in the lock screen's theme. The Dynamic Island is always dark.
struct Ink {
  let dark: Bool

  init(_ scheme: ColorScheme) { dark = scheme == .dark }
  init(dark: Bool) { self.dark = dark }

  /// The card's glass: the stage, see-through enough for the wallpaper's color to come through.
  var glass: Color {
    dark ? Color(red: 0x16 / 255, green: 0x18 / 255, blue: 0x14 / 255).opacity(0.74) : Color.white.opacity(0.78)
  }
  var text: Color { dark ? Color(red: 0xF4 / 255, green: 0xF6 / 255, blue: 0xF0 / 255) : Color(red: 0.04, green: 0.04, blue: 0.04) }
  var text2: Color { dark ? text.opacity(0.64) : Color(red: 0x55 / 255, green: 0x59 / 255, blue: 0x4F / 255) }
  var text3: Color { dark ? text.opacity(0.42) : Color(red: 0x6A / 255, green: 0x6E / 255, blue: 0x63 / 255) }
  var track: Color { dark ? Color.white.opacity(0.13) : Color.black.opacity(0.09) }
  /// The green as words and thin marks: itself on the dark, the dark green (AA) on the light.
  var green: Color { dark ? Palette.green : Color(red: 0x3E / 255, green: 0x6B / 255, blue: 0x00 / 255) }
  var attention: Color { dark ? Palette.attention : Color(red: 0x9A / 255, green: 0x5B / 255, blue: 0x00 / 255) }
  var error: Color { dark ? Palette.error : Color(red: 0xC4 / 255, green: 0x2B / 255, blue: 0x30 / 255) }
  /// A quiet button's plate.
  var plate: Color { dark ? Color.white.opacity(0.10) : Color.black.opacity(0.06) }
  var plateLine: Color { dark ? Color.white.opacity(0.10) : Color.black.opacity(0.08) }

  /// Where the work is, as a color: green at work, amber waiting on the person, red when it didn't finish.
  func tone(_ phase: String) -> Color {
    switch phase {
    case "wait": return attention
    case "failed": return error
    case "stopped", "queued": return text2
    default: return green
    }
  }

  /// The glow under the card, in full color on both themes (it is light, not words).
  func glow(_ phase: String) -> Color {
    switch phase {
    case "wait": return Palette.attention
    case "failed": return Palette.error
    case "stopped": return text3
    default: return Palette.green
    }
  }
}

/// The face's look by where the work is: the avatar kit's own states (`faceLookOf` in the app).
enum FaceLook {
  static func of(_ phase: String) -> String {
    switch phase {
    case "work", "queued": return "trabalhando"
    case "wait": return "pedindo"
    case "done": return "terminou"
    default: return "ok"
    }
  }
}

enum FaceStore {
  private static let cache: NSCache<NSString, UIImage> = {
    let cache = NSCache<NSString, UIImage>()
    cache.countLimit = 24
    cache.totalCostLimit = 2 * 1024 * 1024
    return cache
  }()

  /// The app group the app shares with its extensions: `group.<the app's bundle id>`.
  static var group: String? {
    guard let id = Bundle.main.bundleIdentifier else { return nil }
    // The extension's id is the app's plus `.live`; the app's own is the app's.
    let app = id.hasSuffix(".live") ? String(id.dropLast(".live".count)) : id
    return "group.\(app)"
  }

  /// `<agentId>-<look>-<dark|light>.png`, the name the app leaves each face under (`faceFile` in the app).
  static func file(_ agentId: String, look: String, dark: Bool) -> String {
    "\(agentId.lowercased())-\(look)-\(dark ? "dark" : "light").png"
  }

  static func image(agentId: String, look: String, dark: Bool, maxPixelSize: Int = 120) -> UIImage? {
    guard !agentId.isEmpty, !agentId.contains("/"), let group,
      let folder = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)?
        .appendingPathComponent("live")
    else { return nil }
    let pixels = max(32, maxPixelSize)
    // The look asked for, else the same agent's still face: never another agent's.
    for name in [file(agentId, look: look, dark: dark), file(agentId, look: "ok", dark: dark)] {
      let url = folder.appendingPathComponent(name)
      guard FileManager.default.fileExists(atPath: url.path) else { continue }
      let mtime = Int((try? url.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate?.timeIntervalSince1970 ?? 0)
      let key = "\(url.path)#\(mtime)#\(pixels)" as NSString
      if let cached = cache.object(forKey: key) { return cached }
      guard let image = downsample(url: url, maxPixelSize: pixels) ?? UIImage(contentsOfFile: url.path) else {
        continue
      }
      let cost = image.cgImage.map { $0.bytesPerRow * $0.height } ?? (pixels * pixels * 4)
      cache.setObject(image, forKey: key, cost: cost)
      return image
    }
    return nil
  }

  private static func downsample(url: URL, maxPixelSize: Int) -> UIImage? {
    let sourceOptions: [CFString: Any] = [kCGImageSourceShouldCache: false]
    guard let source = CGImageSourceCreateWithURL(url as CFURL, sourceOptions as CFDictionary) else {
      return nil
    }
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceShouldCacheImmediately: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
    ]
    guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
      return nil
    }
    return UIImage(cgImage: cgImage)
  }
}

/// The agent's face, as the app drew it; without one, its initial on its color (never a made-up picture).
struct AgentFace: View {
  let agentId: String
  let name: String
  let color: String
  let look: String
  let dark: Bool
  let size: CGFloat

  var body: some View {
    if let image = FaceStore.image(agentId: agentId, look: look, dark: dark, maxPixelSize: Int(ceil(size * 3))) {
      Image(uiImage: image)
        .resizable()
        .interpolation(.high)
        .scaledToFit()
        .frame(width: size, height: size)
        .shadow(color: .black.opacity(dark ? 0.45 : 0.18), radius: size * 0.1, y: size * 0.08)
    } else {
      RoundedRectangle(cornerRadius: size * 0.3, style: .continuous)
        .fill(Palette.color(hex: color) ?? Palette.green)
        .frame(width: size * 0.86, height: size * 0.86)
        .overlay(
          Text(String(name.prefix(1)).uppercased())
            .font(.system(size: size * 0.4, weight: .bold, design: .rounded))
            .foregroundStyle(Color(red: 0.04, green: 0.04, blue: 0.04))
        )
        .frame(width: size, height: size)
    }
  }
}

/// Faces side by side, overlapping: the agents at work together, the first in front.
struct StackedFaces: View {
  let ids: [String]
  let look: String
  let dark: Bool
  let size: CGFloat

  var body: some View {
    HStack(spacing: -size * 0.32) {
      ForEach(Array(ids.prefix(3).enumerated()), id: \.offset) { index, id in
        AgentFace(agentId: id, name: "", color: "", look: look, dark: dark, size: size)
          .zIndex(Double(3 - index))
      }
    }
  }
}

/// The green light under the card: the same as under the app's bars.
struct Glow: View {
  let color: Color
  var inset: CGFloat = 56

  var body: some View {
    Capsule()
      .fill(LinearGradient(colors: [color.opacity(0), color, color.opacity(0)], startPoint: .leading, endPoint: .trailing))
      .frame(height: 2)
      .shadow(color: color.opacity(0.9), radius: 6)
      .padding(.horizontal, inset)
  }
}

/// A plan's steps as segments: done in green, the one under way half lit, the rest the track.
struct StepSegments: View {
  let done: Int
  let total: Int
  /// A step is under way (the plan's line names it).
  let now: Bool
  let ink: Ink

  var body: some View {
    HStack(spacing: 4) {
      ForEach(0..<max(1, min(total, 12)), id: \.self) { i in
        if i < done {
          Capsule()
            .fill(ink.green)
            .shadow(color: Palette.green.opacity(ink.dark ? 0.5 : 0), radius: 4)
            .frame(height: 4)
        } else if i == done && now {
          GeometryReader { geo in
            ZStack(alignment: .leading) {
              Capsule().fill(ink.track)
              Capsule().fill(ink.green).frame(width: geo.size.width * 0.5)
            }
          }
          .frame(height: 4)
        } else {
          Capsule()
            .fill(ink.track)
            .frame(height: 4)
        }
      }
    }
  }
}

/// A ring of the plan's steps: done of all, in green.
struct StepRing: View {
  let fraction: Double
  let color: Color

  var body: some View {
    ZStack {
      Circle().stroke(Color.white.opacity(0.16), lineWidth: 2.5)
      Circle()
        .trim(from: 0, to: min(1, max(0.06, fraction)))
        .stroke(color, style: StrokeStyle(lineWidth: 2.5, lineCap: .round))
        .rotationEffect(.degrees(-90))
    }
    .frame(width: 18, height: 18)
  }
}

/// A round mark: ✓ done, ✕ didn't finish, a hand when it waits on the person.
struct RoundMark: View {
  let symbol: String
  let fill: Color
  let size: CGFloat

  var body: some View {
    Circle()
      .fill(fill)
      .frame(width: size, height: size)
      .overlay(
        Image(systemName: symbol)
          .font(.system(size: size * 0.52, weight: .heavy))
          .foregroundStyle(Color(red: 0.05, green: 0.08, blue: 0))
      )
  }
}

extension WidgetConfiguration {
  /// Opts a Live Activity into the Apple Watch Smart Stack (watchOS 11+ / iOS 18+) with a dedicated `.small` layout
  /// instead of the system's scaled-down lock-screen mirror. Safe on iOS 16.4+.
  @MainActor func watchSmartStack() -> some WidgetConfiguration {
    if #available(iOS 18.0, *) {
      return supplementalActivityFamilies([.small])
    } else {
      return self
    }
  }
}
