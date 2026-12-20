import AVFoundation
import ExpoModulesCore
import Foundation

struct VoiceRelayOpenInput: Record {
  @Field var id: String = ""
  @Field var url: String = ""
  @Field var sampleRate: Int = 24_000
  @Field var inputSampleRate: Int = 24_000
  @Field var cookie: String? = nil
  @Field var route: String = "earpiece"
  @Field var micMuted: Bool = false
  @Field var outputMuted: Bool = false
}

/// Full-duplex PCM16 relay for Live Voice on iOS (docs/adr/doug-0036-house-voice.md, doug-0157):
/// one shared `AVAudioEngine` with hardware voice processing (AEC) captures the microphone and feeds
/// every open relay session at its own `inputSampleRate` (16 kHz for Gemini Live, 24 kHz for the house
/// voice), while each session carries its own `URLSessionWebSocketTask` and `AVAudioPlayerNode`.
public class VoiceRelayModule: Module {
  private let lock = NSLock()
  private var engine: AVAudioEngine?
  private var tapInstalled = false
  private var sessions: [String: RelaySession] = [:]
  private var currentRoute: String = "earpiece"
  private var interrupted = false
  private var observers: [NSObjectProtocol] = []
  private var urlSession: URLSession?
  private var socketDelegate: RelaySocketDelegate?

  private final class RelaySession {
    let id: String
    let sampleRate: Double
    let inputSampleRate: Double
    let chunkBytes: Int
    let player: AVAudioPlayerNode
    let playFormat: AVAudioFormat
    var converter: AVAudioConverter?
    var captureFormat: AVAudioFormat?
    var socket: URLSessionWebSocketTask?
    var micMuted: Bool
    var outputMuted: Bool
    var pending = Data()
    var playGeneration = 0
    var scheduled = 0
    var lastLevelAt: CFAbsoluteTime = 0
    var opening = true
    var closed = false
    var openContinuation: CheckedContinuation<Void, Error>?

    init(
      id: String,
      sampleRate: Double,
      inputSampleRate: Double,
      player: AVAudioPlayerNode,
      playFormat: AVAudioFormat,
      micMuted: Bool,
      outputMuted: Bool
    ) {
      self.id = id
      self.sampleRate = sampleRate
      self.inputSampleRate = inputSampleRate
      self.chunkBytes = max(320, Int(inputSampleRate * 0.04) * 2)
      self.player = player
      self.playFormat = playFormat
      self.micMuted = micMuted
      self.outputMuted = outputMuted
    }
  }

  private final class RelaySocketDelegate: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
    weak var owner: VoiceRelayModule?
    init(owner: VoiceRelayModule) {
      self.owner = owner
    }

    func urlSession(
      _ session: URLSession,
      webSocketTask: URLSessionWebSocketTask,
      didOpenWithProtocol protocol: String?
    ) {
      owner?.socketOpened(webSocketTask)
    }

