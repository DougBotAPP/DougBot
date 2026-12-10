/**
 * Expo config plugin: opts standalone Android APK builds into `REQUEST_INSTALL_PACKAGES` and a dedicated
 * FileProvider (`app.dougbot.apkupdater.ApkUpdaterFileProvider`) so in-app APK updates work without touching Play Store
 * builds (docs/adr/doug-0170-android-apk-in-app-update.md).
 *
 * Loaded from `app.config.ts` ONLY when `DOUGBOT_APK_UPDATER=1` and `EXPO_PUBLIC_STORE !== "play"`.
 */
const { withAndroidManifest, withDangerousMod } = require("expo/config-plugins");
const fs = require("node:fs");
const path = require("node:path");

const INSTALL_PERMISSION = "android.permission.REQUEST_INSTALL_PACKAGES";
const PROVIDER_NAME = "app.dougbot.apkupdater.ApkUpdaterFileProvider";
const APK_UPDATER_PATHS_XML = `<?xml version="1.0" encoding="utf-8"?>
<paths>
  <cache-path name="apk_updates" path="apk-updates/" />
</paths>
`;

const PROVIDER_AUTHORITIES = `${"$"}{applicationId}.apkupdater.fileprovider`;

/** Ensures `REQUEST_INSTALL_PACKAGES` and `ApkUpdaterFileProvider` exist once on the parsed AndroidManifest. */
function withApkUpdaterManifest(manifest) {
  const root = manifest?.manifest;
  const app = root?.application?.[0];
  if (!root || !app) throw new Error("with-android-apk-updater: no <manifest><application> in AndroidManifest.xml");

  const perms = [...(root["uses-permission"] ?? [])];
  const hasPerm = perms.some((item) => item?.$?.["android:name"] === INSTALL_PERMISSION);
  if (!hasPerm) perms.push({ $: { "android:name": INSTALL_PERMISSION } });

  const providers = [...(app.provider ?? [])];
  const hasProvider = providers.some((item) => item?.$?.["android:name"] === PROVIDER_NAME);
  if (!hasProvider) {
    providers.push({
      $: {
        "android:name": PROVIDER_NAME,
        "android:authorities": PROVIDER_AUTHORITIES,
        "android:exported": "false",
        "android:grantUriPermissions": "true",
      },
      "meta-data": [
        {
          $: {
            "android:name": "android.support.FILE_PROVIDER_PATHS",
            "android:resource": "@xml/apk_updater_paths",
          },
        },
      ],
    });
  }

  return {
    ...manifest,
    manifest: {
      ...root,
      "uses-permission": perms,
      application: [{ ...app, provider: providers }, ...root.application.slice(1)],
    },
  };
}

function withAndroidApkUpdater(config) {
  const withManifest = withAndroidManifest(config, (c) => {
    c.modResults = withApkUpdaterManifest(c.modResults);
    return c;
  });
  return withDangerousMod(withManifest, [
    "android",
    async (c) => {
      const xmlDir = path.join(c.modRequest.platformProjectRoot, "app", "src", "main", "res", "xml");
      fs.mkdirSync(xmlDir, { recursive: true });
      const file = path.join(xmlDir, "apk_updater_paths.xml");
      const now = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
      if (now !== APK_UPDATER_PATHS_XML) fs.writeFileSync(file, APK_UPDATER_PATHS_XML);
      return c;
    },
  ]);
}

module.exports = withAndroidApkUpdater;
module.exports.withApkUpdaterManifest = withApkUpdaterManifest;
module.exports.APK_UPDATER_PATHS_XML = APK_UPDATER_PATHS_XML;
module.exports.APK_UPDATER_INSTALL_PERMISSION = INSTALL_PERMISSION;
module.exports.APK_UPDATER_PROVIDER_NAME = PROVIDER_NAME;
