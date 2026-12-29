import CoreGraphics
import ExpoModulesCore
import UIKit

/// The stage behind every screen on iOS (src/ui/Stage.tsx): renders the opaque base fill and two smoothstep
/// elliptical radial glows once into a process-wide cached 128x256 CGImage assigned to `layer.contents`.
/// Because `IOSStageView` does not override `draw(_:)`, CoreAnimation allocates zero full-screen CABackingStore
/// memory across all mounted tabs and pushed screens, and rotation/resize is a free GPU quad stretch.
public class StageViewModule: Module {
  public func definition() -> ModuleDefinition {
    Name("AndroidStage")

    View(IOSStageView.self) {
      Prop("baseColor") { (view: IOSStageView, value: String) in
        view.baseColor = value
      }
      Prop("topLeftColor") { (view: IOSStageView, value: String) in
        view.topLeftColor = value
      }
      Prop("topLeftAlpha") { (view: IOSStageView, value: Double) in
        view.topLeftAlpha = value
      }
      Prop("topLeftRx") { (view: IOSStageView, value: Double) in
        view.topLeftRx = value
      }
      Prop("topLeftRy") { (view: IOSStageView, value: Double) in
        view.topLeftRy = value
      }
      Prop("bottomRightColor") { (view: IOSStageView, value: String) in
        view.bottomRightColor = value
      }
      Prop("bottomRightAlpha") { (view: IOSStageView, value: Double) in
        view.bottomRightAlpha = value
      }
      Prop("bottomRightRx") { (view: IOSStageView, value: Double) in
        view.bottomRightRx = value
      }
      Prop("bottomRightRy") { (view: IOSStageView, value: Double) in
        view.bottomRightRy = value
      }

      OnViewDidUpdateProps { (view: IOSStageView) in
        view.applyBackdropIfNeeded()
      }
    }
  }
}

final class IOSStageView: ExpoView {
  private static let bitmapWidth = 128
  private static let bitmapHeight = 256
  private static let maxCacheEntries = 16
  /// Same stop offsets as `STAGE_STOP_OFFSETS` in src/ui/motion/vidro-lima.ts and `AndroidStageView.kt`.
  private static let stopOffsets: [CGFloat] = [0, 0.12, 0.25, 0.38, 0.52, 0.66, 0.78, 0.9, 1]

  private struct BackdropKey: Hashable {
    let baseColor: String
    let topLeftColor: String
    let topLeftAlphaQ: Int
    let topLeftRxQ: Int
    let topLeftRyQ: Int
    let bottomRightColor: String
    let bottomRightAlphaQ: Int
    let bottomRightRxQ: Int
    let bottomRightRyQ: Int
  }

  private struct RGBAColor {
    let r: CGFloat
    let g: CGFloat
    let b: CGFloat
    let a: CGFloat
  }

  @MainActor
  private static var imageCache: [BackdropKey: CGImage] = [:]

  var baseColor: String = "#000000"
  var topLeftColor: String = "#000000"
  var topLeftAlpha: Double = 0
  var topLeftRx: Double = 0
  var topLeftRy: Double = 0
  var bottomRightColor: String = "#000000"
  var bottomRightAlpha: Double = 0
  var bottomRightRx: Double = 0
  var bottomRightRy: Double = 0

