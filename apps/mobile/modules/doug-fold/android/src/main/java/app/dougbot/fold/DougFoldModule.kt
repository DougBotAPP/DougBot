package app.dougbot.fold

import android.app.Activity
import android.content.res.Configuration
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.os.Build
import android.os.SystemClock
import android.view.Display
import androidx.window.layout.FoldingFeature
import androidx.window.layout.WindowInfoTracker
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch

class DougFoldModule : Module() {
  private var watching = false
  private var job: Job? = null

  override fun definition() = ModuleDefinition {
    Name("DougFold")
    Events("change")
    OnStartObserving { watching = true; observe() }
    OnStopObserving { watching = false; job?.cancel() }
    OnActivityEntersForeground { observe() }
    OnActivityEntersBackground { job?.cancel() }
    OnDestroy { watching = false; job?.cancel() }
  }

  private fun observe() {
    job?.cancel()
    if (!watching) return
    job = CoroutineScope(Dispatchers.Main.immediate).launch {
      val activity = appContext.currentActivity ?: return@launch
      val layouts = WindowInfoTracker.getOrCreate(activity).windowLayoutInfo(activity)
      combine(layouts, hinge(activity)) { info, bent ->
        val density = activity.resources.displayMetrics.density
        val window = activity.window.decorView
        val fold = info.displayFeatures.filterIsInstance<FoldingFeature>().firstOrNull()
        val bounds = fold?.bounds
        val horizontal = fold?.orientation == FoldingFeature.Orientation.HORIZONTAL
        val table = horizontal && fold?.state == FoldingFeature.State.HALF_OPENED &&
          bounds != null && bounds.top > 0 && bounds.bottom < window.height
        val vertical = fold != null && !horizontal
        val sensor = !table && !vertical && bent && internalPortrait(activity)
        val axis = when {
          table || sensor -> "table"
          vertical && fold?.isSeparating == true -> "book"
          else -> "flat"
        }
        val midpoint = window.height / 2f
        mapOf(
          "axis" to axis,
          "start" to (if (sensor) midpoint else if (horizontal) bounds?.top?.toFloat() else bounds?.left?.toFloat()).let { (it ?: 0f) / density },
          "end" to (if (sensor) midpoint else if (horizontal) bounds?.bottom?.toFloat() else bounds?.right?.toFloat()).let { (it ?: 0f) / density }
        )
      }.distinctUntilChanged().collect { sendEvent("change", it) }
    }
  }

  private fun internalPortrait(activity: Activity): Boolean {
    if (Build.VERSION.SDK_INT < 30 || !Build.MODEL.startsWith("SM-F741")) return false
    val config = activity.resources.configuration
    return !activity.isInMultiWindowMode && !activity.isInPictureInPictureMode &&
      activity.display?.displayId == Display.DEFAULT_DISPLAY &&
      config.orientation == Configuration.ORIENTATION_PORTRAIT && config.screenHeightDp > 520
  }

  // A Flip6 may report no folding feature. Never infer tabletop from screen size alone.
  private fun hinge(activity: Activity): Flow<Boolean> {
    if (!internalPortrait(activity)) return flowOf(false)
    val manager = activity.getSystemService(SensorManager::class.java) ?: return flowOf(false)
    val hinge = manager.getDefaultSensor(Sensor.TYPE_HINGE_ANGLE) ?: return flowOf(false)
    return callbackFlow {
      trySend(false)
      val since = SystemClock.elapsedRealtimeNanos()
      var requested = false
      var settle: Job? = null
      val listener = object : SensorEventListener {
        override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit
        override fun onSensorChanged(event: SensorEvent) {
          val angle = event.values.firstOrNull() ?: return
          if (event.timestamp < since || angle !in 0f..180f) return
          val active = if (requested) angle in 50f..145f else angle in 65f..125f
          if (active == requested) return
          requested = active
          settle?.cancel()
          settle = launch {
            delay(300)
            trySend(active)
          }
        }
      }
      if (!manager.registerListener(listener, hinge, SensorManager.SENSOR_DELAY_NORMAL)) {
        close()
        return@callbackFlow
      }
      awaitClose {
        settle?.cancel()
        manager.unregisterListener(listener)
      }
    }
  }
}
