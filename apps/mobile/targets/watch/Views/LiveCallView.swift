import SwiftUI

/// The call (docs/adr/doug-0170-apple-watch.md §3), over everything while one is open: the face in the middle while it
/// opens and while nobody has said anything yet, then the words as they're said with the face gone up to the corner
/// (a tap brings it back). Mute, hang up and hush at the bottom; the walkie-talkie, the way out when there is no live
/// voice, and what went wrong in the same look. On the always-on display it shows only where the call is (§4).
struct LiveCallView: View {
  @EnvironmentObject private var store: WatchStore
  @Environment(\.isLuminanceReduced) private var isLuminanceReduced

  @State private var orbMode = false
  @State private var showOptions = false
  @State private var showApprovals = false

  private var t: WatchStrings { WatchStrings(locale: store.locale) }
  private var agent: WatchAgent? { store.callAgent ?? store.selectedAgent }
  private var accent: Color { WatchTheme.agentColor(agent) }
  private var agentName: String {
    let name = agent?.name ?? ""
    return name.isEmpty ? t.agentFallbackName : name
  }

  /// The words take the screen once there are any, unless the person asked for the face.
  private var showsTranscript: Bool { !store.transcript.isEmpty && !orbMode }

  var body: some View {
    ZStack {
      WatchStageCanvas(accent: accent, dimmed: isLuminanceReduced)
      if isLuminanceReduced {
        alwaysOn
      } else {
        stage
      }
    }
    .onChange(of: store.transcript.isEmpty) { _, empty in
      if empty { orbMode = false }
    }
    .sheet(isPresented: $showOptions) {
      callOptions
        .environmentObject(store)
        .environmentObject(store.audioMeter)
        .tint(WatchTheme.clear)
    }
    .sheet(isPresented: $showApprovals) {
      CommandCenterView()
        .environmentObject(store)
        .environmentObject(store.audioMeter)
        .tint(WatchTheme.clear)
    }
  }

  @ViewBuilder private var stage: some View {
    switch store.callState {
    case .walkieRecording, .walkieSending:
      walkie
    case .offerFallback:
      fallback
    case .failed(let message):
      failure(message)
    case .idle:
      Color.clear
    default:
      liveSession
    }
  }

  // MARK: Always on

