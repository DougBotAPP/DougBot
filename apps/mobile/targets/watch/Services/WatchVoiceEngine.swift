import Accelerate
import AVFoundation
import Foundation

/// What the voice engine tells the app, in order, on the main actor.
enum WatchVoiceEvent: Sendable, Equatable {
  /// The relay's model is ready: the microphone goes out from now on.
  case started
  /// The agent's words as it says them.
  case agentDelta(String)
  /// The person's words as the voice heard them.
  case userDelta(String)
  /// Work handed to the agent mid-call (`request`: what the voice says was asked).
  case delegation(id: String, request: String?)
  /// The person started talking over the voice: what it was going to say was dropped.
  case speechStarted
  /// The voice finished an answer.
  case outputDone
  /// How loud the voice plays now, 0…1, about 20 times a second while it speaks.
  case level(Double)
  /// How loud the recording is, 0…1, about 15 times a second while recording.
  case clipLevel(Double)
  /// The session ended (`reason` from the relay, or `ended` when the app closed it).
  case closed(String)
  case failed(String)
}

/// The watch's voice (doug-0170 §3), with no UIKit:
///
/// 1. A live session over the relay of the house voice (doug-0036): PCM16 mono both ways on one socket, the voice
///    played on an `AVAudioPlayerNode`, the microphone converted to the session's rate in chunks of about 40 ms. The
///    events and commands are the live voice's own dialect (`packages/engine/src/live-voice-house.ts`). `listen` is the same
///    socket with no microphone.
/// 2. The walkie-talkie: a voice message recorded to AAC (M4A, 24 kHz, mono) with its level for the waveform.
///
/// Not tied to the main actor: the microphone's tap and the socket run on their own threads and touch only what
/// `lock` guards. Events reach the app on the main actor through `onEvent`.
final class WatchVoiceEngine: @unchecked Sendable {
  typealias Handler = @MainActor @Sendable (WatchVoiceEvent) -> Void

  private let lock = NSLock()

  // Everything below is read and written under `lock`.
  private var handler: Handler?
  private var engine: AVAudioEngine?
  private var player: AVAudioPlayerNode?
  private var playFormat: AVAudioFormat?
  private var converter: AVAudioConverter?
  private var captureFormat: AVAudioFormat?
  private var captureBuffer: AVAudioPCMBuffer?
  private var captureScratch: FloatScratch?
  private var socket: URLSessionWebSocketTask?
  private var started = false
  private var muted = false
  private var listenOnly = false
  private var interrupted = false
  private var ending = false
  private var queue: [String] = []
  private var pending: [UInt8] = []
  private var pendingOffset = 0
  private var chunkBytes = 1920
  private var playGeneration = 0
  private var openGeneration = 0
  private var clipGeneration = 0
  private var scheduled = 0
  private var lastLevelAt: CFAbsoluteTime = 0
  private var observers: [NSObjectProtocol] = []
  private var watchdog: DispatchWorkItem?

  private var recorder: AVAudioRecorder?
  private var meterTimer: Timer?

  init() {}

  /// Where the events go; the app sets it once.
  func setHandler(_ handler: Handler?) {
    locked { self.handler = handler }
  }

  var isRelayOpen: Bool { locked { socket != nil } }
  var isRecordingClip: Bool { locked { recorder?.isRecording == true } }

  // MARK: - Relay session

  /// A call: the voice and the microphone. `path` and `ticket` come from `POST …/live-voice/sessions`.
  func startRelaySession(
    serverUrl: String, path: String, ticket: String, sampleRate: Int, inputSampleRate: Int?, cookie: String?
  ) async throws {
    try await openAsync(
      serverUrl: serverUrl, path: path, ticket: ticket, sampleRate: sampleRate, inputSampleRate: inputSampleRate,
      cookie: cookie, listenOnly: false)
  }

