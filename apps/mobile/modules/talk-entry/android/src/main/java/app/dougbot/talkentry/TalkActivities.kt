package app.dougbot.talkentry

import android.app.Activity
import android.app.KeyguardManager
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.View
import android.view.WindowManager

/**
 * A door with no screen of its own: it sends the person to the app's talk screen. On the lock screen it shows only
 * "Unlock to talk" over the keyguard and asks the system for the unlock. The conversation stays behind it, and an
 * agent never answers whoever just holds the phone: a spoken answer would read out mail and messages as well as a
 * shown one.
 */
abstract class TalkDoorActivity(private val trusted: Boolean) : Activity() {
  private val handler = Handler(Looper.getMainLooper())
  private val keyguard: KeyguardManager by lazy(LazyThreadSafetyMode.NONE) {
    getSystemService(KeyguardManager::class.java)
  }
  private val closeRunnable = Runnable { close() }
  private val askUnlockRunnable = Runnable { askUnlock() }
  private var openedAt = 0L
  private var asking = false
  private var done = false
  private var overLockShown = false

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    startWait()
    // Before it is first shown: behind the lock screen it would never resume.
    if (locked()) overLock()
  }

  // Pressed again while it waits: the newer ask is the one that counts, with a time of its own.
  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    startWait()
  }

  // Left waiting on a locked phone: a later unlock is for something else, so it doesn't start the microphone.
  private fun startWait() {
    openedAt = SystemClock.elapsedRealtime()
    handler.removeCallbacks(closeRunnable)
    handler.removeCallbacks(askUnlockRunnable)
    handler.postDelayed(closeRunnable, WAIT_MS)
  }

  override fun onResume() {
    super.onResume()
    if (done) return
    if (!locked()) return go()
    if (stale()) return close()
    overLock()
    // Asked before it is drawn over the lock screen, the system cancels the unlock by itself.
    handler.removeCallbacks(askUnlockRunnable)
    handler.postDelayed(askUnlockRunnable, SETTLE_MS)
  }

  override fun onPause() {
    asking = false
    handler.removeCallbacks(askUnlockRunnable)
    super.onPause()
  }

  override fun onWindowFocusChanged(hasFocus: Boolean) {
    super.onWindowFocusChanged(hasFocus)
    if (hasFocus && !done && !locked()) go()
  }

  override fun onDestroy() {
    handler.removeCallbacksAndMessages(null)
    super.onDestroy()
  }

  // Canceled, the screen stays and a tap asks again; back leaves.
  private fun askUnlock() {
    if (done || asking || isFinishing || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    if (!locked()) return go()
    asking = true
    keyguard.requestDismissKeyguard(
      this,
      object : KeyguardManager.KeyguardDismissCallback() {
        override fun onDismissSucceeded() = go()

        override fun onDismissCancelled() {
          asking = false
        }

        override fun onDismissError() {
          asking = false
        }
      },
    )
  }

  // Before Android 8 no app can ask for the unlock: the app opens behind the lock screen, as any does.
  private fun locked() = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && keyguard.isKeyguardLocked

  private fun overLock() {
    if (overLockShown) return
    overLockShown = true
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) setShowWhenLocked(true)
    else @Suppress("DEPRECATION") window.addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED)
    setContentView(R.layout.doug_talk_unlock)
    findViewById<View>(R.id.doug_talk_unlock).setOnClickListener { askUnlock() }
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
    const val SETTLE_MS = 700L
  }
}

/** The app's own buttons. Not exported, so a press here is the person's. */
class TalkActivity : TalkDoorActivity(trusted = true)

/** The app list's entry and the phone's assistant, which any app can open: the talk screen waits for a tap. */
class TalkAskActivity : TalkDoorActivity(trusted = false)