    func urlSession(
      _ session: URLSession,
      webSocketTask: URLSessionWebSocketTask,
      didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
      reason: Data?
    ) {
      let text = reason.flatMap { String(data: $0, encoding: .utf8) }
      owner?.socketClosed(webSocketTask, reason: text?.isEmpty == false ? text! : "connection_lost")
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
      guard let ws = task as? URLSessionWebSocketTask else { return }
      owner?.socketFailed(ws, error: error)
    }
  }

  private final class Given: @unchecked Sendable {
    var value = false
  }

  private func locked<T>(_ work: () throws -> T) rethrows -> T {
    lock.lock()
    defer { lock.unlock() }
    return try work()
  }

  public func definition() -> ModuleDefinition {
    Name("VoiceRelay")
    Events("onEvent", "onLevel", "onClosed")

    AsyncFunction("open") { (input: VoiceRelayOpenInput) async throws in
      try await self.openSession(input)
    }

    Function("send") { (id: String, text: String) in
      let socket: URLSessionWebSocketTask? = self.locked {
        guard let s = self.sessions[id], !s.closed else { return nil }
        return s.socket
      }
      socket?.send(.string(text)) { _ in }
    }

    Function("setMicMuted") { (id: String, muted: Bool) in
      self.locked {
        self.sessions[id]?.micMuted = muted
      }
    }

    Function("setOutputMuted") { (id: String, muted: Bool) in
      let player: AVAudioPlayerNode? = self.locked {
        guard let s = self.sessions[id] else { return nil }
        s.outputMuted = muted
        if muted {
          s.playGeneration += 1
          s.scheduled = 0
        }
        return s.player
      }
      guard let player else { return }
      player.volume = muted ? 0 : 1
      if muted {
        player.stop()
        player.play()
        self.sendEvent("onLevel", ["id": id, "level": 0])
      }
    }

    Function("setRoute") { (route: String) in
      self.locked { self.currentRoute = route }
      self.applyRoute(route)
    }

    Function("hush") { (id: String) in
      self.flushPlayback(id: id)
    }

    AsyncFunction("close") { (id: String) in
      self.closeSession(id: id, notify: false, reason: "ended")
    }

    OnDestroy {
      self.teardownAll()
    }
  }

  // MARK: - Open & audio engine lifecycle

  private func requestMicPermission() async -> Bool {
    let audio = AVAudioSession.sharedInstance()
    switch audio.recordPermission {
    case .granted:
      return true
    case .denied:
      return false
    case .undetermined:
      return await withCheckedContinuation { cont in
        audio.requestRecordPermission { granted in
          cont.resume(returning: granted)
        }
      }
    @unknown default:
      return false
    }
  }

  private func openSession(_ input: VoiceRelayOpenInput) async throws {
    guard !input.id.isEmpty, let url = URL(string: input.url) else {
      throw NSError(domain: "VoiceRelay", code: 1, userInfo: [NSLocalizedDescriptionKey: "Invalid relay URL"])
    }
    let granted = await requestMicPermission()
    guard granted else {
      throw NSError(domain: "VoiceRelay", code: 2, userInfo: [NSLocalizedDescriptionKey: "Microphone permission denied"])
    }

    let outRate = Double(input.sampleRate > 0 ? input.sampleRate : 24_000)
    let inRate = Double(input.inputSampleRate > 0 ? input.inputSampleRate : Int(outRate))
    guard let playFormat = AVAudioFormat(standardFormatWithSampleRate: outRate, channels: 1) else {
      throw NSError(domain: "VoiceRelay", code: 3, userInfo: [NSLocalizedDescriptionKey: "Unsupported audio format"])
    }

    // Close any stale session with the same id before opening a new one.
    closeSession(id: input.id, notify: false, reason: "replaced")

    let player = AVAudioPlayerNode()
    player.volume = input.outputMuted ? 0 : 1

    let session = RelaySession(
      id: input.id,
      sampleRate: outRate,
      inputSampleRate: inRate,
      player: player,
      playFormat: playFormat,
      micMuted: input.micMuted,
      outputMuted: input.outputMuted
    )

    try startAudioForSession(session, route: input.route)

    var request = URLRequest(url: url)
    request.timeoutInterval = 20
    request.httpShouldHandleCookies = false
    if let cookie = input.cookie, !cookie.isEmpty {
      request.setValue(cookie, forHTTPHeaderField: "Cookie")
    }
    request.setValue("mobile", forHTTPHeaderField: "X-Agentes-Client")

    let wsSession = ensureUrlSession()
    let task = wsSession.webSocketTask(with: request)

    try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
      self.locked {
        session.socket = task
        session.openContinuation = cont
      }
      task.resume()
    }
  }

  private func ensureUrlSession() -> URLSession {
    return locked {
      if let existing = self.urlSession { return existing }
      let delegate = RelaySocketDelegate(owner: self)
      let config = URLSessionConfiguration.default
      config.waitsForConnectivity = false
      let created = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
      self.socketDelegate = delegate
      self.urlSession = created
      return created
    }
  }

  private func startAudioForSession(_ session: RelaySession, route: String) throws {
    let audio = AVAudioSession.sharedInstance()
    do {
      try audio.setCategory(.playAndRecord, mode: .voiceChat, options: [.allowBluetooth, .allowBluetoothA2DP])
      try audio.setActive(true)
    } catch {
      throw error
    }
    locked { currentRoute = route }
    applyRoute(route)

    let (eng, needStart): (AVAudioEngine, Bool) = locked {
      if let existing = self.engine {
        return (existing, false)
      }
      let created = AVAudioEngine()
      self.engine = created
      self.interrupted = false
      return (created, true)
    }

    if needStart {
      // Hardware AEC prevents speaker audio from triggering barge-in or feedback loops.
      try? eng.inputNode.setVoiceProcessingEnabled(true)
    }

    eng.attach(session.player)
    eng.connect(session.player, to: eng.mainMixerNode, format: session.playFormat)

    let hardware = eng.inputNode.outputFormat(forBus: 0)
    guard hardware.sampleRate > 0, hardware.channelCount > 0,
      let captureFormat = AVAudioFormat(
        commonFormat: .pcmFormatInt16,
        sampleRate: session.inputSampleRate,
        channels: 1,
        interleaved: true
      ),
      let converter = AVAudioConverter(from: hardware, to: captureFormat)
    else {
      eng.detach(session.player)
      cleanupEngineIfEmpty()
      throw NSError(domain: "VoiceRelay", code: 4, userInfo: [NSLocalizedDescriptionKey: "Microphone unavailable"])
    }

    locked {
      session.captureFormat = captureFormat
      session.converter = converter
      self.sessions[session.id] = session
    }

    let shouldInstallTap: Bool = locked {
      guard !self.tapInstalled else { return false }
      self.tapInstalled = true
      return true
    }

    if shouldInstallTap {
      let frames = AVAudioFrameCount(max(256, hardware.sampleRate * 0.04))
      eng.inputNode.installTap(onBus: 0, bufferSize: frames, format: hardware) { [weak self] buffer, _ in
        self?.capture(buffer)
      }
      observeAudioNotifications()
    }

    if !eng.isRunning {
      eng.prepare()
      do {
        try eng.start()
      } catch {
        closeSession(id: session.id, notify: false, reason: "audio")
        throw error
      }
    }
    session.player.play()
  }

  private func applyRoute(_ route: String) {
    let audio = AVAudioSession.sharedInstance()
    do {
      try audio.overrideOutputAudioPort(route == "speaker" ? .speaker : .none)
    } catch {
      // Headsets or CarPlay may reject overrides; keep the system's route.
    }
  }

  // MARK: - Socket callbacks

  private func findSession(for socket: URLSessionWebSocketTask) -> RelaySession? {
    return locked {
      self.sessions.values.first { $0.socket === socket }
    }
  }

  private func socketOpened(_ socket: URLSessionWebSocketTask) {
    let found: (RelaySession, CheckedContinuation<Void, Error>?)? = locked {
      guard let s = self.sessions.values.first(where: { $0.socket === socket }) else { return nil }
      s.opening = false
      let c = s.openContinuation
      s.openContinuation = nil
      return (s, c)
    }
    guard let (session, cont) = found else { return }
    // Start reading immediately on handshake so warmed Qwen greetings (`early=1`) are never delayed.
    receiveLoop(for: session, socket: socket)
    cont?.resume()
  }

  private func socketClosed(_ socket: URLSessionWebSocketTask, reason: String) {
    guard let s = findSession(for: socket) else { return }
    let openCont: CheckedContinuation<Void, Error>? = locked {
      guard s.opening else { return nil }
      s.opening = false
      let c = s.openContinuation
      s.openContinuation = nil
      return c
    }
    if let openCont {
      closeSession(id: s.id, notify: false, reason: reason)
      openCont.resume(throwing: NSError(domain: "VoiceRelay", code: 5, userInfo: [NSLocalizedDescriptionKey: reason]))
      return
    }
    closeSession(id: s.id, notify: true, reason: reason)
  }

  private func socketFailed(_ socket: URLSessionWebSocketTask, error: Error?) {
    guard let s = findSession(for: socket) else { return }
    let reason = error?.localizedDescription ?? "connection_lost"
    let openCont: CheckedContinuation<Void, Error>? = locked {
      guard s.opening else { return nil }
      s.opening = false
      let c = s.openContinuation
      s.openContinuation = nil
      return c
    }
    if let openCont {
      closeSession(id: s.id, notify: false, reason: "relay")
      openCont.resume(
        throwing: error ?? NSError(domain: "VoiceRelay", code: 6, userInfo: [NSLocalizedDescriptionKey: reason])
      )
      return
    }
    closeSession(id: s.id, notify: true, reason: "connection_lost")
  }

  private func receiveLoop(for session: RelaySession, socket: URLSessionWebSocketTask) {
    socket.receive { [weak self] result in
      guard let self else { return }
      let stillMine: Bool = self.locked { self.sessions[session.id]?.socket === socket && !session.closed }
      guard stillMine else { return }
      switch result {
      case .failure:
        self.closeSession(id: session.id, notify: true, reason: "connection_lost")
        return
      case .success(.data(let data)):
        self.play(session: session, data: data)
      case .success(.string(let text)):
        self.sendEvent("onEvent", ["id": session.id, "data": text])
      case .success:
        break
      }
      self.receiveLoop(for: session, socket: socket)
    }
  }

  // MARK: - Playback

  private func play(session: RelaySession, data: Data) {
    let count = data.count / 2
    guard count > 0 else { return }
    let info: (AVAudioPlayerNode, AVAudioFormat, Int, Bool)? = locked {
      guard !session.closed else { return nil }
      return (session.player, session.playFormat, session.playGeneration, session.outputMuted)
    }
    guard let (player, format, generation, outputMuted) = info, !outputMuted,
      let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count)),
      let channel = buffer.floatChannelData?[0]
    else { return }

    let shouldPlay: Bool = locked {
      guard !session.closed, generation == session.playGeneration else { return false }
      session.scheduled += 1
      return true
    }
    guard shouldPlay else { return }

    buffer.frameLength = AVAudioFrameCount(count)
    var sum: Float = 0
    data.withUnsafeBytes { raw in
      for i in 0..<count {
        let sample = Float(Int16(littleEndian: raw.loadUnaligned(fromByteOffset: i * 2, as: Int16.self))) / 32_768
        channel[i] = sample
        sum += sample * sample
      }
    }
    player.scheduleBuffer(buffer) { [weak self] in
      self?.bufferFinished(session: session, generation: generation)
    }
    if !player.isPlaying, locked({ self.engine?.isRunning == true && !session.closed }) {
      player.play()
    }
    let rms = sqrt(sum / Float(count))
    emitLevel(session: session, value: min(1, Double(rms) * 3.2))
  }

  private func bufferFinished(session: RelaySession, generation: Int) {
    let silent: Bool = locked {
      guard generation == session.playGeneration, !session.closed else { return false }
      session.scheduled = max(0, session.scheduled - 1)
      return session.scheduled == 0
    }
    if silent { sendEvent("onLevel", ["id": session.id, "level": 0]) }
  }

  private func flushPlayback(id: String) {
    let player: AVAudioPlayerNode? = locked {
      guard let s = self.sessions[id], !s.closed else { return nil }
      s.playGeneration += 1
      s.scheduled = 0
      return s.player
    }
    guard let player else { return }
    player.stop()
    if locked({ self.engine?.isRunning == true }) {
      player.play()
    }
    sendEvent("onLevel", ["id": id, "level": 0])
  }

  private func emitLevel(session: RelaySession, value: Double) {
    let now = CFAbsoluteTimeGetCurrent()
    let due: Bool = locked {
      guard now - session.lastLevelAt >= 0.05 else { return false }
      session.lastLevelAt = now
      return true
    }
    if due { sendEvent("onLevel", ["id": session.id, "level": value]) }
  }

  // MARK: - Microphone capture (audio thread)

  private func capture(_ buffer: AVAudioPCMBuffer) {
    guard buffer.frameLength > 0 else { return }
    let targets: [(RelaySession, AVAudioConverter, AVAudioFormat, URLSessionWebSocketTask)] = locked {
      guard !self.interrupted else { return [] }
      return self.sessions.values.compactMap { s in
        guard !s.closed, !s.opening, !s.micMuted,
          let converter = s.converter,
          let format = s.captureFormat,
          let socket = s.socket
        else { return nil }
        return (s, converter, format, socket)
      }
    }
    guard !targets.isEmpty else { return }

    for (session, converter, format, socket) in targets {
      let ratio = format.sampleRate / buffer.format.sampleRate
      let capacity = AVAudioFrameCount((Double(buffer.frameLength) * ratio).rounded(.up)) + 64
      guard let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { continue }
      nonisolated(unsafe) let source = buffer
      let given = Given()
      var error: NSError?
      let status = converter.convert(to: out, error: &error) { _, inputStatus in
        if given.value {
          inputStatus.pointee = .noDataNow
          return nil
        }
        given.value = true
        inputStatus.pointee = .haveData
        return source
      }
      guard status == .haveData || status == .inputRanDry, error == nil, out.frameLength > 0,
        let samples = out.int16ChannelData?[0]
      else { continue }
      let bytes = Data(bytes: samples, count: Int(out.frameLength) * 2)
      let chunks: [Data] = locked {
        guard !session.closed else { return [] }
        session.pending.append(bytes)
        var ready: [Data] = []
        while session.pending.count >= session.chunkBytes {
          ready.append(Data(session.pending.prefix(session.chunkBytes)))
          session.pending.removeFirst(session.chunkBytes)
        }
        return ready
      }
      for chunk in chunks {
        socket.send(.data(chunk)) { _ in }
      }
    }
  }

  // MARK: - Interruptions & route changes

  private func observeAudioNotifications() {
    let center = NotificationCenter.default
    let interruption = center.addObserver(
      forName: AVAudioSession.interruptionNotification, object: nil, queue: nil
    ) { [weak self] note in
      guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
        let kind = AVAudioSession.InterruptionType(rawValue: raw)
      else { return }
      self?.handleInterruption(began: kind == .began)
    }
    let configChange = center.addObserver(
      forName: .AVAudioEngineConfigurationChange, object: nil, queue: nil
    ) { [weak self] _ in
      self?.handleEngineConfigChange()
    }
    locked { observers = [interruption, configChange] }
  }

  private func handleInterruption(began: Bool) {
    if began {
      let ids: [String] = locked {
        self.interrupted = true
        return Array(self.sessions.keys)
      }
      for id in ids { flushPlayback(id: id) }
      return
    }
    let route: String = locked {
      self.interrupted = false
      return self.currentRoute
    }
    try? AVAudioSession.sharedInstance().setActive(true)
    applyRoute(route)
    handleEngineConfigChange()
  }

  private func handleEngineConfigChange() {
    let (eng, active): (AVAudioEngine?, [RelaySession]) = locked {
      (self.engine, Array(self.sessions.values).filter { !$0.closed })
    }
    guard let eng, !active.isEmpty else { return }
    let hardware = eng.inputNode.outputFormat(forBus: 0)
    guard hardware.sampleRate > 0, hardware.channelCount > 0 else { return }
    if locked({ self.tapInstalled }) {
      eng.inputNode.removeTap(onBus: 0)
    }
    locked {
      for s in active {
        if let captureFormat = s.captureFormat,
          let converter = AVAudioConverter(from: hardware, to: captureFormat)
        {
          s.converter = converter
        }
      }
      self.tapInstalled = true
    }
    let frames = AVAudioFrameCount(max(256, hardware.sampleRate * 0.04))
    eng.inputNode.installTap(onBus: 0, bufferSize: frames, format: hardware) { [weak self] buffer, _ in
      self?.capture(buffer)
    }
    if !eng.isRunning {
      eng.prepare()
      try? eng.start()
    }
    for s in active where !s.player.isPlaying {
      s.player.play()
    }
  }

  // MARK: - Close & teardown

  private func closeSession(id: String, notify: Bool, reason: String) {
    let removed: (RelaySession, AVAudioEngine?)? = locked {
      guard let s = self.sessions.removeValue(forKey: id) else { return nil }
      s.closed = true
      s.opening = false
      return (s, self.engine)
    }
    guard let (session, eng) = removed else { return }
    let cont = locked { () -> CheckedContinuation<Void, Error>? in
      let c = session.openContinuation
      session.openContinuation = nil
      return c
    }
    cont?.resume(throwing: NSError(domain: "VoiceRelay", code: 7, userInfo: [NSLocalizedDescriptionKey: reason]))

    session.socket?.cancel(with: .normalClosure, reason: nil)
    session.socket = nil
    session.player.stop()
    if let eng {
      eng.detach(session.player)
    }
    cleanupEngineIfEmpty()
    if notify {
      sendEvent("onClosed", ["id": id, "reason": reason])
    }
  }

  private func cleanupEngineIfEmpty() {
    let (eng, hadTap, obs): (AVAudioEngine?, Bool, [NSObjectProtocol]) = locked {
      guard self.sessions.isEmpty else { return (nil, false, []) }
      let e = self.engine
      let t = self.tapInstalled
      let o = self.observers
      self.engine = nil
      self.tapInstalled = false
      self.observers = []
      self.interrupted = false
      return (e, t, o)
    }
    guard let eng else { return }
    for observer in obs { NotificationCenter.default.removeObserver(observer) }
    if hadTap { eng.inputNode.removeTap(onBus: 0) }
    eng.stop()
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  }

  private func teardownAll() {
    let ids = locked { Array(self.sessions.keys) }
    for id in ids { closeSession(id: id, notify: false, reason: "ended") }
    let wsSession = locked { () -> URLSession? in
      let s = self.urlSession
      self.urlSession = nil
      self.socketDelegate = nil
      return s
    }
    wsSession?.invalidateAndCancel()
  }
}