  /// Reduced luminance: no words, no names, no work; only the dimmed orb with the mark of where the call is, on
  /// black.
  private var alwaysOn: some View {
    WatchVoiceOrb(color: WatchTheme.ink2, orbSize: 84, isDimmed: true) {
      Image(systemName: store.callState.isWalkie ? "waveform" : "phone.fill")
        .font(.system(size: 24, weight: .semibold))
        .foregroundStyle(Color.white.opacity(0.45))
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .accessibilityElement()
    .accessibilityLabel(store.callState.isWalkie ? t.recording : t.onCall)
  }

  // MARK: Live session (connecting, orb, transcript)

  private var isConnecting: Bool { store.callState == .connecting }

  private var liveSession: some View {
    ZStack {
      LiveAuroraGlow(color: WatchTheme.lime, fixedLevel: isConnecting ? 0.1 : nil)
      VStack(spacing: 0) {
        if !isConnecting { topLine }
        if isConnecting {
          connectingBody
        } else if showsTranscript {
          transcript
        } else {
          orb
        }
        dock
      }
    }
    .ignoresSafeArea(edges: .bottom)
  }

  private var connectingBody: some View {
    VStack(spacing: 0) {
      Spacer(minLength: 0)
      ZStack {
        WatchRippleRings(color: accent, size: 92)
        WatchVoiceOrb(color: accent, orbSize: 92) {
          WatchDougFace(agent: agent, store: store, size: 64, mood: .listening)
        }
      }
      Text(t.connecting.uppercased())
        .font(WatchTheme.eyebrow(10))
        .tracking(1.2)
        .foregroundStyle(WatchTheme.ink2)
        .padding(.top, 12)
      Spacer(minLength: 0)
    }
  }

  /// One compact line: the face in the corner (in transcript mode), then the agent's name, the approvals waiting and
  /// the time side by side; the right edge stays clear of the crown's scroll bar.
  private var topLine: some View {
    HStack(alignment: .center, spacing: 6) {
      if showsTranscript {
        Button {
          WatchHaptics.tap()
          orbMode = true
        } label: {
          LiveAgentOrb(
            agent: agent, store: store, accent: accent, orbSize: 24, faceSize: 18,
            mood: WatchFaceMood.of(call: store.callState), isDimmed: true)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(t.showOrb)
      } else if !store.transcript.isEmpty {
        Button {
          WatchHaptics.tap()
          orbMode = false
        } label: {
          Image(systemName: "text.alignleft")
        }
        .buttonStyle(WatchGlassCircleStyle(size: 24, fill: WatchTheme.clear))
        .accessibilityLabel(t.showTranscript)
      }
      Spacer(minLength: 4)
      HStack(spacing: 5) {
        Text(agentName)
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(WatchTheme.ink)
          .lineLimit(1)
          .minimumScaleFactor(0.7)
        if store.pendingApprovalsCount > 0 {
          approvalsChip
        }
        if let startedAt = store.callStartedAt {
          Text(startedAt, style: .timer)
            .font(WatchTheme.eyebrow(10))
            .foregroundStyle(WatchTheme.ink2)
            .lineLimit(1)
            .fixedSize()
        }
      }
    }
    .padding(.horizontal, 6)
    .padding(.trailing, 8)
    .frame(minHeight: 24)
  }

  private var approvalsChip: some View {
    Button {
      WatchHaptics.tap()
      showApprovals = true
    } label: {
      HStack(spacing: 3) {
        Image(systemName: "checkmark.shield.fill")
          .font(.system(size: 8.5, weight: .bold))
        Text("\(store.pendingApprovalsCount)")
          .font(.system(size: 9.5, weight: .bold, design: .monospaced))
      }
      .foregroundStyle(WatchTheme.amber)
      .padding(.horizontal, 4)
      .padding(.vertical, 1)
      .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(WatchTheme.amber.opacity(0.14)))
      .overlay(
        RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(WatchTheme.amber.opacity(0.4), lineWidth: 0.5))
    }
    .buttonStyle(.plain)
    .accessibilityLabel(t.approvalsCount(store.pendingApprovalsCount))
  }

  /// Phase 2: the face in its orb, reacting to the voice, the voice's bars and where the call is under it.
  private var orb: some View {
    VStack(spacing: 3) {
      Spacer(minLength: 0)
      LiveAgentOrb(
        agent: agent, store: store, accent: accent, orbSize: 66, faceSize: 48,
        mood: WatchFaceMood.of(call: store.callState), isDimmed: false)
      if store.isWorking, let delegation = store.activeDelegationText {
        delegationPill(delegation)
      } else {
        if store.callState != .muted {
          LiveWaveform(height: 14)
        }
        HStack(spacing: 5) {
          Circle()
            .fill(store.callState == .muted ? WatchTheme.crimson : WatchTheme.lime)
            .frame(width: 5, height: 5)
            .shadow(color: store.callState == .muted ? WatchTheme.crimson : WatchTheme.lime, radius: 3)
          Text(stateWords.uppercased())
            .font(WatchTheme.eyebrow(10))
            .tracking(1.2)
            .foregroundStyle(store.callState == .muted ? WatchTheme.crimson : WatchTheme.ink2)
            .contentTransition(.opacity)
        }
      }
      Spacer(minLength: 0)
    }
    .frame(maxWidth: .infinity)
  }

  private var stateWords: String {
    switch store.callState {
    case .speaking: return t.speaking
    case .working: return t.workingOnIt
    case .muted: return t.muted
    default: return store.isListenSession ? t.speaking : t.listening
    }
  }

  /// Phase 3: the words, edge to edge, newest at the bottom; the crown scrolls them.
  private var transcript: some View {
    ScrollViewReader { proxy in
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 8) {
          ForEach(store.transcript) { line in
            transcriptLine(line)
              .id(line.id)
          }
          Color.clear.frame(height: 4).id("transcript-end")
        }
        .padding(.horizontal, 8)
        .padding(.top, 4)
      }
      .scrollIndicators(.hidden)
      .onAppear { proxy.scrollTo("transcript-end", anchor: .bottom) }
      .onChange(of: store.transcript.last?.text) { _, _ in
        proxy.scrollTo("transcript-end", anchor: .bottom)
      }
      .onChange(of: store.transcript.count) { _, _ in
        proxy.scrollTo("transcript-end", anchor: .bottom)
      }
    }
  }

  @ViewBuilder private func transcriptLine(_ line: WatchTranscriptLine) -> some View {
    if line.isDelegation {
      delegationPill(line.text.isEmpty ? t.workingOnIt : line.text)
    } else if line.who == .system {
      Text(line.text)
        .font(.system(size: 12, weight: .medium))
        .foregroundStyle(WatchTheme.ink3)
        .frame(maxWidth: .infinity, alignment: .leading)
    } else {
      Text(line.text)
        .font(.system(size: 14, weight: .medium))
        .lineSpacing(1.5)
        .foregroundStyle(line.who == .agent ? WatchTheme.transcriptAgent : WatchTheme.transcriptMe)
        .frame(maxWidth: .infinity, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  /// Work handed over mid-call, as a glass card with the green dot: it goes on after the call ends.
  private func delegationPill(_ text: String) -> some View {
    HStack(spacing: 6) {
      Circle()
        .fill(WatchTheme.lime)
        .frame(width: 5, height: 5)
        .shadow(color: WatchTheme.lime, radius: 3)
      Text(text)
        .font(.system(size: 12, weight: .semibold))
        .foregroundStyle(WatchTheme.ink)
        .lineLimit(2)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 7)
    .watchGlassCard(cornerRadius: 14)
    .overlay(alignment: .bottom) {
      WatchBottomGlow(color: WatchTheme.lime, intensity: 0.7)
        .padding(.horizontal, 14)
    }
  }

  // MARK: The dock

  private var dock: some View {
    HStack(alignment: .center, spacing: 0) {
      if store.isListenSession {
        Color.clear.frame(width: 32, height: 32)
      } else {
        Button {
          store.toggleMute()
        } label: {
          Image(systemName: store.isMuted ? "mic.slash.fill" : "mic.fill")
        }
        .buttonStyle(
          WatchGlassCircleStyle(
            size: 32, tint: store.isMuted ? WatchTheme.crimson.opacity(0.32) : nil,
            foreground: store.isMuted ? .white : WatchTheme.ink, fill: WatchTheme.clear)
        )
        .disabled(store.callState == .connecting)
        .opacity(store.callState == .connecting ? 0.5 : 1)
        .accessibilityLabel(store.isMuted ? t.unmute : t.mute)
      }

      Spacer(minLength: 6)

      Button {
        store.endCall()
      } label: {
        Image(systemName: "phone.down.fill")
      }
      .buttonStyle(WatchSolidCircleStyle(size: 38))
      .accessibilityLabel(t.hangUp)

      Spacer(minLength: 6)

      if store.callState == .speaking {
        Button {
          store.hushAgent()
        } label: {
          Image(systemName: "hand.raised.fill")
        }
        .buttonStyle(WatchGlassCircleStyle(size: 32, fill: WatchTheme.clear))
        .accessibilityLabel(t.hushAgent)
      } else {
        Button {
          WatchHaptics.tap()
          showOptions = true
        } label: {
          Image(systemName: "speaker.wave.2.fill")
        }
        .buttonStyle(WatchGlassCircleStyle(size: 32, fill: WatchTheme.clear))
        .accessibilityLabel(t.callOptions)
      }
    }
    .padding(.horizontal, 12)
    .padding(.top, 4)
    .padding(.bottom, 10)
  }

  private var callOptions: some View {
    NavigationStack {
      callOptionsList
    }
  }

  private var callOptionsList: some View {
    List {
      if let startedAt = store.callStartedAt {
        HStack {
          Text(t.elapsed.uppercased())
            .font(WatchTheme.eyebrow(10))
            .tracking(1.2)
            .foregroundStyle(WatchTheme.ink3)
          Spacer()
          Text(startedAt, style: .timer)
            .font(.system(size: 14, weight: .medium, design: .monospaced))
            .foregroundStyle(WatchTheme.ink)
        }
        .watchGlassRow()
      }
      Button {
        showOptions = false
        store.handoffCallToPhone()
      } label: {
        Label(t.continueOnPhone, systemImage: "iphone")
          .foregroundStyle(WatchTheme.ink)
      }
      .watchGlassRow()
      Button {
        store.hushAgent()
        showOptions = false
      } label: {
        Label(t.hushAgent, systemImage: "hand.raised.fill")
          .foregroundStyle(WatchTheme.ink)
      }
      .watchGlassRow()
      .disabled(!store.callState.isLive || store.callState == .connecting)
    }
    .scrollContentBackground(.hidden)
    .containerBackground(for: .navigation) { WatchStageCanvas(accent: accent) }
    .navigationTitle(t.callOptions)
  }

  // MARK: Walkie-talkie

  private var walkie: some View {
    let sending = store.callState == .walkieSending
    return ZStack {
      LiveAuroraGlow(color: sending ? WatchTheme.lime : WatchTheme.crimson, fixedLevel: sending ? 0 : nil)
      VStack(spacing: 6) {
        walkieHeader(sending: sending)

        Spacer(minLength: 0)

        if sending {
          ProgressView()
            .tint(WatchTheme.lime)
          Text(t.sending.uppercased())
            .font(WatchTheme.eyebrow(10))
            .tracking(1.2)
            .foregroundStyle(WatchTheme.ink2)
        } else {
          LiveRecordingMeter()
        }

        Spacer(minLength: 0)

        if !sending {
          HStack(spacing: 6) {
            Button(t.cancel) {
              store.cancelWalkie()
            }
            .buttonStyle(WatchCapsuleStyle(kind: .glass, height: 32))
            Button(t.send) {
              Task { await store.stopAndSendWalkie() }
            }
            .buttonStyle(WatchCapsuleStyle(kind: .lime, height: 32))
          }
          .padding(.horizontal, 14)
          .padding(.bottom, 12)
        }
      }
    }
    .ignoresSafeArea(edges: .bottom)
  }

  /// Over the recording: the question being answered, else who the audio goes to and the time.
  @ViewBuilder private func walkieHeader(sending: Bool) -> some View {
    if let question = store.walkieQuestion {
      VStack(spacing: 2) {
        Text(t.answeringQuestion.uppercased())
          .font(WatchTheme.eyebrow(9))
          .tracking(1)
          .foregroundStyle(WatchTheme.amber)
          .lineLimit(1)
        Text(question.text)
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(WatchTheme.ink)
          .lineLimit(2)
          .multilineTextAlignment(.center)
      }
      .padding(.horizontal, 10)
    } else {
      HStack(spacing: 6) {
        Text(t.audioTo(agentName))
          .font(.system(size: 13, weight: .bold))
          .foregroundStyle(WatchTheme.ink)
          .lineLimit(1)
          .minimumScaleFactor(0.7)
        if let startedAt = store.callStartedAt, !sending {
          Text(startedAt, style: .timer)
            .font(.system(size: 11, weight: .medium, design: .monospaced))
            .foregroundStyle(WatchTheme.ink2)
            .fixedSize()
        }
      }
      .padding(.horizontal, 10)
    }
  }

  // MARK: No live voice here, and what went wrong

  private var fallback: some View {
    ZStack {
      WatchAuroraGlow(color: WatchTheme.amber, level: 0)
      ScrollView {
        VStack(spacing: 8) {
          WatchVoiceOrb(color: accent, orbSize: 64) {
            WatchDougFace(agent: agent, store: store, size: 46, mood: .waiting)
          }
          Text(t.fallbackTitle)
            .font(.system(size: 15, weight: .bold))
            .foregroundStyle(WatchTheme.ink)
            .multilineTextAlignment(.center)
          Text(t.fallbackBody)
            .font(.system(size: 12))
            .foregroundStyle(WatchTheme.ink2)
            .multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)
          if store.canUseVoiceMessages {
            Button {
              let target = agent
              Task { await store.startWalkieRecording(agent: target) }
            } label: {
              Label(t.recordNote, systemImage: "waveform")
            }
            .buttonStyle(WatchCapsuleStyle(kind: .lime, height: 36))
          }
          Button {
            store.handoffCallToPhone()
          } label: {
            Label(t.continueOnPhone, systemImage: "iphone")
          }
          .buttonStyle(WatchCapsuleStyle(kind: .glass, height: 36))
          Button(t.close) {
            store.endCall()
          }
          .buttonStyle(WatchCapsuleStyle(kind: .glass, height: 32))
        }
        .padding(.horizontal, 6)
        .padding(.bottom, 8)
      }
    }
  }

  private func failure(_ message: String) -> some View {
    ZStack {
      WatchAuroraGlow(color: WatchTheme.crimson, level: 0)
      ScrollView {
        VStack(spacing: 8) {
          WatchVoiceOrb(color: WatchTheme.crimson, orbSize: 60) {
            WatchDougFace(agent: agent, store: store, size: 42, mood: .waiting)
          }
          Text(t.failedTitle)
            .font(.system(size: 15, weight: .bold))
            .foregroundStyle(WatchTheme.ink)
            .multilineTextAlignment(.center)
          Text(message)
            .font(.system(size: 12))
            .foregroundStyle(WatchTheme.ink2)
            .multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)
            .padding(10)
            .frame(maxWidth: .infinity)
            .watchGlassCard(cornerRadius: 14, tint: WatchTheme.crimson.opacity(0.08))
          Button {
            let target = agent
            Task { await store.startCall(agent: target) }
          } label: {
            Label(t.retry, systemImage: "arrow.clockwise")
          }
          .buttonStyle(WatchCapsuleStyle(kind: .lime, height: 36))
          if store.canUseVoiceMessages {
            Button {
              let target = agent
              Task { await store.startWalkieRecording(agent: target) }
            } label: {
              Label(t.recordNote, systemImage: "waveform")
            }
            .buttonStyle(WatchCapsuleStyle(kind: .glass, height: 36))
          }
          Button {
            store.handoffCallToPhone()
          } label: {
            Label(t.onPhone, systemImage: "iphone")
          }
          .buttonStyle(WatchCapsuleStyle(kind: .glass, height: 36))
          Button(t.close) {
            store.endCall()
          }
          .buttonStyle(WatchCapsuleStyle(kind: .glass, height: 32))
        }
        .padding(.horizontal, 6)
        .padding(.bottom, 8)
      }
    }
  }
}

