package app.dougbot.liveconnection

import android.app.Activity
import android.app.Application
import android.content.Context
import android.os.Bundle
import com.facebook.react.modules.network.OkHttpClientFactory
import com.facebook.react.modules.network.OkHttpClientProvider
import expo.modules.core.interfaces.ApplicationLifecycleListener
import expo.modules.core.interfaces.Package
import okhttp3.ConnectionPool
import okhttp3.Dispatcher
import okhttp3.OkHttpClient
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * React Native's HTTP client never times out and never notices that its connection died while the app was away: every
 * request went on it and waited, a new one tried on it too. Here an HTTP/2 connection that doesn't answer a ping is
 * closed (its reads go again on a new one), idle ones go once the app actually moves to the background (never on
 * transient dialogs or config changes), and one server takes more than OkHttp's five requests at a time, so a
 * conversation doesn't wait behind the lists.
 */
class LiveConnectionPackage : Package {
  override fun createApplicationLifecycleListeners(context: Context): List<ApplicationLifecycleListener> =
    listOf(
      object : ApplicationLifecycleListener {
        override fun onCreate(application: Application) {
          OkHttpClientProvider.setOkHttpClientFactory(Factory(application))
          application.registerActivityLifecycleCallbacks(BackgroundEvictionCallbacks())
        }
      },
    )

  private class BackgroundEvictionCallbacks : Application.ActivityLifecycleCallbacks {
    private val startedActivities = AtomicInteger(0)

    override fun onActivityStarted(activity: Activity) {
      startedActivities.incrementAndGet()
    }

    override fun onActivityStopped(activity: Activity) {
      val remaining = startedActivities.updateAndGet { if (it > 0) it - 1 else 0 }
      if (remaining == 0 && !activity.isChangingConfigurations) {
        // Closing a TLS connection writes to its socket: never on the main thread.
        evictExecutor.execute { pool.evictAll() }
      }
    }

    override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = Unit

    override fun onActivityResumed(activity: Activity) = Unit

    override fun onActivityPaused(activity: Activity) = Unit

    override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit

    override fun onActivityDestroyed(activity: Activity) = Unit
  }

  private class Factory(private val application: Application) : OkHttpClientFactory {
    override fun createNewNetworkModuleClient(): OkHttpClient =
      OkHttpClientProvider.createClientBuilder(application)
        .connectionPool(pool)
        .dispatcher(Dispatcher().apply { maxRequestsPerHost = 20 })
        .connectTimeout(10, TimeUnit.SECONDS)
        .pingInterval(25, TimeUnit.SECONDS)
        .build()
  }

  private companion object {
    val pool = ConnectionPool()
    val evictExecutor = Executors.newSingleThreadExecutor { runnable ->
      Thread(runnable, "doug-net-evict").apply { isDaemon = true }
    }
  }
}
