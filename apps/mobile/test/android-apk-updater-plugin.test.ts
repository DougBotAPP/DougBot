import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import appConfig from "../app.config";

type Perm = { $: { "android:name": string } };
type Provider = { $: Record<string, string>; "meta-data"?: { $: Record<string, string> }[] };
type Manifest = {
  manifest: {
    "uses-permission"?: Perm[];
    application?: { $?: Record<string, string>; provider?: Provider[] }[];
  };
};

const plugin = require("../plugins/with-android-apk-updater") as {
  (config: object): object;
  withApkUpdaterManifest: (manifest: Manifest) => Manifest;
  APK_UPDATER_PATHS_XML: string;
  APK_UPDATER_INSTALL_PERMISSION: string;
  APK_UPDATER_PROVIDER_NAME: string;
};

const ROOT = join(import.meta.dir, "..");
const evalAppConfig = (env: Record<string, string | undefined>) => {
  const prev: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) {
    prev[k] = process.env[k];
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  try {
    return appConfig({ config: { name: "DougBot", slug: "dougbot" } }) as {
      android?: { blockedPermissions?: string[] };
      plugins?: unknown[];
      extra?: Record<string, unknown>;
    };
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
};

describe("with-android-apk-updater & Play Store isolation", () => {
  test("adds REQUEST_INSTALL_PACKAGES and ApkUpdaterFileProvider cleanly and is idempotent", () => {
    const base: Manifest = {
      manifest: {
        "uses-permission": [{ $: { "android:name": "android.permission.INTERNET" } }],
        application: [{ $: { "android:name": ".MainApplication" }, provider: [] }],
      },
    };
    const once = plugin.withApkUpdaterManifest(base);
    const twice = plugin.withApkUpdaterManifest(once);
    expect(twice).toEqual(once);

    const perms = once.manifest["uses-permission"] ?? [];
    expect(perms.map((p) => p.$["android:name"])).toEqual([
      "android.permission.INTERNET",
      plugin.APK_UPDATER_INSTALL_PERMISSION,
    ]);

    const providers = once.manifest.application?.[0]?.provider ?? [];
    expect(providers).toHaveLength(1);
    expect(providers[0]?.$["android:name"]).toBe(plugin.APK_UPDATER_PROVIDER_NAME);
    expect(providers[0]?.$["android:authorities"]).toBe(`${"$"}{applicationId}.apkupdater.fileprovider`);
    expect(providers[0]?.["meta-data"]?.[0]?.$["android:resource"]).toBe("@xml/apk_updater_paths");
  });

  test("fails loudly on malformed manifest and ships scoped cache-path XML", () => {
    expect(() => plugin.withApkUpdaterManifest({ manifest: {} })).toThrow(/application/);
    expect(plugin.APK_UPDATER_PATHS_XML).toContain('<cache-path name="apk_updates" path="apk-updates/" />');
    expect(typeof plugin).toBe("function");
  });

  test("local Expo module has no AndroidManifest.xml so Play builds never inherit REQUEST_INSTALL_PACKAGES", () => {
    const manifestPath = join(ROOT, "modules/apk-updater/android/src/main/AndroidManifest.xml");
    expect(existsSync(manifestPath)).toBe(false);
  });

  test("app.config.ts and eas.json strictly gate APK updater away from Play Store and production profiles", () => {
    const eas = JSON.parse(readFileSync(join(ROOT, "eas.json"), "utf8")) as {
      build: Record<string, { env?: Record<string, string>; android?: { env?: Record<string, string> } }>;
    };
    expect(eas.build.apk?.env?.DOUGBOT_APK_UPDATER).toBe("1");
    expect(eas.build.preview?.env?.DOUGBOT_APK_UPDATER).toBe("1");
    expect(eas.build.production?.env?.DOUGBOT_APK_UPDATER).toBeUndefined();
    expect(eas.build.production?.android?.env?.EXPO_PUBLIC_STORE).toBe("play");
    expect(eas.build.production?.android?.env?.DOUGBOT_APK_UPDATER).toBeUndefined();

    const playCfg = evalAppConfig({ DOUGBOT_APK_UPDATER: "1", EXPO_PUBLIC_STORE: "play" });
    expect(playCfg.extra?.apkUpdater).toBe(false);
    expect(playCfg.android?.blockedPermissions).toContain("android.permission.REQUEST_INSTALL_PACKAGES");
    expect(JSON.stringify(playCfg.plugins)).not.toContain("with-android-apk-updater");

    const defaultCfg = evalAppConfig({ DOUGBOT_APK_UPDATER: undefined, EXPO_PUBLIC_STORE: undefined });
    expect(defaultCfg.extra?.apkUpdater).toBe(false);
    expect(defaultCfg.android?.blockedPermissions).toContain("android.permission.REQUEST_INSTALL_PACKAGES");
    expect(JSON.stringify(defaultCfg.plugins)).not.toContain("with-android-apk-updater");

    const apkCfg = evalAppConfig({ DOUGBOT_APK_UPDATER: "1", EXPO_PUBLIC_STORE: undefined });
    expect(apkCfg.extra?.apkUpdater).toBe(true);
    expect(apkCfg.android?.blockedPermissions).not.toContain("android.permission.REQUEST_INSTALL_PACKAGES");
    expect(apkCfg.plugins).toContain("./plugins/with-android-apk-updater");
  });
});
