package app.dougbot.appicon

import android.content.ComponentName
import android.content.Context
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.os.Build
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * The app icon a person picks (ADR 0179). Android has no call for it: the launcher's entry is one `activity-alias`
 * of the main activity per icon, `<package>.AppIcon<Id>` (plugins/with-app-icons.js), and only the picked one is on.
 * `names` are those aliases (the first is the one the app ships with). Launchers redraw in their own time, and some
 * close the app while they do, whatever DONT_KILL_APP asks.
 *
 * Reads all manifest activity-alias defaults in one `getPackageInfo(GET_ACTIVITIES | MATCH_DISABLED_COMPONENTS)` IPC
 * (cached for the process lifetime) and tracks the last enabled alias in `SharedPreferences` so switching icons takes
 * at most 2–3 Binder IPCs instead of scanning 325 aliases with per-component `getActivityInfo` calls.
 */
class AppIconModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  private val prefs: SharedPreferences
    get() = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

  @Volatile
  private var cachedManifestEnabled: Map<String, Boolean>? = null

  private fun component(name: String) = ComponentName(context.packageName, "${context.packageName}.$name")

  /**
   * Loads every activity / activity-alias `android:enabled` default in one `getPackageInfo` Binder IPC and caches the
   * map in memory (the installed APK's manifest is immutable while this process runs).
   */
  private fun manifestEnabledMap(pm: PackageManager): Map<String, Boolean>? {
    cachedManifestEnabled?.let { return it }
    val flags = PackageManager.GET_ACTIVITIES or PackageManager.MATCH_DISABLED_COMPONENTS
    val info = try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        pm.getPackageInfo(context.packageName, PackageManager.PackageInfoFlags.of(flags.toLong()))
      } else {
        @Suppress("DEPRECATION")
        pm.getPackageInfo(context.packageName, flags)
      }
    } catch (_: PackageManager.NameNotFoundException) {
      return null
    }
    val map = HashMap<String, Boolean>((info.activities?.size ?: 0) * 2)
    info.activities?.forEach { act ->
      map[act.name] = act.enabled
    }
    cachedManifestEnabled = map
    return map
  }

  private fun manifestDefaultOf(pm: PackageManager, name: String, manifest: Map<String, Boolean>?): Boolean {
    if (manifest != null) return manifest["${context.packageName}.$name"] == true
    return try {
      pm.getActivityInfo(component(name), PackageManager.MATCH_DISABLED_COMPONENTS).enabled
    } catch (_: PackageManager.NameNotFoundException) {
      false
    }
  }

  // On when turned on by hand, or left at its default and on in the manifest. The shipped alias is the one the
  // manifest turns on (plugins/with-app-icons.js), wherever it sits in `names`: reading the manifest, not a position,
  // keeps it from staying beside the picked one in the launcher.
  private fun isOn(pm: PackageManager, name: String, manifest: Map<String, Boolean>?): Boolean =
    when (pm.getComponentEnabledSetting(component(name))) {
      PackageManager.COMPONENT_ENABLED_STATE_ENABLED -> true
      PackageManager.COMPONENT_ENABLED_STATE_DEFAULT -> manifestDefaultOf(pm, name, manifest)
      else -> false
    }

  override fun definition() = ModuleDefinition {
    Name("AppIcon")

    // A build from before the aliases has none.
    AsyncFunction("supported") { names: List<String> ->
      val first = names.firstOrNull() ?: return@AsyncFunction false
      val pm = context.packageManager
      val manifest = manifestEnabledMap(pm)
      if (manifest != null) {
        manifest.containsKey("${context.packageName}.$first")
      } else {
        try {
          pm.getActivityInfo(component(first), PackageManager.MATCH_DISABLED_COMPONENTS)
          true
        } catch (_: PackageManager.NameNotFoundException) {
          false
        }
      }
    }

    // Fast path: verify the last known active alias in 1 Binder IPC; fall back to a single-pass scan using the cached
    // manifest map (zero per-alias `getActivityInfo` IPCs) on fresh installs or upgrades.
    AsyncFunction("get") { names: List<String> ->
      val pm = context.packageManager
      val manifest = manifestEnabledMap(pm)
      val cached = prefs.getString(PREF_ACTIVE, null)
      if (cached != null && cached in names && isOn(pm, cached, manifest)) {
        return@AsyncFunction cached
      }
      var explicitEnabled: String? = null
      var manifestDefault: String? = null
      var onCount = 0
      for (name in names) {
        when (pm.getComponentEnabledSetting(component(name))) {
          PackageManager.COMPONENT_ENABLED_STATE_ENABLED -> {
            if (explicitEnabled == null) explicitEnabled = name
            onCount++
          }
          PackageManager.COMPONENT_ENABLED_STATE_DEFAULT -> {
            if (manifestDefaultOf(pm, name, manifest)) {
              if (manifestDefault == null) manifestDefault = name
              onCount++
            }
          }
        }
      }
      val active = explicitEnabled ?: manifestDefault ?: names.firstOrNull()
      if (active != null && onCount <= 1) {
        prefs.edit().putString(PREF_ACTIVE, active).putBoolean(PREF_CLEAN, true).apply()
      }
      active
    }

    // The picked alias on first, then the others off, so the launcher never has none.
    AsyncFunction("set") { names: List<String>, name: String? ->
      val picked = name ?: names.firstOrNull() ?: return@AsyncFunction
      require(picked in names) { "unknown icon" }
      val pm = context.packageManager
      pm.setComponentEnabledSetting(
        component(picked),
        PackageManager.COMPONENT_ENABLED_STATE_ENABLED,
        PackageManager.DONT_KILL_APP,
      )
      val prev = prefs.getString(PREF_ACTIVE, null)
      val clean = prefs.getBoolean(PREF_CLEAN, false)
      if (clean && prev != null && prev in names) {
        // Fast path (2–3 IPCs total): disable the previously active alias and ensure the manifest default is off.
        if (prev != picked) {
          pm.setComponentEnabledSetting(
            component(prev),
            PackageManager.COMPONENT_ENABLED_STATE_DISABLED,
            PackageManager.DONT_KILL_APP,
          )
        }
        val manifest = cachedManifestEnabled
        val defaultAlias = manifest?.let { m ->
          names.firstOrNull { m["${context.packageName}.$it"] == true }
        } ?: names.firstOrNull()
        if (defaultAlias != null && defaultAlias != picked && defaultAlias != prev && isOn(pm, defaultAlias, manifest)) {
          pm.setComponentEnabledSetting(
            component(defaultAlias),
            PackageManager.COMPONENT_ENABLED_STATE_DISABLED,
            PackageManager.DONT_KILL_APP,
          )
        }
        prefs.edit().putString(PREF_ACTIVE, picked).putBoolean(PREF_CLEAN, true).apply()
        return@AsyncFunction
      }

      // First switch on an upgraded install: single `getPackageInfo` + turn off every other enabled alias (0 `getActivityInfo`).
      val manifest = manifestEnabledMap(pm)
      for (other in names) {
        if (other == picked) continue
        if (!isOn(pm, other, manifest)) continue
        pm.setComponentEnabledSetting(
          component(other),
          PackageManager.COMPONENT_ENABLED_STATE_DISABLED,
          PackageManager.DONT_KILL_APP,
        )
      }
      prefs.edit().putString(PREF_ACTIVE, picked).putBoolean(PREF_CLEAN, true).apply()
    }
  }

  private companion object {
    const val PREFS_NAME = "dougbot_app_icon"
    const val PREF_ACTIVE = "active_alias"
    const val PREF_CLEAN = "verified_single"
  }
}