  private var appliedKey: BackdropKey?

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    isOpaque = true
    isUserInteractionEnabled = false
    layer.contentsGravity = .resize
    layer.magnificationFilter = .linear
    layer.minificationFilter = .linear
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window != nil && appliedKey == nil {
      applyBackdropIfNeeded()
    }
  }

  @MainActor
  func applyBackdropIfNeeded() {
    let tlAlpha = Self.unit(topLeftAlpha)
    let tlRx = Self.positive(topLeftRx)
    let tlRy = Self.positive(topLeftRy)
    let brAlpha = Self.unit(bottomRightAlpha)
    let brRx = Self.positive(bottomRightRx)
    let brRy = Self.positive(bottomRightRy)

    let key = BackdropKey(
      baseColor: baseColor.trimmingCharacters(in: .whitespacesAndNewlines),
      topLeftColor: topLeftColor.trimmingCharacters(in: .whitespacesAndNewlines),
      topLeftAlphaQ: Self.quantize(tlAlpha),
      topLeftRxQ: Self.quantize(tlRx),
      topLeftRyQ: Self.quantize(tlRy),
      bottomRightColor: bottomRightColor.trimmingCharacters(in: .whitespacesAndNewlines),
      bottomRightAlphaQ: Self.quantize(brAlpha),
      bottomRightRxQ: Self.quantize(brRx),
      bottomRightRyQ: Self.quantize(brRy)
    )
    guard key != appliedKey else { return }

    let base = Self.parseHex(key.baseColor) ?? RGBAColor(r: 0, g: 0, b: 0, a: 1)
    backgroundColor = UIColor(red: base.r, green: base.g, blue: base.b, alpha: 1)

    let image: CGImage?
    if let cached = Self.imageCache[key] {
      image = cached
    } else if let rendered = Self.renderBackdrop(
      base: base,
      topLeftColor: Self.parseHex(key.topLeftColor),
      topLeftAlpha: tlAlpha,
      topLeftRx: tlRx,
      topLeftRy: tlRy,
      bottomRightColor: Self.parseHex(key.bottomRightColor),
      bottomRightAlpha: brAlpha,
      bottomRightRx: brRx,
      bottomRightRy: brRy
    ) {
      if Self.imageCache.count >= Self.maxCacheEntries {
        Self.imageCache.removeAll(keepingCapacity: true)
      }
      Self.imageCache[key] = rendered
      image = rendered
    } else {
      image = nil
    }

    layer.contents = image
    appliedKey = key
  }

  private static func renderBackdrop(
    base: RGBAColor,
    topLeftColor: RGBAColor?,
    topLeftAlpha: CGFloat,
    topLeftRx: CGFloat,
    topLeftRy: CGFloat,
    bottomRightColor: RGBAColor?,
    bottomRightAlpha: CGFloat,
    bottomRightRx: CGFloat,
    bottomRightRy: CGFloat
  ) -> CGImage? {
    let width = bitmapWidth
    let height = bitmapHeight
    let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGImageAlphaInfo.noneSkipLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue

    guard let ctx = CGContext(
      data: nil,
      width: width,
      height: height,
      bitsPerComponent: 8,
      bytesPerRow: width * 4,
      space: colorSpace,
      bitmapInfo: bitmapInfo
    ) else {
      return nil
    }

    let fw = CGFloat(width)
    let fh = CGFloat(height)

    // Flip Y so (0, 0) maps to top-left of CALayer.contents and (width, height) to bottom-right.
    ctx.translateBy(x: 0, y: fh)
    ctx.scaleBy(x: 1, y: -1)

    ctx.setFillColor(red: base.r, green: base.g, blue: base.b, alpha: 1)
    ctx.fill(CGRect(x: 0, y: 0, width: fw, height: fh))

    if let tl = topLeftColor {
      drawGlow(
        in: ctx,
        colorSpace: colorSpace,
        color: tl,
        peak: topLeftAlpha,
        cx: 0,
        cy: 0,
        rx: max(1, fw * topLeftRx),
        ry: max(1, fh * topLeftRy)
      )
    }

    if let br = bottomRightColor {
      drawGlow(
        in: ctx,
        colorSpace: colorSpace,
        color: br,
        peak: bottomRightAlpha,
        cx: fw,
        cy: fh,
        rx: max(1, fw * bottomRightRx),
        ry: max(1, fh * bottomRightRy)
      )
    }

    return ctx.makeImage()
  }

  private static func drawGlow(
    in ctx: CGContext,
    colorSpace: CGColorSpace,
    color: RGBAColor,
    peak: CGFloat,
    cx: CGFloat,
    cy: CGFloat,
    rx: CGFloat,
    ry: CGFloat
  ) {
    guard peak > 0, color.a > 0 else { return }

    var components: [CGFloat] = []
    components.reserveCapacity(stopOffsets.count * 4)
    for offset in stopOffsets {
      let inv = 1.0 - offset
      let falloff = inv * inv * (3.0 - 2.0 * inv)
      let alpha = offset >= 1.0 ? 0.0 : peak * color.a * falloff
      components.append(color.r)
      components.append(color.g)
      components.append(color.b)
      components.append(alpha)
    }

    guard let gradient = CGGradient(
      colorSpace: colorSpace,
      colorComponents: components,
      locations: stopOffsets,
      count: stopOffsets.count
    ) else {
      return
    }

    ctx.saveGState()
    ctx.translateBy(x: cx, y: cy)
    ctx.scaleBy(x: rx, y: ry)
    ctx.drawRadialGradient(
      gradient,
      startCenter: .zero,
      startRadius: 0,
      endCenter: .zero,
      endRadius: 1,
      options: [.drawsAfterEndLocation]
    )
    ctx.restoreGState()
  }

  private static func parseHex(_ raw: String) -> RGBAColor? {
    let hex = raw.hasPrefix("#") ? String(raw.dropFirst()) : raw
    guard let value = UInt64(hex, radix: 16) else { return nil }
    switch hex.count {
    case 3:
      let r = CGFloat((value >> 8) & 0xF) / 15.0
      let g = CGFloat((value >> 4) & 0xF) / 15.0
      let b = CGFloat(value & 0xF) / 15.0
      return RGBAColor(r: r, g: g, b: b, a: 1)
    case 6:
      let r = CGFloat((value >> 16) & 0xFF) / 255.0
      let g = CGFloat((value >> 8) & 0xFF) / 255.0
      let b = CGFloat(value & 0xFF) / 255.0
      return RGBAColor(r: r, g: g, b: b, a: 1)
    case 8:
      let a = CGFloat((value >> 24) & 0xFF) / 255.0
      let r = CGFloat((value >> 16) & 0xFF) / 255.0
      let g = CGFloat((value >> 8) & 0xFF) / 255.0
      let b = CGFloat(value & 0xFF) / 255.0
      return RGBAColor(r: r, g: g, b: b, a: a)
    default:
      return nil
    }
  }

  private static func unit(_ value: Double) -> CGFloat {
    guard value.isFinite else { return 0 }
    return CGFloat(min(max(value, 0), 1))
  }

  private static func positive(_ value: Double) -> CGFloat {
    guard value.isFinite, value > 0 else { return 0 }
    return CGFloat(value)
  }

  private static func quantize(_ value: CGFloat) -> Int {
    Int((value * 10_000).rounded())
  }
}
