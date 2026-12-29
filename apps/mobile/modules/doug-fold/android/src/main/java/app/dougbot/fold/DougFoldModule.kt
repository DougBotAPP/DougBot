package app.dougbot.fold

import android.app.Activity
import android.content.res.Configuration
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import android.view.Display
import androidx.window.layout.FoldingFeature
import androidx.window.layout.WindowInfoTracker
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.launch
import java.util.concurrent.atomic.AtomicReference

class DougFoldModule : Module() {
  // All observation state transitions run on `appContext.mainQueue`; `@Volatile` lets `OnDestroy` cancel safely
  // even if the lifecycle scope is already shutting down.
  private var watching = false
  @Volatile private var job: Job? = null
  private var lastSent: Map<String, Any>? = null

  override fun definition() = ModuleDefinition {
    Name("DougFold")
    Events("change")
    OnStartObserving {
      appContext.mainQueue.launch {
        watching = true
        observe()
      }
    }
    OnStopObserving {
      appContext.mainQueue.launch {
        watching = false
        lastSent = null
        job?.cancel()
        job = null
      }
    }
    OnActivityEntersForeground {
      appContext.mainQueue.launch { observe() }
    }
    OnActivityEntersBackground {
      appContext.mainQueue.launch {
        job?.cancel()
        job = null
      }
    }
    OnDestroy {
      job?.cancel()
      appContext.mainQueue.launch {
        watching = false
        lastSent = null
        job?.cancel()
        job = null
      }
    }
  }

  private fun observe() {
    job?.cancel()
    job = null
    if (!watching) return
    val activity = appContext.currentActivity ?: return
    job = appContext.mainQueue.launch {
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
        mapOf<String, Any>(
          "axis" to axis,
          "start" to (if (sensor) midpoint else if (horizontal) bounds?.top?.toFloat() else bounds?.left?.toFloat()).let { (it ?: 0f) / density },
          "end" to (if (sensor) midpoint else if (horizontal) bounds?.bottom?.toFloat() else bounds?.right?.toFloat()).let { (it ?: 0f) / density }
        )
      }.distinctUntilChanged().collect { next ->
        if (next != lastSent) {
          lastSent = next
          sendEvent("change", next)
        }
      }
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
      val thread = HandlerThread("doug-fold-hinge").apply { start() }
      val handler = Handler(thread.looper)
      try {
        trySend(false)
        val since = SystemClock.elapsedRealtimeNanos()
        var requested = false
        val settle = AtomicReference<Job?>(null)
        val listener = object : SensorEventListener {
          override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit
          override fun onSensorChanged(event: SensorEvent) {
            val angle = event.values.firstOrNull() ?: return
            if (event.timestamp < since || angle !in 0f..180f) return
            val active = if (requested) angle in 50f..145f else angle in 65f..125f
            if (active == requested) return
            requested = active
            settle.getAndSet(
              launch {
                delay(300)
                trySend(active)
              },
            )?.cancel()
          }
        }
        if (!manager.registerListener(listener, hinge, SensorManager.SENSOR_DELAY_NORMAL, handler)) {
          close()
          return@callbackFlow
        }
        awaitClose {
          manager.unregisterListener(listener)
          settle.getAndSet(null)?.cancel()
        }
      } finally {
        thread.quitSafely()
      }
    }
  }
}