/// Leaf meter views observing `WatchAudioMeter` directly so 20 Hz amplitude updates never invalidate `LiveCallView`
/// or its transcript `LazyVStack`.
private struct LiveAuroraGlow: View {
  @EnvironmentObject private var audioMeter: WatchAudioMeter
  let color: Color
  let fixedLevel: Double?

  var body: some View {
    WatchAuroraGlow(color: color, level: fixedLevel ?? audioMeter.level)
  }
}

private struct LiveAgentOrb: View {
  @EnvironmentObject private var audioMeter: WatchAudioMeter
  let agent: WatchAgent?
  let store: WatchStore
  let accent: Color
  let orbSize: CGFloat
  let faceSize: CGFloat
  let mood: WatchFaceMood
  let isDimmed: Bool

  var body: some View {
    WatchVoiceOrb(color: accent, orbSize: orbSize, level: audioMeter.level, isDimmed: isDimmed) {
      WatchDougFace(agent: agent, store: store, size: faceSize, mood: mood, level: audioMeter.level)
    }
  }
}

private struct LiveWaveform: View {
  @EnvironmentObject private var audioMeter: WatchAudioMeter
  let height: CGFloat

  var body: some View {
    WatchWaveformView(level: audioMeter.level, height: height)
  }
}

private struct LiveRecordingMeter: View {
  @EnvironmentObject private var audioMeter: WatchAudioMeter

