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
 * closed (its reads go again on a new one) at a radio-friendly 25 s interval so LTE/5G can sleep between pings, idle
 * connections are evicted only once the app actually enters the background (`onActivityStopped`, not transient dialogs
 * that trigger `onPause`), and one server takes more than OkHttp's five requests at a time.
 */
class LiveConnectionPackage : Package {
  override fun createApplicationLifecycleListeners(context: Context): List<ApplicationLifecycleListener> =
    listOf(
      object : ApplicationLifecycleListener {
        override fun onCreate(application: Application) {
          OkHttpClientProvider.setOkHttpClientFactory(Factory(application))
          application.registerActivityLifecycleCallbacks(BackgroundEvictor())
        }
      },
    )

  private class BackgroundEvictor : Application.ActivityLifecycleCallbacks {
    private val startedCount = AtomicInteger(0)

    override fun onActivityStarted(activity: Activity) {
      startedCount.incrementAndGet()
    }

    override fun onActivityStopped(activity: Activity) {
      val remaining = startedCount.decrementAndGet().coerceAtLeast(0)
      if (remaining == 0 && !activity.isChangingConfigurations) {
        // Closing a TLS connection writes to its socket: never on the main thread.
        evictExecutor.execute { pool.evictAll() }
      }
    }

    override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {}
    override fun onActivityResumed(activity: Activity) {}
    override fun onActivityPaused(activity: Activity) {}
    override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}
    override fun onActivityDestroyed(activity: Activity) {}
  }

  private class Factory(private val application: Application) : OkHttpClientFactory {
    override fun createNewNetworkModuleClient(): OkHttpClient =
      OkHttpClientProvider.createClientBuilder(application)
        .connectionPool(pool)
        .dispatcher(Dispatcher().apply { maxRequestsPerHost = 20 })
        .connectTimeout(10, TimeUnit.SECONDS)
        .pingInterval(PING_INTERVAL_SECONDS, TimeUnit.SECONDS)
        .build()
  }

  private companion object {
    const val PING_INTERVAL_SECONDS = 25L
    val pool = ConnectionPool()
    val evictExecutor = Executors.newSingleThreadExecutor { runnable ->
      Thread(runnable, "dougbot-okhttp-evict").apply { isDaemon = true }
    }
  }
}
