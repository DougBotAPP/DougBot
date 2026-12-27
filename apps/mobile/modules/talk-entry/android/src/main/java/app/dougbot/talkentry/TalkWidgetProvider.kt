package app.dougbot.talkentry

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.os.Build
import android.util.SizeF
import android.widget.RemoteViews

/** The home screen widget: Talk and Dictate. It shows no conversation and no one's name. */
class TalkWidgetProvider : AppWidgetProvider() {
  override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
    if (ids.isEmpty()) return
    manager.updateAppWidget(ids, views(context))
  }

  private fun views(context: Context): RemoteViews {
    val voice = press(context, TalkMode.VOICE)
    val dictate = press(context, TalkMode.DICTATE)
    val full = views(context, R.layout.doug_talk_widget, voice, dictate)
    // Too narrow for the words: the pictures alone (Android 12 picks by size).
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return full
    return RemoteViews(
      mapOf(
        SizeF(110f, 40f) to views(context, R.layout.doug_talk_widget_small, voice, dictate),
        SizeF(230f, 40f) to full,
      ),
    )
  }

  private fun views(context: Context, layout: Int, voice: PendingIntent, dictate: PendingIntent) =
    RemoteViews(context.packageName, layout).apply {
      setOnClickPendingIntent(R.id.doug_talk_voice, voice)
      setOnClickPendingIntent(R.id.doug_talk_dictate, dictate)
    }

  private fun press(context: Context, mode: TalkMode) =
    PendingIntent.getActivity(
      context,
      mode.ordinal,
      trustedIntent(context, mode),
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )
}
