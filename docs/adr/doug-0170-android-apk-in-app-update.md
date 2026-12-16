# doug-0170: In-App Android APK Update Notice and 1-Tap Installer

- **Status:** Accepted
- **Date:** 2026-12-10

## Context

While Google Play does not list DougBot, Android testers install the standalone APK offered by `ANDROID_APK_URL` (`https://…/doug-android.apk`). Because there is no store client notifying users when a new APK is uploaded, testers remained stuck on old builds without realizing fixes or speed improvements were available.

At the same time:
- Google Play strictly restricts apps that declare `android.permission.REQUEST_INSTALL_PACKAGES` outside approved app-store use cases.
- Publishing a fixed APK to R2 (`doug-android.apk`) carries no sidecar manifest unless the uploader maintains one by hand, so any separate JSON version file would go stale.

## Decision

1. **Zero-config remote APK inspection (`packages/engine/src/android-apk.ts`, `GET /api/android/latest`)**
   Instead of requiring manual build-number files on release, the server inspects the configured `ANDROID_APK_URL` using `HEAD` plus three small HTTP `Range` reads: ZIP End of Central Directory (`0x06054b50`), Central Directory (`0x02014b50`) entry for `AndroidManifest.xml`, and that single compressed entry (`0x04034b50`), parsing compiled binary AXML (`package`, `versionCode`, `versionName`) and caching by `ETag` / `Last-Modified`. When the app talks to an older self-hosted server returning 404 for `/api/android/latest`, the native module performs the same HTTPS Range probe directly against `GET /api/instance`'s `androidApk`.

2. **Strict Google Play & iOS isolation (`DOUGBOT_APK_UPDATER=1`, `canSelfUpdateApk`)**
   - `apps/mobile/eas.json` sets `DOUGBOT_APK_UPDATER=1` only on `apk` and `preview` profiles, never on `production`.
   - `apps/mobile/app.config.ts` enables `./plugins/with-android-apk-updater` and sets `extra.apkUpdater = true` only when `DOUGBOT_APK_UPDATER === "1"` and `EXPO_PUBLIC_STORE !== "play"`, and explicitly keeps `"android.permission.REQUEST_INSTALL_PACKAGES"` in `android.blockedPermissions` whenever disabled.
   - `apps/mobile/modules/apk-updater` keeps no `AndroidManifest.xml` of its own and registers a dedicated `ApkUpdaterFileProvider` subclass (declared only by the opt-in plugin) so manifest merging neither triggers Play policy rejections nor collides with `expo-sharing`.
   - `store-rules.ts` gates UI/updater activation behind `canSelfUpdateApk(STORE)`, returning `true` only for `"android"`.

3. **Pre-install safety checks & in-app UX (`ApkUpdaterModule.kt`, `features/updates/*`)**
   - Cold-start checks are deferred past launch (2.5 s) and cooldown-throttled (30 min), with zero polling intervals.
   - Downloads enforce `https://` across redirects, stream progress events to Conversas (`AndroidAppUpdateNotice`) and Você › Sobre (`AboutPage`), reuse/clean `cacheDir/apk-updates/`, and verify via `PackageManager` before launching PackageInstaller: matching `packageName`, strictly higher `versionCode`, and overlapping SHA-256 signing certificate digest.
   - If Android requires "Install unknown apps" permission (`canRequestPackageInstalls()`), the app opens the exact per-app settings page and automatically resumes launching the installer upon returning to foreground.

## Addendum 2026-12-15: the APK on DougBot's own address

- `ANDROID_APK_URL` defaults to `https://baixar.dougbot.app/doug-android.apk`: a custom domain on the same R2 bucket, so the file comes from Cloudflare's cache. The bucket's `r2.dev` address is rate-limited and not meant for production; it still serves the same object, so servers and links that name it keep working.
- The file is stored with `Cache-Control: public, max-age=300, s-maxage=3600`. Publishing a build replaces `doug-android.apk`, keeps a copy as `doug-android-build<N>.apk`, and purges the address from the cache, else the old build may be served for up to an hour.
