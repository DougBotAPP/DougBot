package app.dougbot.talkentry

import android.app.Activity
import android.app.KeyguardManager
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.SystemClock

/**
 * A door with no screen of its own: it sends the person to the app's talk screen. On the lock screen it shows only
 * "Unlock to talk" over the keyguard and asks the system for the unlock. The conversation stays behind it, and an
 * agent never answers whoever just holds the phone: a spoken answer would read out mail and messages as well as a
 * shown one.
 */
abstract class TalkDoorActivity(private val trusted: Boolean) : Activity() {
  private var openedAt = 0L
  private var asking = false
  private var done = false

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    openedAt = SystemClock.elapsedRealtime()
  }

  // Pressed again while it waits: the newer ask is the one that counts, with a time of its own.
  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    openedAt = SystemClock.elapsedRealtime()
  }

  override fun onResume() {
    super.onResume()
    if (done || asking) return
    val keyguard = getSystemService(KeyguardManager::class.java)
    if (!keyguard.isKeyguardLocked || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return go()
    // Left waiting on a locked phone: a later unlock is for something else, so it doesn't start the microphone.
    if (stale()) return close()
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) setShowWhenLocked(true)
    setContentView(R.layout.doug_talk_unlock)
    asking = true
    keyguard.requestDismissKeyguard(
      this,
      object : KeyguardManager.KeyguardDismissCallback() {
        override fun onDismissSucceeded() = go()

        override fun onDismissCancelled() = close()

        override fun onDismissError() = close()
      },
    )
  }

  private fun stale() = SystemClock.elapsedRealtime() - openedAt > WAIT_MS

  private fun go() {
    if (done) return
    if (stale()) return close()
    done = true
    openTalk(this, TalkMode.of(intent?.action), trusted)
    finish()
    @Suppress("DEPRECATION") overridePendingTransition(0, 0)
  }

  private fun close() {
    done = true
    finish()
  }

  private companion object {
    const val WAIT_MS = 30_000L
  }
}

/** The app's own buttons. Not exported, so a press here is the person's. */
class TalkActivity : TalkDoorActivity(trusted = true)

/** The app list's entry and the phone's assistant, which any app can open: the talk screen waits for a tap. */
class TalkAskActivity : TalkDoorActivity(trusted = false)
