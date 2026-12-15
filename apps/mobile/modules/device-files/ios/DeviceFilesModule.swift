import ExpoModulesCore
import UIKit
import Vision

/// Baixar (src/features/files/device-files.ts): the system's "Save to Files" with a copy of the file, so the person
/// picks the place (Downloads, this iPhone, iCloud Drive) and no permission is asked. Android's side saves to Downloads.
public class DeviceFilesModule: Module {
  private var session: ExportSession?

  public func definition() -> ModuleDefinition {
    Name("DeviceFiles")

    AsyncFunction("printLines") { (url: URL) -> [[String: Any]] in
      guard url.isFileURL else { throw CocoaError(.fileReadUnsupportedScheme) }
      let request = VNRecognizeTextRequest()
      request.recognitionLanguages = ["pt-BR", "en-US"]
      try VNImageRequestHandler(url: url, options: [:]).perform([request])
      return (request.results ?? []).compactMap { observation -> [String: Any]? in
        guard let text = observation.topCandidates(1).first?.string else { return nil }
        let bounds = observation.boundingBox
        return ["text": text, "left": bounds.minX, "right": bounds.maxX,
                "top": 1 - bounds.maxY, "bottom": 1 - bounds.minY]
      }
    }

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
