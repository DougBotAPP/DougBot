/**
 * Expo config plugin: an Android release build that starts and scrolls faster
 * (docs/adr/doug-0162-android-native-speed-gestures-glass.md).
 *
 *  - R8 shrinks and optimizes the release's code and drops the resources nothing uses
 *    (`android.enableMinifyInReleaseBuilds`, `android.enableShrinkResourcesInReleaseBuilds`): a smaller dex loads and
 *    JIT-compiles sooner on a cold start;
 *  - the app's window is hardware accelerated, said outright rather than left to the default;
 *  - R8 keeps the app's own classes and the native blur view's, which native code and reflection reach by name.
 *
 * Every step is idempotent: a second prebuild leaves the project as the first one made it.
 */
const { withAndroidManifest, withDangerousMod, withGradleProperties } = require("expo/config-plugins");
const fs = require("node:fs");
const path = require("node:path");

const PROPERTIES = {
  "android.enableMinifyInReleaseBuilds": "true",
  "android.enableShrinkResourcesInReleaseBuilds": "true",
};

/**
 * Additional Gradle build & packaging flags kept separate from `PROPERTIES` so `withPerfGradleProperties` preserves
 * its existing contract while release prebuilds skip redundant AAPT2 PNG re-crunching of pre-compressed icons,
 * enable Gradle's build cache, and keep uncompressed page-aligned native `.so` packaging (`expo.useLegacyPackaging`).
 */
const BUILD_PROPERTIES = {
  "android.enablePngCrunchInReleaseBuilds": "false",
  "org.gradle.caching": "true",
  "expo.useLegacyPackaging": "false",
};

const MARK = "# dougbot: android-performance";
const RULES = `
${MARK}
-keep class app.dougbot.** { *; }
-keep class chat.agentes.** { *; }
-keep class eightbitlab.com.blurview.** { *; }
-dontwarn eightbitlab.com.blurview.**
`;

function applyGradleProperties(items, entries) {
  const out = [...items];
  for (const [key, value] of Object.entries(entries)) {
    const at = out.findIndex((item) => item.type === "property" && item.key === key);
    if (at === -1) out.push({ type: "property", key, value });
    else out[at] = { ...out[at], value };
  }
  return out;
}

/** gradle.properties' items (Expo's `{ type, key, value }` list) with the release's shrinking on, each key once. */
function withPerfGradleProperties(items) {
  return applyGradleProperties(items, PROPERTIES);
}

/** gradle.properties' items with PNG crunching disabled, Gradle caching on, and non-legacy `.so` packaging. */
function withBuildPerfGradleProperties(items) {
  return applyGradleProperties(items, BUILD_PROPERTIES);
}

/** The manifest (Expo's parsed XML) with `android:hardwareAccelerated="true"` on its `<application>`. */
function withHardwareAcceleratedManifest(manifest) {
  const app = manifest?.manifest?.application?.[0];
  if (!app) throw new Error("with-android-performance: no <application> in AndroidManifest.xml");
  app.$ = { ...(app.$ ?? {}), "android:hardwareAccelerated": "true" };
  return manifest;
}

/** The manifest with `android:extractNativeLibs="false"` so uncompressed `.so` files are mmap'd directly from APK. */
function withNativePackagingManifest(manifest) {
  const app = manifest?.manifest?.application?.[0];
  if (!app) throw new Error("with-android-performance: no <application> in AndroidManifest.xml");
  app.$ = { ...(app.$ ?? {}), "android:extractNativeLibs": "false" };
  return manifest;
}

/** proguard-rules.pro's text with the keep rules, added once. */
function withPerfProguardRules(text) {
  const now = text ?? "";
  return now.includes(MARK) ? now : `${now}${RULES}`;
}

function withAndroidPerformance(config) {
  let out = withGradleProperties(config, (c) => {
    c.modResults = withBuildPerfGradleProperties(withPerfGradleProperties(c.modResults));
    return c;
  });
  out = withAndroidManifest(out, (c) => {
    c.modResults = withNativePackagingManifest(withHardwareAcceleratedManifest(c.modResults));
    return c;
  });
  return withDangerousMod(out, [
    "android",
    async (c) => {
      const file = path.join(c.modRequest.platformProjectRoot, "app", "proguard-rules.pro");
      const now = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
      const next = withPerfProguardRules(now);
      if (next !== now) fs.writeFileSync(file, next);
      return c;
    },
  ]);
}

module.exports = withAndroidPerformance;
module.exports.withPerfGradleProperties = withPerfGradleProperties;
module.exports.withBuildPerfGradleProperties = withBuildPerfGradleProperties;
module.exports.withHardwareAcceleratedManifest = withHardwareAcceleratedManifest;
module.exports.withNativePackagingManifest = withNativePackagingManifest;
module.exports.withPerfProguardRules = withPerfProguardRules;
module.exports.PERF_PROGUARD_MARK = MARK;