  var body: some View {
    WatchRecordingOrb(level: audioMeter.level)
    WatchWaveformView(
      level: audioMeter.level, color: WatchTheme.crimson, highlight: WatchTheme.rgb(0xFFD6D7), height: 18)
  }
}

/// The recording light: a red orb that swells with the voice and pulses while it listens.
struct WatchRecordingOrb: View {
  let level: Double

  @Environment(\.isLuminanceReduced) private var isLuminanceReduced
  @Environment(\.scenePhase) private var scenePhase
  @State private var pulse = false

  init(level: Double) {
    self.level = level
  }

  private var active: Bool { !isLuminanceReduced && scenePhase == .active }

  var body: some View {
    ZStack {
      Circle()
        .stroke(WatchTheme.crimson.opacity(0.3), lineWidth: 1)
        .frame(width: 62, height: 62)
        .scaleEffect(active && pulse ? 1.12 : 0.94)
        .animation(active ? .easeInOut(duration: 1.1).repeatForever(autoreverses: true) : .default, value: pulse)
      Circle()
        .fill(
          RadialGradient(
            colors: [WatchTheme.crimson, WatchTheme.hangUp.opacity(0.85)], center: UnitPoint(x: 0.35, y: 0.3),
            startRadius: 2, endRadius: 28)
        )
        .overlay(
          Circle().strokeBorder(
            LinearGradient(
              colors: [Color.white.opacity(0.5), Color.white.opacity(0.06)], startPoint: .top, endPoint: .bottom),
            lineWidth: 0.9)
        )
        .frame(width: 44, height: 44)
        .scaleEffect(1 + CGFloat(min(max(level, 0), 1)) * 0.22)
        .shadow(color: WatchTheme.crimson.opacity(0.5), radius: 8)
        .animation(.easeOut(duration: 0.1), value: level)
      Image(systemName: "mic.fill")
        .font(.system(size: 17, weight: .bold))
        .foregroundStyle(.white)
    }
    .onAppear { pulse = active }
    .onChange(of: active) { _, isActive in pulse = isActive }
    .accessibilityHidden(true)
  }
}
