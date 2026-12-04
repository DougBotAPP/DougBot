package chat.agentes.liveconnection

import android.app.Activity
import android.app.Application
import android.content.Context
import com.facebook.react.modules.network.OkHttpClientFactory
import com.facebook.react.modules.network.OkHttpClientProvider
import expo.modules.core.interfaces.ApplicationLifecycleListener
import expo.modules.core.interfaces.Package
import expo.modules.core.interfaces.ReactActivityLifecycleListener
import okhttp3.ConnectionPool
import okhttp3.Dispatcher
import okhttp3.OkHttpClient
import java.util.concurrent.TimeUnit

/**
 * React Native's HTTP client never times out and never notices that its connection died while the app was away: every
 * request went on it and waited, a new one tried on it too. Here an HTTP/2 connection that doesn't answer a ping is
 * closed (its reads go again on a new one), idle ones go as the app leaves the screen, and one server takes more than
 * OkHttp's five requests at a time, so a conversation doesn't wait behind the lists.
 */
class LiveConnectionPackage : Package {
  override fun createApplicationLifecycleListeners(context: Context): List<ApplicationLifecycleListener> =
    listOf(
      object : ApplicationLifecycleListener {
        override fun onCreate(application: Application) {
          OkHttpClientProvider.setOkHttpClientFactory(Factory(application))
        }
      },
    )

  override fun createReactActivityLifecycleListeners(activityContext: Context): List<ReactActivityLifecycleListener> =
    listOf(
      object : ReactActivityLifecycleListener {
        override fun onPause(activity: Activity) {
          // Closing a TLS connection writes to its socket: never on the main thread.
          Thread { pool.evictAll() }.start()
        }
      },
    )

  private class Factory(private val application: Application) : OkHttpClientFactory {
    override fun createNewNetworkModuleClient(): OkHttpClient =
      OkHttpClientProvider.createClientBuilder(application)
        .connectionPool(pool)
        .dispatcher(Dispatcher().apply { maxRequestsPerHost = 20 })
        .connectTimeout(10, TimeUnit.SECONDS)
        .pingInterval(5, TimeUnit.SECONDS)
        .build()
  }

  private companion object {
    val pool = ConnectionPool()
  }
}
