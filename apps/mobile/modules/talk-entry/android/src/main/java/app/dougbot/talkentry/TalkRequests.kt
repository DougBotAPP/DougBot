package app.dougbot.talkentry

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.SystemClock
import java.security.SecureRandom

/** What the person asked for: talk now, or dictate a message. The words of the app's own link. */
enum class TalkMode(val word: String, val action: String) {
  VOICE("voice", "app.dougbot.talkentry.VOICE"),
  DICTATE("dictate", "app.dougbot.talkentry.DICTATE");

  companion object {
    fun of(action: String?) = entries.firstOrNull { it.action == action }
  }
}

/**
 * Proof that a `dougbot://talk` link came from a door only this app opens. Any website or app can open that link, so
 * the link alone never starts the microphone: the app's JS asks `consume` first. A code is random (128 bits), lives
 * in this process's memory only, works once and for a minute.
 */
object TalkTickets {
  private const val LIFE_MS = 60_000L
  private const val MOST = 8
  private val HEX = charArrayOf('0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'a', 'b', 'c', 'd', 'e', 'f')
  private val random by lazy { SecureRandom() }
  private val issued = LinkedHashMap<String, Long>()

  @Synchronized
  fun issue(now: Long = SystemClock.elapsedRealtime()): String {
    issued.values.removeAll { now - it > LIFE_MS }
    while (issued.size >= MOST) issued.remove(issued.keys.first())
    val bytes = ByteArray(16).also(random::nextBytes)
    val hex = CharArray(bytes.size * 2)
    for (i in bytes.indices) {
      val v = bytes[i].toInt() and 0xFF
      hex[i * 2] = HEX[v ushr 4]
      hex[i * 2 + 1] = HEX[v and 0x0F]
    }
    return String(hex).also { issued[it] = now }
  }

  @Synchronized
  fun consume(code: String, now: Long = SystemClock.elapsedRealtime()): Boolean {
    val at = issued.remove(code) ?: return false
    return now - at <= LIFE_MS
  }
}

/**
 * Opens the app on its talk screen. `trusted`: with a ticket, so the voice starts with no further tap. The link names
 * no agent and, without a mode, no mode: the person's choices in the app's Shortcuts decide.
 */
fun openTalk(context: Context, mode: TalkMode?, trusted: Boolean) {
  val uri = Uri.Builder().scheme("dougbot").authority("talk")
  mode?.let { uri.appendQueryParameter("mode", it.word) }
  if (trusted) uri.appendQueryParameter("k", TalkTickets.issue())
  context.startActivity(
    Intent(Intent.ACTION_VIEW, uri.build())
      .setClassName(context.packageName, "${context.packageName}.MainActivity")
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
  )
}

/** The intent of the app's own doors: to the activity no other app can open. */
fun trustedIntent(context: Context, mode: TalkMode): Intent =
  Intent(context, TalkActivity::class.java)
    .setAction(mode.action)
    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
