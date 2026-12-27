import ExpoModulesCore
import ImageIO
import UIKit
import Vision

/// Baixar (src/features/files/device-files.ts): the system's "Save to Files" with a copy of the file, so the person
/// picks the place (Downloads, this iPhone, iCloud Drive) and no permission is asked. Android's side saves to Downloads.
public class DeviceFilesModule: Module {
  private static let ocrQueue = DispatchQueue(
    label: "app.dougbot.devicefiles.ocr", qos: .userInitiated, attributes: .concurrent)
  private static let maxOcrPixelSize = 2560

  private var session: ExportSession?

  public func definition() -> ModuleDefinition {
    Name("DeviceFiles")

    AsyncFunction("printLines") { (url: URL) -> [[String: Any]] in
      guard url.isFileURL else { throw CocoaError(.fileReadUnsupportedScheme) }
      return try autoreleasepool {
        let request = VNRecognizeTextRequest()
        request.recognitionLanguages = ["pt-BR", "en-US"]
        let handler: VNImageRequestHandler
        if let image = Self.downsampledImage(at: url, maxPixelSize: Self.maxOcrPixelSize) {
          handler = VNImageRequestHandler(cgImage: image, options: [:])
        } else {
          handler = VNImageRequestHandler(url: url, options: [:])
        }
        try handler.perform([request])
        return (request.results ?? []).compactMap { observation -> [String: Any]? in
          guard let text = observation.topCandidates(1).first?.string else { return nil }
          let bounds = observation.boundingBox
          return ["text": text, "left": bounds.minX, "right": bounds.maxX,
                  "top": 1 - bounds.maxY, "bottom": 1 - bounds.minY]
        }
      }
    }.runOnQueue(Self.ocrQueue)

    // True once saved, false when the person closed the picker. `name` and `mime` are Android's: iOS takes the name
    // and the type from the file itself.
    AsyncFunction("save") { (url: URL, _: String, _: String, promise: Promise) in
      guard self.session == nil else {
        promise.reject("ERR_DEVICE_FILES_BUSY", "A file is already being saved")
        return
      }
      guard let top = self.appContext?.utilities?.currentViewController() else {
        promise.reject("ERR_DEVICE_FILES", "No screen to show the picker on")
        return
      }
      let picker = UIDocumentPickerViewController(forExporting: [url], asCopy: true)
      let session = ExportSession { [weak self] saved in
        self?.session = nil
        promise.resolve(saved)
      }
      self.session = session
      picker.delegate = session
      top.present(picker, animated: true)
    }.runOnQueue(.main)
  }

  /// Decodes oversized photos directly to a bounded CGImage (EXIF orientation applied) before Vision OCR,
  /// preserving normalized [0, 1] bounding boxes while avoiding full 12-48 MP bitmap decodes.
  private static func downsampledImage(at url: URL, maxPixelSize: Int) -> CGImage? {
    let sourceOptions: [CFString: Any] = [kCGImageSourceShouldCache: false]
    guard let source = CGImageSourceCreateWithURL(url as CFURL, sourceOptions as CFDictionary) else {
      return nil
    }
    if let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
      let width = props[kCGImagePropertyPixelWidth] as? Int,
      let height = props[kCGImagePropertyPixelHeight] as? Int,
      max(width, height) <= maxPixelSize
    {
      return nil
    }
    let thumbnailOptions: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceShouldCacheImmediately: true,
      kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
    ]
    return CGImageSourceCreateThumbnailAtIndex(source, 0, thumbnailOptions as CFDictionary)
  }
}

private final class ExportSession: NSObject, UIDocumentPickerDelegate {
  private let onEnd: (Bool) -> Void

  init(onEnd: @escaping (Bool) -> Void) {
    self.onEnd = onEnd
  }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    onEnd(!urls.isEmpty)
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    onEnd(false)
  }
}