  /// Ouvir: a message told in its agent's voice; nothing goes out.
  func startListenSession(serverUrl: String, path: String, ticket: String, sampleRate: Int, cookie: String?)
    async throws
  {
    try await openAsync(
      serverUrl: serverUrl, path: path, ticket: ticket, sampleRate: sampleRate, inputSampleRate: nil, cookie: cookie,
      listenOnly: true)
  }

  private func openAsync(
    serverUrl: String, path: String, ticket: String, sampleRate: Int, inputSampleRate: Int?, cookie: String?,
    listenOnly: Bool
  ) async throws {
    try Task.checkCancellation()
    let generation: Int = locked {
      openGeneration += 1
      return openGeneration
    }
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      DispatchQueue.global(qos: .userInitiated).async { [weak self] in
        guard let self else {
          continuation.resume(throwing: CancellationError())
          return
        }
        do {
          try self.open(
            serverUrl: serverUrl, path: path, ticket: ticket, sampleRate: sampleRate, inputSampleRate: inputSampleRate,
            cookie: cookie, listenOnly: listenOnly, generation: generation)
          continuation.resume()
        } catch {
          continuation.resume(throwing: error)
        }
      }
    }
  }

  private func open(
    serverUrl: String, path: String, ticket: String, sampleRate: Int, inputSampleRate: Int?, cookie: String?,
    listenOnly: Bool, generation: Int
  ) throws {
    guard locked({ openGeneration == generation }) else { throw CancellationError() }
    teardown(sendClose: false, cancelPendingOpen: false)
    let audio = AVAudioSession.sharedInstance()
    do {
      if listenOnly {
        try audio.setCategory(.playback, mode: .default, options: [])
      } else {
        // watchOS takes no Bluetooth option here: the route (speaker, AirPods) is the system's.
        try audio.setCategory(.playAndRecord, mode: .voiceChat, options: [])
      }
      try audio.setActive(true)
    } catch {
      if locked({ openGeneration != generation }) { throw CancellationError() }
      throw error
    }

    let rate = Double(sampleRate > 0 ? sampleRate : 24_000)
    let micRate = inputSampleRate.flatMap { $0 > 0 ? Double($0) : nil } ?? rate
    let engine = AVAudioEngine()
    let player = AVAudioPlayerNode()
    guard let playFormat = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 1) else {
      deactivateIfIdle()
      throw VoiceError.audio("format")
    }
    engine.attach(player)
    engine.connect(player, to: engine.mainMixerNode, format: playFormat)

    var converter: AVAudioConverter?
    var captureFormat: AVAudioFormat?
    var captureBuffer: AVAudioPCMBuffer?
    var captureScratch: FloatScratch?
    if !listenOnly {
      let input = engine.inputNode
      let hardware = input.outputFormat(forBus: 0)
      guard hardware.sampleRate > 0, hardware.channelCount > 0,
        let target = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: micRate, channels: 1, interleaved: true),
        let made = AVAudioConverter(from: hardware, to: target)
      else {
        deactivateIfIdle()
        throw VoiceError.audio("microphone")
      }
      converter = made
      captureFormat = target
      let frames = AVAudioFrameCount(max(256, hardware.sampleRate * 0.04))
      let ratio = target.sampleRate / hardware.sampleRate
      let initialCapacity = AVAudioFrameCount((Double(frames) * ratio).rounded(.up)) + 256
      captureBuffer = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: initialCapacity)
      captureScratch = FloatScratch(capacity: Int(initialCapacity))
      // The tap runs on the audio thread: it touches only `capture`, which reads what it needs under the lock.
      input.installTap(onBus: 0, bufferSize: frames, format: hardware) { [weak self] buffer, _ in
        self?.capture(buffer)
      }
    }

    engine.prepare()
    do {
      try engine.start()
      player.play()
    } catch {
      if !listenOnly { engine.inputNode.removeTap(onBus: 0) }
      engine.stop()
      deactivateIfIdle()
      if locked({ openGeneration != generation }) { throw CancellationError() }
      throw error
    }

    guard let url = WatchRealtimeSocket.socketURL(
      serverUrl: serverUrl, path: path, query: [("ticket", ticket), ("early", "1")])
    else {
      if !listenOnly { engine.inputNode.removeTap(onBus: 0) }
      engine.stop()
      deactivateIfIdle()
      throw VoiceError.audio("address")
    }
    var request = URLRequest(url: url)
    request.timeoutInterval = 20
    request.httpShouldHandleCookies = false
    if let cookie, !cookie.isEmpty { request.setValue(cookie, forHTTPHeaderField: "Cookie") }
    // Both names (docs/adr/doug-0209-dougbot-wire-names.md): a server not yet updated reads only the second.
    request.setValue("mobile", forHTTPHeaderField: "X-DougBot-Client")
    request.setValue("mobile", forHTTPHeaderField: "X-Agentes-Client")
    let socket = URLSession.shared.webSocketTask(with: request)

    let activated: Bool = locked {
      guard openGeneration == generation else { return false }
      self.engine = engine
      self.player = player
      self.playFormat = playFormat
      self.converter = converter
      self.captureFormat = captureFormat
      self.captureBuffer = captureBuffer
      self.captureScratch = captureScratch
      self.socket = socket
      self.started = false
      self.muted = false
      self.listenOnly = listenOnly
      self.interrupted = false
      self.ending = false
      self.queue = []
      // 40 ms of 16-bit mono at the microphone's rate.
      self.chunkBytes = max(320, Int(micRate * 0.04) * 2)
      self.pending.removeAll(keepingCapacity: true)
      self.pending.reserveCapacity(self.chunkBytes * 4)
      self.pendingOffset = 0
      self.scheduled = 0
      self.playGeneration += 1
      return true
    }
    guard activated else {
      if !listenOnly { engine.inputNode.removeTap(onBus: 0) }
      engine.stop()
      socket.cancel(with: .normalClosure, reason: nil)
      deactivateIfIdle()
      throw CancellationError()
    }
    observe()
    socket.resume()
    receive(on: socket)

    // A relay that never says it started is a failed call, not a silent one.
    let dog = DispatchWorkItem { [weak self] in
      guard let self else { return }
      let stalled = self.locked { self.socket === socket && !self.started }
      if stalled { self.fail("timeout", socket: socket) }
    }
    locked { watchdog = dog }
    DispatchQueue.global().asyncAfter(deadline: .now() + 15, execute: dog)
  }

  /// Mute: the relay drops what comes, and nothing is sent from here either.
  func setMuted(_ muted: Bool) {
    locked { self.muted = muted }
    command(["type": muted ? "session.input_audio.mute" : "session.input_audio.unmute"])
  }

  /// Stop talking now: what was going to play is dropped, and the voice is told to listen.
  func hush() {
    flushPlayback()
    command([
      "type": "session.instructions.append",
      "delegation_id": NSNull(),
      "content": "The person pressed stop. Stop talking now, say nothing about it, and listen.",
    ])
  }

  /// Ends the session: the relay is asked to close it (it settles the credits), then the audio and the socket go.
  func stop() {
    teardown(sendClose: true)
  }

  // MARK: - Socket

  private func receive(on socket: URLSessionWebSocketTask) {
    socket.receive { [weak self] result in
      guard let self, self.locked({ self.socket === socket }) else { return }
      switch result {
      case .failure:
        let wasEnding = self.locked { self.ending }
        if wasEnding { return }
        let wasStarted = self.locked { self.started }
        self.fail(wasStarted ? "connection_lost" : "connection", socket: socket)
        return
      case .success(.data(let data)):
        self.play(data)
      case .success(.string(let text)):
        self.read(text, socket: socket)
      case .success:
        break
      }
      self.receive(on: socket)
    }
  }

  private func read(_ text: String, socket: URLSessionWebSocketTask) {
    guard let event = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any],
      let type = event["type"] as? String
    else { return }
    switch type {
    case "session.started":
      let queued: [String] = locked {
        started = true
        watchdog?.cancel()
        watchdog = nil
        let q = queue
        queue = []
        return q
      }
      for line in queued { socket.send(.string(line)) { _ in } }
      emit(.started)
    case "session.output_transcript.delta":
      if let delta = event["delta"] as? String, !delta.isEmpty { emit(.agentDelta(delta)) }
    case "session.input_transcript.delta":
      if let delta = event["delta"] as? String, !delta.isEmpty { emit(.userDelta(delta)) }
    case "session.delegation.created":
      let delegation = event["delegation"] as? [String: Any]
      if let id = delegation?["id"] as? String {
        emit(.delegation(id: id, request: delegation?["request"] as? String))
      }
    case "session.speech.started":
      // Barge-in: what the voice was going to say stops at once.
      flushPlayback()
      emit(.speechStarted)
    case "session.output.done":
      emit(.outputDone)
    case "session.closed":
      let reason = event["reason"] as? String ?? "closed"
      locked { ending = true }
      teardown(sendClose: false)
      emit(.closed(reason))
    default:
      return
    }
  }

  /// A command now if the session started, else once it does.
  private func command(_ object: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: object),
      let text = String(data: data, encoding: .utf8)
    else { return }
    let ready: URLSessionWebSocketTask? = locked {
      guard let socket else { return nil }
      if started { return socket }
      queue.append(text)
      return nil
    }
    ready?.send(.string(text)) { _ in }
  }

  private func fail(_ reason: String, socket: URLSessionWebSocketTask) {
    guard locked({ self.socket === socket }) else { return }
    teardown(sendClose: false)
    emit(.failed(reason))
  }

  // MARK: - Playback

  /// One chunk of the voice: PCM16 little-endian mono at the session's rate.
  private func play(_ data: Data) {
    let count = data.count / 2
    guard count > 0 else { return }
    let target: (AVAudioPlayerNode, AVAudioFormat, Int)? = locked {
      guard let player, let playFormat else { return nil }
      return (player, playFormat, playGeneration)
    }
    guard let (player, format, generation) = target,
      let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count)),
      let channel = buffer.floatChannelData?[0]
    else { return }
    let shouldPlay = locked {
      guard generation == playGeneration, self.player === player else { return false }
      scheduled += 1
      return true
    }
    guard shouldPlay else { return }
    buffer.frameLength = AVAudioFrameCount(count)
    var rms: Float = 0
    data.withUnsafeBytes { raw in
      #if _endian(little)
      if let base = raw.baseAddress, Int(bitPattern: base) & 1 == 0,
        let int16Ptr = raw.bindMemory(to: Int16.self).baseAddress
      {
        var scale: Float = 1.0 / 32_768.0
        let length = vDSP_Length(count)
        vDSP_vflt16(int16Ptr, 1, channel, 1, length)
        vDSP_vsmul(channel, 1, &scale, channel, 1, length)
        vDSP_rmsqv(channel, 1, &rms, length)
        return
      }
      #endif
      var sum: Float = 0
      for i in 0..<count {
        let sample = Float(Int16(littleEndian: raw.loadUnaligned(fromByteOffset: i * 2, as: Int16.self))) / 32_768
        channel[i] = sample
        sum += sample * sample
      }
      rms = sqrt(sum / Float(count))
    }
    player.scheduleBuffer(buffer) { [weak self] in
      self?.played(generation: generation)
    }
    if !player.isPlaying { player.play() }
    level(min(1, Double(rms) * 3.2))
  }

  private func played(generation: Int) {
    let silent: Bool = locked {
      guard generation == playGeneration else { return false }
      scheduled = max(0, scheduled - 1)
      return scheduled == 0
    }
    if silent { emit(.level(0)) }
  }

  /// Drops everything scheduled and plays on from silence.
  private func flushPlayback() {
    let player: AVAudioPlayerNode? = locked {
      playGeneration += 1
      scheduled = 0
      return self.player
    }
    guard let player else { return }
    player.stop()
    player.play()
    emit(.level(0))
  }

  private func level(_ value: Double) {
    let now = CFAbsoluteTimeGetCurrent()
    let due: Bool = locked {
      guard now - lastLevelAt >= 0.05 else { return false }
      lastLevelAt = now
      return true
    }
    if due { emit(.level(value)) }
  }

  // MARK: - Microphone (audio thread)

  private func capture(_ buffer: AVAudioPCMBuffer) {
    let state: (AVAudioConverter, AVAudioFormat, URLSessionWebSocketTask, AVAudioPCMBuffer?, FloatScratch)? = locked {
      guard started, !muted, !listenOnly, !interrupted, !ending,
        let converter, let captureFormat, let socket, let captureScratch
      else {
        return nil
      }
      return (converter, captureFormat, socket, captureBuffer, captureScratch)
    }
    guard let (converter, format, socket, existingBuffer, scratch) = state, buffer.frameLength > 0 else { return }
    let ratio = format.sampleRate / buffer.format.sampleRate
    let capacity = AVAudioFrameCount((Double(buffer.frameLength) * ratio).rounded(.up)) + 64
    let out: AVAudioPCMBuffer
    if let existingBuffer, existingBuffer.frameCapacity >= capacity {
      out = existingBuffer
    } else {
      guard let allocated = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { return }
      locked {
        if self.captureFormat === format { self.captureBuffer = allocated }
      }
      out = allocated
    }
    // Restore full capacity on the reused buffer so AVAudioConverter's underlying mDataByteSize isn't capped by an earlier shorter write.
    out.frameLength = out.frameCapacity
    // The tap's buffer goes in once; after that the converter is told there is nothing now (not the end), so its
    // resampler keeps its state from one chunk to the next.
    nonisolated(unsafe) let source = buffer
    let given = scratch.given
    given.value = false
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
    else { return }
    let frameCount = Int(out.frameLength)
    if scratch.floats.count < frameCount {
      scratch.floats = [Float](repeating: 0, count: frameCount)
    }
    var rawRms: Float = 0
    scratch.floats.withUnsafeMutableBufferPointer { dst in
      guard let base = dst.baseAddress else { return }
      let length = vDSP_Length(frameCount)
      vDSP_vflt16(samples, 1, base, 1, length)
      vDSP_rmsqv(base, 1, &rawRms, length)
    }
    let rms = rawRms / 32_768
    if locked({ scheduled == 0 }) {
      level(min(1, Double(rms) * 3.8))
    }
    let rawBytes = UnsafeRawBufferPointer(start: samples, count: frameCount * 2)
    let chunks: [Data] = locked {
      pending.append(contentsOf: rawBytes)
      var ready: [Data] = []
      while pending.count - pendingOffset >= chunkBytes {
        let offset = pendingOffset
        let count = chunkBytes
        let chunk = pending.withUnsafeBytes { buf -> Data in
          guard let base = buf.baseAddress else { return Data() }
          return Data(bytes: base.advanced(by: offset), count: count)
        }
        ready.append(chunk)
        pendingOffset += count
      }
      if pendingOffset == pending.count {
        pending.removeAll(keepingCapacity: true)
        pendingOffset = 0
      } else if pendingOffset >= chunkBytes * 4 {
        pending.removeSubrange(0..<pendingOffset)
        pendingOffset = 0
      }
      return ready
    }
    for chunk in chunks { socket.send(.data(chunk)) { _ in } }
  }

  /// Whether the converter already took the tap's buffer.
  private final class Given: @unchecked Sendable {
    var value = false
  }

  /// Audio-thread scratch owned by one tap session so vDSP runs without per-callback heap allocations.
  private final class FloatScratch: @unchecked Sendable {
    var floats: [Float]
    let given = Given()

    init(capacity: Int) {
      floats = [Float](repeating: 0, count: max(1, capacity))
    }
  }

  // MARK: - Interruptions

  private func observe() {
    let center = NotificationCenter.default
    let interruption = center.addObserver(
      forName: AVAudioSession.interruptionNotification, object: nil, queue: nil
    ) { [weak self] note in
      guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
        let kind = AVAudioSession.InterruptionType(rawValue: raw)
      else { return }
      self?.interruption(began: kind == .began)
    }
    let change = center.addObserver(forName: .AVAudioEngineConfigurationChange, object: nil, queue: nil) {
      [weak self] _ in
      self?.restartEngine()
    }
    locked { observers = [interruption, change] }
  }

  private func interruption(began: Bool) {
    if began {
      locked { interrupted = true }
      flushPlayback()
      return
    }
    locked { interrupted = false }
    try? AVAudioSession.sharedInstance().setActive(true)
    restartEngine()
  }

  private func restartEngine() {
    let parts: (AVAudioEngine, AVAudioPlayerNode)? = locked {
      guard let engine, let player, !ending else { return nil }
      return (engine, player)
    }
    guard let (engine, player) = parts, !engine.isRunning else { return }
    do {
      try engine.start()
      player.play()
    } catch {
      let socket = locked { self.socket }
      if let socket { fail("audio", socket: socket) }
    }
  }

  // MARK: - Teardown

  private func teardown(sendClose: Bool, cancelPendingOpen: Bool = true) {
    let parts: (AVAudioEngine?, URLSessionWebSocketTask?, Bool, Bool, [NSObjectProtocol]) = locked {
      let taken = (engine, socket, started, listenOnly, observers)
      if cancelPendingOpen { openGeneration += 1 }
      watchdog?.cancel()
      watchdog = nil
      engine = nil
      player = nil
      playFormat = nil
      converter = nil
      captureFormat = nil
      captureBuffer = nil
      captureScratch = nil
      socket = nil
      started = false
      ending = true
      queue = []
      pending.removeAll(keepingCapacity: false)
      pendingOffset = 0
      observers = []
      playGeneration += 1
      scheduled = 0
      return taken
    }
    let (engine, socket, wasStarted, wasListenOnly, observers) = parts
    for observer in observers { NotificationCenter.default.removeObserver(observer) }
    if let engine {
      if !wasListenOnly { engine.inputNode.removeTap(onBus: 0) }
      engine.stop()
    }
    if let socket {
      if sendClose && wasStarted {
        // The relay ends the session and settles it; the socket goes once that is sent, or after a moment.
        socket.send(.string("{\"type\":\"session.close\"}")) { _ in
          socket.cancel(with: .normalClosure, reason: nil)
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + 2) {
          socket.cancel(with: .normalClosure, reason: nil)
        }
      } else {
        socket.cancel(with: .normalClosure, reason: nil)
      }
    }
    if engine != nil {
      DispatchQueue.global(qos: .utility).async { [weak self] in
        self?.deactivateIfIdle()
      }
    }
    if engine != nil || socket != nil { emit(.level(0)) }
  }

  // MARK: - Walkie-talkie

  /// Starts a voice message: AAC in M4A, 24 kHz, mono, in a temporary file.
  func startClipRecording() async throws {
    try Task.checkCancellation()
    let generation: Int = locked {
      clipGeneration += 1
      return clipGeneration
    }
    cancelClipRecording(cancelPendingStart: false)
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      DispatchQueue.global(qos: .userInitiated).async { [weak self] in
        guard let self else {
          continuation.resume(throwing: CancellationError())
          return
        }
        do {
          try self.beginClipRecording(generation: generation)
          continuation.resume()
        } catch {
          continuation.resume(throwing: error)
        }
      }
    }
  }

  private func beginClipRecording(generation: Int) throws {
    guard locked({ clipGeneration == generation }) else { throw CancellationError() }
    let audio = AVAudioSession.sharedInstance()
    do {
      try audio.setCategory(.playAndRecord, mode: .default, options: [])
      try audio.setActive(true)
    } catch {
      if locked({ clipGeneration != generation }) { throw CancellationError() }
      throw error
    }
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("walkie-\(UUID().uuidString).m4a")
    let settings: [String: Any] = [
      AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
      AVSampleRateKey: 24_000,
      AVNumberOfChannelsKey: 1,
      AVEncoderAudioQualityKey: AVAudioQuality.high.rawValue,
    ]
    let recorder = try AVAudioRecorder(url: url, settings: settings)
    recorder.isMeteringEnabled = true
    guard recorder.prepareToRecord(), recorder.record() else {
      recorder.deleteRecording()
      deactivateIfIdle()
      throw VoiceError.audio("record")
    }
    let keep = locked { () -> Bool in
      guard clipGeneration == generation else { return false }
      self.recorder = recorder
      return true
    }
    guard keep else {
      recorder.stop()
      recorder.deleteRecording()
      deactivateIfIdle()
      throw CancellationError()
    }
    DispatchQueue.main.async { [weak self] in
      guard let self, self.locked({ self.clipGeneration == generation && self.recorder === recorder }) else { return }
      let timer = Timer(timeInterval: 1.0 / 15.0, repeats: true) { [weak self] _ in
        self?.meter()
      }
      RunLoop.main.add(timer, forMode: .common)
      let keepTimer = self.locked { () -> Bool in
        guard self.clipGeneration == generation && self.recorder === recorder else { return false }
        self.meterTimer = timer
        return true
      }
      if !keepTimer { timer.invalidate() }
    }
  }

  /// Stops the voice message: its file and length, or nil when it was too short to say anything.
  func stopClipRecording() -> (url: URL, durationMs: Int)? {
    guard let recorder = takeRecorder(cancelPendingStart: true) else { return nil }
    let durationMs = Int((recorder.currentTime * 1000).rounded())
    recorder.stop()
    DispatchQueue.global(qos: .utility).async { [weak self] in
      self?.deactivateIfIdle()
    }
    emit(.clipLevel(0))
    guard durationMs >= 300 else {
      recorder.deleteRecording()
      return nil
    }
    return (recorder.url, durationMs)
  }

  func cancelClipRecording(cancelPendingStart: Bool = true) {
    guard let recorder = takeRecorder(cancelPendingStart: cancelPendingStart) else { return }
    recorder.stop()
    recorder.deleteRecording()
    DispatchQueue.global(qos: .utility).async { [weak self] in
      self?.deactivateIfIdle()
    }
    emit(.clipLevel(0))
  }

  private func takeRecorder(cancelPendingStart: Bool) -> AVAudioRecorder? {
    let (recorder, timer): (AVAudioRecorder?, Timer?) = locked {
      if cancelPendingStart { clipGeneration += 1 }
      let pair = (self.recorder, meterTimer)
      self.recorder = nil
      meterTimer = nil
      return pair
    }
    timer?.invalidate()
    return recorder
  }

  private func meter() {
    guard let recorder = locked({ self.recorder }), recorder.isRecording else { return }
    recorder.updateMeters()
    // -50 dB and below is silence; the curve lifts a voice's quieter parts so the waveform moves with speech.
    let power = Double(recorder.averagePower(forChannel: 0))
    let linear = max(0, min(1, (power + 50) / 50))
    emit(.clipLevel(pow(linear, 1.6)))
  }

  private func deactivateIfIdle() {
    guard !isRelayOpen && !isRecordingClip else { return }
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  }

  // MARK: - Plumbing

  enum VoiceError: Error, Sendable {
    case audio(String)
  }

  private func emit(_ event: WatchVoiceEvent) {
    guard let handler = locked({ self.handler }) else { return }
    // The main queue keeps the order the events came in (a transcript's pieces, then its end).
    DispatchQueue.main.async {
      MainActor.assumeIsolated { handler(event) }
    }
  }

  @discardableResult
  private func locked<T>(_ body: () throws -> T) rethrows -> T {
    lock.lock()
    defer { lock.unlock() }
    return try body()
  }
}
