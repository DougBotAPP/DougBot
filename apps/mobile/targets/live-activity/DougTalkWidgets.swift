import AppIntents
import SwiftUI
import WidgetKit

// Talk and Dictate on the lock screen and the home screen, and as controls (iOS 18)
// (docs/adr/doug-0126-talk-from-the-button.md). A tap opens the app on a link this phone proves (`DougTalk.url`).

struct DougTalkEntry: TimelineEntry {
  let date: Date
  let agentName: String?
}

struct DougTalkProvider: TimelineProvider {
  private var entry: DougTalkEntry { DougTalkEntry(date: Date(), agentName: DougTalk.config?.agentName) }
  func placeholder(in context: Context) -> DougTalkEntry { DougTalkEntry(date: Date(), agentName: nil) }
  func getSnapshot(in context: Context, completion: @escaping (DougTalkEntry) -> Void) { completion(entry) }
  func getTimeline(in context: Context, completion: @escaping (Timeline<DougTalkEntry>) -> Void) {
    // The app reloads it when the choice changes.
    completion(Timeline(entries: [entry], policy: .never))
  }
}

private struct TalkFace: View {
  @Environment(\.widgetFamily) private var family
  let entry: DougTalkEntry
  let symbol: String
  let title: LocalizedStringKey
  let mode: String?

  var body: some View {
    content.widgetURL(DougTalk.url(mode: mode)).accessibilityLabel(Text(title, tableName: "DougTalk"))
  }

  @ViewBuilder private var content: some View {
    switch family {
    case .accessoryCircular:
      ZStack {
        AccessoryWidgetBackground()
        Image(systemName: symbol).font(.system(size: 24, weight: .semibold))
      }
      .background(clear: true)
    case .accessoryRectangular:
      HStack(spacing: 8) {
        Image(systemName: symbol).font(.system(size: 22, weight: .semibold))
        words.frame(maxWidth: .infinity, alignment: .leading)
      }
      .background(clear: true)
    case .accessoryInline:
      Label { Text(title, tableName: "DougTalk") } icon: { Image(systemName: symbol) }
    default:
      VStack(alignment: .leading, spacing: 8) {
        Image(systemName: symbol).font(.system(size: 30, weight: .semibold)).foregroundStyle(Palette.green)
        Spacer(minLength: 0)
        words
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
      .background(clear: false)
    }
  }

  private var words: some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(title, tableName: "DougTalk").font(.system(size: 15, weight: .semibold)).lineLimit(2)
      if let name = entry.agentName {
        Text(name).font(.system(size: 13)).opacity(0.7).lineLimit(1)
      }
    }
  }
}

extension View {
  /// iOS 17 wants a container background; before it, the view paints its own.
  @ViewBuilder fileprivate func background(clear: Bool) -> some View {
    if #available(iOS 17.0, *) {
      containerBackground(for: .widget) { if !clear { Palette.stage } }.foregroundStyle(clear ? .primary : Palette.ink)
    } else if clear {
      self
    } else {
      padding(16).background(Palette.stage).foregroundStyle(Palette.ink)
    }
  }
}

struct DougTalkWidget: Widget {
  var body: some WidgetConfiguration {
    StaticConfiguration(kind: "DougTalk", provider: DougTalkProvider()) { entry in
      TalkFace(entry: entry, symbol: "waveform", title: "talk.title", mode: nil)
    }
    .configurationDisplayName(Text("talk.title", tableName: "DougTalk"))
    .description(Text("talk.description", tableName: "DougTalk"))
    .supportedFamilies([.accessoryCircular, .accessoryRectangular, .accessoryInline, .systemSmall])
  }
}

struct DougDictateWidget: Widget {
  var body: some WidgetConfiguration {
    StaticConfiguration(kind: "DougDictate", provider: DougTalkProvider()) { entry in
      TalkFace(entry: entry, symbol: "mic.fill", title: "dictate.title", mode: "dictate")
    }
    .configurationDisplayName(Text("dictate.title", tableName: "DougTalk"))
    .description(Text("dictate.description", tableName: "DougTalk"))
    .supportedFamilies([.accessoryCircular, .accessoryRectangular, .accessoryInline, .systemSmall])
  }
}

@available(iOS 18.0, *)
struct DougTalkControl: ControlWidget {
  var body: some ControlWidgetConfiguration {
    StaticControlConfiguration(kind: "DougTalkControl") {
      ControlWidgetButton(action: DougTalkIntent()) {
        Label { Text("talk.title", tableName: "DougTalk") } icon: { Image(systemName: "waveform") }
      }
    }
    .displayName(LocalizedStringResource("talk.title", defaultValue: "Talk to Agent", table: "DougTalk"))
  }
}

@available(iOS 18.0, *)
struct DougDictateControl: ControlWidget {
  var body: some ControlWidgetConfiguration {
    StaticControlConfiguration(kind: "DougDictateControl") {
      ControlWidgetButton(action: DougDictateIntent()) {
        Label { Text("dictate.title", tableName: "DougTalk") } icon: { Image(systemName: "mic.fill") }
      }
    }
    .displayName(LocalizedStringResource("dictate.title", defaultValue: "Dictate to Agent", table: "DougTalk"))
  }
}
