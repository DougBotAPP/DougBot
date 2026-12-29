import AVFoundation
import Accelerate
import Foundation
import os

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
  /// Dedicated serial queue that drains the real-time audio tap ring off CoreAudio's render thread.
  private let captureQueue = DispatchQueue(label: "app.dougbot.watch.voice.capture", qos: .userInteractive)
  private let captureDrainSource: DispatchSourceUserDataAdd

  // Everything below is read and written under `lock`.
  private var handler: Handler?
  private var engine: AVAudioEngine?
  private var player: AVAudioPlayerNode?
  private var playFormat: AVAudioFormat?
  private var converter: AVAudioConverter?
  private var captureFormat: AVAudioFormat?
  private var captureRing: CaptureSlotRing?
  private var socket: URLSessionWebSocketTask?
  private var started = false
  private var muted = false
  private var listenOnly = false
  private var interrupted = false
  private var ending = false
  private var queue: [String] = []
  private var chunkBytes = 1920
  private var playGeneration = 0
  private var openGeneration = 0
  private var clipGeneration = 0
  private var scheduled = 0
  private var lastLevelAt: CFAbsoluteTime = 0
  private var observers: [NSObjectProtocol] = []
  private var watchdog: DispatchWorkItem?

  // Accessed exclusively on `captureQueue` (no lock contention with CoreAudio or network threads).
  private var captureScratch: AVAudioPCMBuffer?
  private var conversionBuffer: AVAudioPCMBuffer?
  private let converterInputProvided = Given()
  private var rmsScratch: [Float] = []
  private var pendingRing: [UInt8] = []
  private var pendingHead = 0
  private var pendingCount = 0

  private var recorder: AVAudioRecorder?
  private var meterTimer: Timer?

  init() {
    let source = DispatchSource.makeUserDataAddSource(queue: captureQueue)
    captureDrainSource = source
    source.setEventHandler { [weak self] in
      self?.drainCaptureRing()
    }
    source.resume()
  }

  deinit {
    captureDrainSource.cancel()
  }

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
    var captureRing: CaptureSlotRing?
    var captureScratch: AVAudioPCMBuffer?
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
      let frames = AVAudioFrameCount(max(256, hardware.sampleRate * 0.04))
      let slotCapacity = max(frames * 4, 4096)
      guard let ring = CaptureSlotRing(format: hardware, slotFrames: slotCapacity, slotCount: 8),
        let scratch = AVAudioPCMBuffer(pcmFormat: hardware, frameCapacity: slotCapacity)
      else {
        deactivateIfIdle()
        throw VoiceError.audio("microphone")
      }
      converter = made
      captureFormat = target
      captureRing = ring
      captureScratch = scratch
      let drainSource = captureDrainSource
      // CoreAudio real-time thread: non-blocking trylock copy into pre-allocated ring + atomic dispatch signal
      // (zero NSLock, zero heap allocation, zero socket I/O on the audio render thread).
      input.installTap(onBus: 0, bufferSize: frames, format: hardware) { buffer, _ in
        if ring.enqueueFromAudioThread(buffer) {
          drainSource.add(data: 1)
        }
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

    let targetChunkBytes = max(320, Int(micRate * 0.04) * 2)
    nonisolated(unsafe) let initialScratch = captureScratch
    captureQueue.sync {
      self.captureScratch = initialScratch
      self.conversionBuffer = nil
      self.resetPendingRing(chunkBytes: targetChunkBytes)
    }
    let activated: Bool = locked {
      guard openGeneration == generation else { return false }
      self.engine = engine
      self.player = player
      self.playFormat = playFormat
      self.converter = converter
      self.captureFormat = captureFormat
      self.captureRing = captureRing
      self.socket = socket
      self.started = false
      self.muted = false
      self.listenOnly = listenOnly
      self.interrupted = false
      self.ending = false
      self.queue = []
      // 40 ms of 16-bit mono at the microphone's rate.
      self.chunkBytes = targetChunkBytes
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
    let n = vDSP_Length(count)
    var scale: Float = 1.0 / 32_768.0
    var rms: Float = 0
    data.withUnsafeBytes { raw in
      #if _endian(little)
      if let base = raw.baseAddress, UInt(bitPattern: base) & 1 == 0 {
        let int16Ptr = base.assumingMemoryBound(to: Int16.self)
        vDSP_vflt16(int16Ptr, 1, channel, 1, n)
        return
      }
      #endif
      for i in 0..<count {
        channel[i] = Float(Int16(littleEndian: raw.loadUnaligned(fromByteOffset: i * 2, as: Int16.self)))
      }
    }
    vDSP_vsmul(channel, 1, &scale, channel, 1, n)
    vDSP_rmsqv(channel, 1, &rms, n)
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

  // MARK: - Microphone (serial captureQueue off CoreAudio RT thread)

  private func drainCaptureRing() {
    guard let ring = locked({ self.captureRing }), let scratch = captureScratch else { return }
    while ring.dequeue(into: scratch) {
      processCaptured(scratch)
    }
  }

  private func processCaptured(_ buffer: AVAudioPCMBuffer) {
    let state: (AVAudioConverter, AVAudioFormat, URLSessionWebSocketTask, Int, Bool)? = locked {
      guard started, !muted, !listenOnly, !interrupted, !ending, let converter, let captureFormat, let socket else {
        return nil
      }
      return (converter, captureFormat, socket, chunkBytes, scheduled == 0)
    }
    guard let (converter, format, socket, chunkSize, shouldMeter) = state, buffer.frameLength > 0 else { return }
    let ratio = format.sampleRate / buffer.format.sampleRate
    let capacity = AVAudioFrameCount((Double(buffer.frameLength) * ratio).rounded(.up)) + 64
    let out: AVAudioPCMBuffer
    if let existing = conversionBuffer, existing.format == format, existing.frameCapacity >= capacity {
      existing.frameLength = 0
      out = existing
    } else if let created = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) {
      conversionBuffer = created
      out = created
    } else {
      return
    }
    // The tap's buffer goes in once; after that the converter is told there is nothing now (not the end), so its
    // resampler keeps its state from one chunk to the next.
    nonisolated(unsafe) let source = buffer
    let given = converterInputProvided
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
    if shouldMeter {
      if rmsScratch.count < frameCount {
        rmsScratch = [Float](repeating: 0, count: frameCount)
      }
      var rms: Float = 0
      var scale: Float = 1.0 / 32_768.0
      let n = vDSP_Length(frameCount)
      rmsScratch.withUnsafeMutableBufferPointer { dst in
        guard let base = dst.baseAddress else { return }
        vDSP_vflt16(samples, 1, base, 1, n)
        vDSP_vsmul(base, 1, &scale, base, 1, n)
        vDSP_rmsqv(base, 1, &rms, n)
      }
      level(min(1, Double(rms) * 3.8))
    }
    let byteCount = frameCount * 2
    appendToPendingRing(UnsafeRawPointer(samples), count: byteCount, minChunkBytes: chunkSize)
    while pendingCount >= chunkSize {
      let chunk = popPendingChunk(size: chunkSize)
      socket.send(.data(chunk)) { _ in }
    }
  }

  private func resetPendingRing(chunkBytes: Int) {
    let capacity = max(chunkBytes * 8, 16_384)
    if pendingRing.count < capacity {
      pendingRing = [UInt8](repeating: 0, count: capacity)
    }
    pendingHead = 0
    pendingCount = 0
  }

  private func appendToPendingRing(_ src: UnsafeRawPointer, count: Int, minChunkBytes: Int) {
    guard count > 0 else { return }
    let needed = pendingCount + count
    if needed > pendingRing.count {
      let nextCapacity = max(needed * 2, max(minChunkBytes * 8, 16_384))
      var grown = [UInt8](repeating: 0, count: nextCapacity)
      if pendingCount > 0 {
        let cap = pendingRing.count
        let first = min(pendingCount, cap - pendingHead)
        grown.withUnsafeMutableBytes { dst in
          pendingRing.withUnsafeBytes { old in
            guard let d = dst.baseAddress, let s = old.baseAddress else { return }
            memcpy(d, s.advanced(by: pendingHead), first)
            let second = pendingCount - first
            if second > 0 {
              memcpy(d.advanced(by: first), s, second)
            }
          }
        }
      }
      pendingRing = grown
      pendingHead = 0
    }
    let cap = pendingRing.count
    let tail = (pendingHead + pendingCount) % cap
    let first = min(count, cap - tail)
    pendingRing.withUnsafeMutableBytes { dst in
      guard let d = dst.baseAddress else { return }
      memcpy(d.advanced(by: tail), src, first)
      let second = count - first
      if second > 0 {
        memcpy(d, src.advanced(by: first), second)
      }
    }
    pendingCount += count
  }

  private func popPendingChunk(size: Int) -> Data {
    let cap = pendingRing.count
    let first = min(size, cap - pendingHead)
    var chunk = Data(count: size)
    chunk.withUnsafeMutableBytes { dst in
      pendingRing.withUnsafeBytes { src in
        guard let d = dst.baseAddress, let s = src.baseAddress else { return }
        memcpy(d, s.advanced(by: pendingHead), first)
        let second = size - first
        if second > 0 {
          memcpy(d.advanced(by: first), s, second)
        }
      }
    }
    pendingHead = (pendingHead + size) % cap
    pendingCount -= size
    return chunk
  }

  /// Whether the converter already took the tap's buffer.
  private final class Given: @unchecked Sendable {
    var value = false
  }

  /// Fixed-size pre-allocated PCM buffer ring bridging CoreAudio's RT tap thread to `captureQueue`.
  /// Producer uses non-blocking `os_unfair_lock_trylock` so the audio render thread never blocks or allocates.
  private final class CaptureSlotRing: @unchecked Sendable {
    private let lock: UnsafeMutablePointer<os_unfair_lock>
    private let slots: [AVAudioPCMBuffer]
    private var readIndex = 0
    private var writeIndex = 0
    private var count = 0

    init?(format: AVAudioFormat, slotFrames: AVAudioFrameCount, slotCount: Int) {
      var built: [AVAudioPCMBuffer] = []
      built.reserveCapacity(slotCount)
      for _ in 0..<slotCount {
        guard let buf = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: slotFrames) else { return nil }
        built.append(buf)
      }
      let lockPtr = UnsafeMutablePointer<os_unfair_lock>.allocate(capacity: 1)
      lockPtr.initialize(to: os_unfair_lock())
      self.lock = lockPtr
      self.slots = built
    }

    deinit {
      lock.deinitialize(count: 1)
      lock.deallocate()
    }

    func enqueueFromAudioThread(_ source: AVAudioPCMBuffer) -> Bool {
      guard source.frameLength > 0 else { return false }
      guard os_unfair_lock_trylock(lock) else { return false }
      defer { os_unfair_lock_unlock(lock) }
      guard count < slots.count else { return false }
      let dst = slots[writeIndex]
      guard Self.copyPCM(from: source, to: dst) else { return false }
      writeIndex = (writeIndex + 1) % slots.count
      count += 1
      return true
    }

    func dequeue(into destination: AVAudioPCMBuffer) -> Bool {
      os_unfair_lock_lock(lock)
      defer { os_unfair_lock_unlock(lock) }
      guard count > 0 else { return false }
      let src = slots[readIndex]
      let copied = Self.copyPCM(from: src, to: destination)
      readIndex = (readIndex + 1) % slots.count
      count -= 1
      return copied
    }

    func reset() {
      os_unfair_lock_lock(lock)
      readIndex = 0
      writeIndex = 0
      count = 0
      os_unfair_lock_unlock(lock)
    }

    private static func copyPCM(from source: AVAudioPCMBuffer, to destination: AVAudioPCMBuffer) -> Bool {
      let frames = min(source.frameLength, destination.frameCapacity)
      guard frames > 0 else { return false }
      destination.frameLength = frames
      let srcList = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: source.audioBufferList))
      let dstList = UnsafeMutableAudioBufferListPointer(destination.mutableAudioBufferList)
      guard srcList.count == dstList.count else {
        destination.frameLength = 0
        return false
      }
      let bytesPerFrame = Int(source.format.streamDescription.pointee.mBytesPerFrame)
      let bytesToCopy = Int(frames) * bytesPerFrame
      guard bytesToCopy > 0 else {
        destination.frameLength = 0
        return false
      }
      for i in 0..<srcList.count {
        guard let srcData = srcList[i].mData, let dstData = dstList[i].mData else {
          destination.frameLength = 0
          return false
        }
        let limit = min(bytesToCopy, min(Int(srcList[i].mDataByteSize), Int(dstList[i].mDataByteSize)))
        memcpy(dstData, srcData, limit)
      }
      return true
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
    let parts: (AVAudioEngine?, URLSessionWebSocketTask?, CaptureSlotRing?, Bool, Bool, [NSObjectProtocol]) = locked {
      let taken = (engine, socket, captureRing, started, listenOnly, observers)
      if cancelPendingOpen { openGeneration += 1 }
      watchdog?.cancel()
      watchdog = nil
      engine = nil
      player = nil
      playFormat = nil
      converter = nil
      captureFormat = nil
      captureRing = nil
      socket = nil
      started = false
      ending = true
      queue = []
      observers = []
      playGeneration += 1
      scheduled = 0
      return taken
    }
    let (engine, socket, ring, wasStarted, wasListenOnly, observers) = parts
    for observer in observers { NotificationCenter.default.removeObserver(observer) }
    if let engine {
      if !wasListenOnly { engine.inputNode.removeTap(onBus: 0) }
      engine.stop()
    }
    ring?.reset()
    captureQueue.async { [weak self] in
      guard let self else { return }
      self.captureScratch = nil
      self.conversionBuffer = nil
      self.pendingHead = 0
      self.pendingCount = 0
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
