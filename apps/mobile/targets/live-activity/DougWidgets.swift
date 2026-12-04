import SwiftUI
import WidgetKit

/// The widget extension's entry: an agent at work (docs/adr/doug-0021-lock-screen.md), a voice call, and the widgets and
/// controls that call an agent (docs/adr/doug-0126-talk-from-the-button.md).
@main
struct DougWidgets: WidgetBundle {
  var body: some Widget {
    DougLiveActivity()
    DougCallActivity()
    DougTalkWidget()
    DougDictateWidget()
    if #available(iOS 18.0, *) {
      DougTalkControl()
      DougDictateControl()
    }
  }
}
