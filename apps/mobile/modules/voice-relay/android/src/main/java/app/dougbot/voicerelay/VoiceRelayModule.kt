package app.dougbot.voicerelay

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import android.os.Build
import android.os.SystemClock
import androidx.core.content.ContextCompat
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.floor
import kotlin.math.min
import kotlin.math.sqrt

class VoiceRelayOpenInput : Record {
  @Field var id: String = ""
  @Field var url: String = ""
  @Field var sampleRate: Int = 24_000
  @Field var inputSampleRate: Int = 24_000
  @Field var cookie: String? = null
  @Field var route: String = "earpiece"
  @Field var micMuted: Boolean = false
  @Field var outputMuted: Boolean = false
}

/**
 * Full-duplex PCM16 relay for Live Voice on Android (docs/adr/doug-0036-house-voice.md, doug-0157):
 * one shared `AudioRecord` (`VOICE_COMMUNICATION` + hardware AEC/NS) captures the microphone and feeds
 * every open relay session resampled to its `inputSampleRate` (16 kHz for Gemini Live, 24 kHz for the
 * house voice), while each session owns an OkHttp `WebSocket` and a streaming `AudioTrack`.
 */
class VoiceRelayModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  private val client: OkHttpClient by lazy {
    OkHttpClient.Builder()
      .connectTimeout(15, TimeUnit.SECONDS)
      .pingInterval(20, TimeUnit.SECONDS)
      .readTimeout(0, TimeUnit.MILLISECONDS)
      .build()
  }

  private val lock = Any()
  private val sessions = ConcurrentHashMap<String, RelaySession>()
  private var captureThread: Thread? = null
  private val capturing = AtomicBoolean(false)
  private var captureRate = 24_000
  private var audioRecord: AudioRecord? = null
  private var aec: AcousticEchoCanceler? = null
  private var ns: NoiseSuppressor? = null
  private var previousAudioMode: Int? = null

  private class RelaySession(
    val id: String,
    val sampleRate: Int,
    val inputSampleRate: Int,
    @Volatile var micMuted: Boolean,
    @Volatile var outputMuted: Boolean,
    val track: AudioTrack,
    val playbackExecutor: ExecutorService,
  ) {
    val chunkBytes: Int = maxOf(320, (inputSampleRate * 40 / 1000) * 2)
    val pending = ByteArrayOutputStream()
    val queue = LinkedBlockingQueue<Pair<Int, ByteArray>>()
    val playGeneration = AtomicInteger(0)
    @Volatile var socket: WebSocket? = null
    @Volatile var opening = true
    @Volatile var closed = false
    @Volatile var lastLevelAt = 0L
    var resamplePos = 0.0
  }

  override fun definition() = ModuleDefinition {
    Name("VoiceRelay")
    Events("onEvent", "onLevel", "onClosed")

    AsyncFunction("open") { input: VoiceRelayOpenInput, promise: Promise ->
      openSession(input, promise)
    }

    Function("send") { id: String, text: String ->
      val session = sessions[id] ?: return@Function
      if (!session.closed) session.socket?.send(text)
    }

    Function("setMicMuted") { id: String, muted: Boolean ->
      sessions[id]?.micMuted = muted
    }

    Function("setOutputMuted") { id: String, muted: Boolean ->
      val session = sessions[id] ?: return@Function
      session.outputMuted = muted
      session.track.setVolume(if (muted) 0f else 1f)
      if (muted) flushPlayback(session)
    }

    Function("setRoute") { route: String ->
      applyRoute(route)
    }

    Function("hush") { id: String ->
      val session = sessions[id] ?: return@Function
      flushPlayback(session)
    }

    AsyncFunction("close") { id: String ->
      closeSession(id, notify = false, reason = "ended")
    }

    OnDestroy {
      teardownAll()
    }
  }

  private fun openSession(input: VoiceRelayOpenInput, promise: Promise) {
    if (input.id.isBlank() || input.url.isBlank()) {
      promise.reject("E_VOICE_RELAY", "Invalid relay URL", null)
      return
    }
    val perm = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO)
    if (perm != PackageManager.PERMISSION_GRANTED) {
      promise.reject("E_VOICE_RELAY_PERM", "Microphone permission denied", null)
      return
    }

    closeSession(input.id, notify = false, reason = "replaced")

    val outRate = if (input.sampleRate > 0) input.sampleRate else 24_000
    val inRate = if (input.inputSampleRate > 0) input.inputSampleRate else outRate

    val minOut = AudioTrack.getMinBufferSize(
      outRate,
      AudioFormat.CHANNEL_OUT_MONO,
      AudioFormat.ENCODING_PCM_16BIT,
    )
    if (minOut <= 0) {
      promise.reject("E_VOICE_RELAY_AUDIO", "Unsupported output audio format", null)
      return
    }

    val track = AudioTrack.Builder()
      .setAudioAttributes(
        AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
          .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
          .build(),
      )
      .setAudioFormat(
        AudioFormat.Builder()
          .setSampleRate(outRate)
          .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
          .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
          .build(),
      )
      .setBufferSizeInBytes(maxOf(minOut * 2, outRate / 5 * 2))
      .setTransferMode(AudioTrack.MODE_STREAM)
      .build()

    if (track.state != AudioTrack.STATE_INITIALIZED) {
      track.release()
      promise.reject("E_VOICE_RELAY_AUDIO", "Could not initialize audio playback", null)
      return
    }
    track.setVolume(if (input.outputMuted) 0f else 1f)

    val executor = Executors.newSingleThreadExecutor { r ->
      Thread(r, "dougbot-voice-play-${input.id.take(8)}").apply { isDaemon = true }
    }
    val session = RelaySession(
      id = input.id,
      sampleRate = outRate,
      inputSampleRate = inRate,
      micMuted = input.micMuted,
      outputMuted = input.outputMuted,
      track = track,
      playbackExecutor = executor,
    )
    sessions[input.id] = session

    try {
      ensureAudioCaptureStarted(inRate, input.route)
      track.play()
    } catch (e: Exception) {
      closeSession(input.id, notify = false, reason = "audio")
      promise.reject("E_VOICE_RELAY_AUDIO", e.message ?: "Microphone unavailable", e)
      return
    }

    val reqBuilder = Request.Builder()
      .url(input.url)
      .header("X-Agentes-Client", "mobile")
    if (!input.cookie.isNullOrEmpty()) {
      reqBuilder.header("Cookie", input.cookie!!)
    }

    val settled = AtomicBoolean(false)
    val listener = object : WebSocketListener() {
      override fun onOpen(webSocket: WebSocket, response: Response) {
        if (session.closed) {
          webSocket.close(1000, "ended")
          return
        }
        session.opening = false
        if (settled.compareAndSet(false, true)) promise.resolve(null)
      }

      override fun onMessage(webSocket: WebSocket, text: String) {
        if (session.closed) return
        sendEvent("onEvent", mapOf("id" to session.id, "data" to text))
      }

      override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
        if (session.closed || session.outputMuted) return
        enqueuePlayback(session, bytes.toByteArray())
      }

      override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
        webSocket.close(1000, null)
        if (settled.compareAndSet(false, true)) {
          closeSession(session.id, notify = false, reason = "relay")
          promise.reject("E_VOICE_RELAY_CLOSED", reason.ifEmpty { "relay" }, null)
        } else {
          closeSession(session.id, notify = true, reason = reason.ifEmpty { "connection_lost" })
        }
      }

      override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
        if (settled.compareAndSet(false, true)) {
          closeSession(session.id, notify = false, reason = "relay")
          promise.reject("E_VOICE_RELAY_CLOSED", reason.ifEmpty { "relay" }, null)
        } else {
          closeSession(session.id, notify = true, reason = reason.ifEmpty { "connection_lost" })
        }
      }

      override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        if (settled.compareAndSet(false, true)) {
          closeSession(session.id, notify = false, reason = "relay")
          promise.reject("E_VOICE_RELAY_NET", t.message ?: "relay", t)
        } else {
          closeSession(session.id, notify = true, reason = "connection_lost")
        }
      }
    }

    session.socket = client.newWebSocket(reqBuilder.build(), listener)
  }

  private fun ensureAudioCaptureStarted(preferredRate: Int, route: String) {
    synchronized(lock) {
      val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
      if (previousAudioMode == null && audioManager != null) {
        previousAudioMode = audioManager.mode
        audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
      }
      applyRoute(route)

      if (capturing.get() && audioRecord != null) return

      val candidates = listOf(preferredRate, 24_000, 16_000, 48_000, 44_100).distinct()
      var created: AudioRecord? = null
      var chosenRate = preferredRate
      for (rate in candidates) {
        val minBuf = AudioRecord.getMinBufferSize(
          rate,
          AudioFormat.CHANNEL_IN_MONO,
          AudioFormat.ENCODING_PCM_16BIT,
        )
        if (minBuf <= 0) continue
        val rec = AudioRecord(
          MediaRecorder.AudioSource.VOICE_COMMUNICATION,
          rate,
          AudioFormat.CHANNEL_IN_MONO,
          AudioFormat.ENCODING_PCM_16BIT,
          maxOf(minBuf * 2, rate / 5 * 2),
        )
        if (rec.state == AudioRecord.STATE_INITIALIZED) {
          created = rec
          chosenRate = rate
          break
        }
        rec.release()
      }
      val rec = created ?: throw IllegalStateException("Microphone unavailable")
      if (AcousticEchoCanceler.isAvailable()) {
        aec = AcousticEchoCanceler.create(rec.audioSessionId)?.apply { enabled = true }
      }
      if (NoiseSuppressor.isAvailable()) {
        ns = NoiseSuppressor.create(rec.audioSessionId)?.apply { enabled = true }
      }
      audioRecord = rec
      captureRate = chosenRate
      capturing.set(true)
      rec.startRecording()

      captureThread = Thread({ captureLoop(rec, chosenRate) }, "dougbot-voice-capture").apply {
        isDaemon = true
        start()
      }
    }
  }

  private fun captureLoop(rec: AudioRecord, rate: Int) {
    val frameSamples = maxOf(160, rate * 20 / 1000)
    val samples = ShortArray(frameSamples)
    while (capturing.get()) {
      val read = rec.read(samples, 0, samples.size)
      if (read <= 0) continue
      for (session in sessions.values) {
        if (session.closed || session.opening || session.micMuted) continue
        val ws = session.socket ?: continue
        val pcm = resampleToPcm16(samples, read, rate, session)
        if (pcm.isEmpty()) continue
        synchronized(session.pending) {
          session.pending.write(pcm)
          if (session.pending.size() >= session.chunkBytes) {
            val all = session.pending.toByteArray()
            session.pending.reset()
            var offset = 0
            while (offset + session.chunkBytes <= all.size) {
              ws.send(all.toByteString(offset, session.chunkBytes))
              offset += session.chunkBytes
            }
            if (offset < all.size) {
              session.pending.write(all, offset, all.size - offset)
            }
          }
        }
      }
    }
  }

  private fun resampleToPcm16(input: ShortArray, count: Int, inRate: Int, session: RelaySession): ByteArray {
    if (inRate == session.inputSampleRate) {
      val out = ByteArray(count * 2)
      ByteBuffer.wrap(out).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer().put(input, 0, count)
      return out
    }
    val ratio = inRate.toDouble() / session.inputSampleRate.toDouble()
    val estimated = ((count - session.resamplePos) / ratio).toInt().coerceAtLeast(0) + 2
    val out = ByteArrayOutputStream(estimated * 2)
    var pos = session.resamplePos
    while (pos < count) {
      val i = floor(pos).toInt()
      val frac = pos - i
      val a = input[i].toDouble()
      val b = if (i + 1 < count) input[i + 1].toDouble() else a
      val s = (a + (b - a) * frac).toInt().coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt())
      out.write(s and 0xFF)
      out.write((s shr 8) and 0xFF)
      pos += ratio
    }
    session.resamplePos = pos - count
    return out.toByteArray()
  }

  private fun enqueuePlayback(session: RelaySession, pcm: ByteArray) {
    if (pcm.size < 2) return
    val gen = session.playGeneration.get()
    session.queue.offer(gen to pcm)
    session.playbackExecutor.execute {
      val item = session.queue.poll() ?: return@execute
      if (session.closed || session.outputMuted || item.first != session.playGeneration.get()) return@execute
      val data = item.second
      try {
        session.track.write(data, 0, data.size)
      } catch (_: Exception) {
        return@execute
      }
      val count = data.size / 2
      if (count > 0) {
        var sum = 0.0
        for (i in 0 until count) {
          val lo = data[i * 2].toInt() and 0xFF
          val hi = data[i * 2 + 1].toInt()
          val sample = ((hi shl 8) or lo) / 32_768.0
          sum += sample * sample
        }
        val rms = sqrt(sum / count)
        val now = SystemClock.elapsedRealtime()
        if (now - session.lastLevelAt >= 50L) {
          session.lastLevelAt = now
          sendEvent("onLevel", mapOf("id" to session.id, "level" to min(1.0, rms * 3.2)))
        }
      }
      if (session.queue.isEmpty() && !session.closed) {
        sendEvent("onLevel", mapOf("id" to session.id, "level" to 0.0))
      }
    }
  }

  private fun flushPlayback(session: RelaySession) {
    session.playGeneration.incrementAndGet()
    session.queue.clear()
    session.playbackExecutor.execute {
      if (session.closed) return@execute
      try {
        session.track.pause()
        session.track.flush()
        session.track.play()
      } catch (_: Exception) {
      }
    }
    sendEvent("onLevel", mapOf("id" to session.id, "level" to 0.0))
  }

  private fun applyRoute(route: String) {
    val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      if (route == "speaker") {
        val speaker = audioManager.availableCommunicationDevices.firstOrNull {
          it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
        }
        if (speaker != null) audioManager.setCommunicationDevice(speaker)
      } else {
        audioManager.clearCommunicationDevice()
      }
    } else {
      @Suppress("DEPRECATION")
      audioManager.isSpeakerphoneOn = (route == "speaker")
    }
  }

  private fun closeSession(id: String, notify: Boolean, reason: String) {
    val session = sessions.remove(id) ?: return
    session.closed = true
    session.opening = false
    session.playGeneration.incrementAndGet()
    session.queue.clear()
    try {
      session.socket?.close(1000, "ended")
    } catch (_: Exception) {
    }
    session.socket = null
    session.playbackExecutor.shutdownNow()
    try {
      session.track.pause()
      session.track.flush()
      session.track.stop()
      session.track.release()
    } catch (_: Exception) {
    }
    stopAudioCaptureIfEmpty()
    if (notify) {
      sendEvent("onClosed", mapOf("id" to id, "reason" to reason))
    }
  }

  private fun stopAudioCaptureIfEmpty() {
    synchronized(lock) {
      if (sessions.isNotEmpty()) return
      capturing.set(false)
      val rec = audioRecord
      audioRecord = null
      try {
        rec?.stop()
      } catch (_: Exception) {
      }
      captureThread?.interrupt()
      captureThread = null
      try {
        aec?.release()
      } catch (_: Exception) {
      }
      aec = null
      try {
        ns?.release()
      } catch (_: Exception) {
      }
      ns = null
      try {
        rec?.release()
      } catch (_: Exception) {
      }
      val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
      if (audioManager != null) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
          audioManager.clearCommunicationDevice()
        } else {
          @Suppress("DEPRECATION")
          audioManager.isSpeakerphoneOn = false
        }
        previousAudioMode?.let { audioManager.mode = it }
      }
      previousAudioMode = null
    }
  }

  private fun teardownAll() {
    for (id in sessions.keys.toList()) {
      closeSession(id, notify = false, reason = "ended")
    }
  }
}
