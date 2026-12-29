package app.dougbot.talkentry

import android.annotation.SuppressLint
import android.app.PendingIntent
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import android.text.TextUtils

/** The Quick Settings tile: one tap to talk. On a locked phone the system asks for the unlock first. */
class TalkTileService : TileService() {
  private val appSubtitle: CharSequence by lazy(LazyThreadSafetyMode.NONE) {
    applicationInfo.loadLabel(packageManager)
  }

  override fun onStartListening() {
    super.onStartListening()
    val tile = qsTile ?: return
    val wantedLabel = getString(R.string.doug_talk_talk)
    val wantedSubtitle = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) appSubtitle else null
    val subtitleChanged =
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && !TextUtils.equals(tile.subtitle, wantedSubtitle)
    if (tile.state == Tile.STATE_INACTIVE && TextUtils.equals(tile.label, wantedLabel) && !subtitleChanged) {
      return
    }
    tile.state = Tile.STATE_INACTIVE
    // Short: a long name scrolls in the tile.
    tile.label = wantedLabel
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) tile.subtitle = wantedSubtitle
    tile.updateTile()
  }

  override fun onClick() {
    super.onClick()
    if (isLocked) unlockAndRun { open() } else open()
  }

  @SuppressLint("StartActivityAndCollapseDeprecated")
  private fun open() {
    val intent = trustedIntent(this, TalkMode.VOICE)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      startActivityAndCollapse(
        PendingIntent.getActivity(this, 0, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT),
      )
    } else {
      @Suppress("DEPRECATION") startActivityAndCollapse(intent)
    }
  }
}
