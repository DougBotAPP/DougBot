import { describe, expect, test } from "bun:test";
import {
  AUTO_CHECK_COOLDOWN_MS,
  androidUpdateCopy,
  formatApkSize,
  isDismissedForBuild,
  isHttpsUrl,
  isNewerAndroidApk,
  parseAndroidLatest,
  shouldAutoCheck,
} from "../src/features/updates/android-update-logic";
import { canSelfUpdateApk, storeOf } from "../src/lib/store-rules";

function createRng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

describe("android APK update logic & property invariants", () => {
  test("parseAndroidLatest accepts valid HTTPS payloads and rejects HTTP or incomplete payloads", () => {
    expect(
      parseAndroidLatest({
        url: "https://cdn.example.com/doug-android.apk",
        packageName: "app.dougbot",
        versionCode: 47,
        versionName: "1.0.2",
        sizeBytes: 125_152_255,
        updatedAt: "2026-12-10T21:00:00Z",
      }),
    ).toEqual({
      url: "https://cdn.example.com/doug-android.apk",
      packageName: "app.dougbot",
      versionCode: 47,
      versionName: "1.0.2",
      sizeBytes: 125_152_255,
      updatedAt: "2026-12-10T21:00:00Z",
    });

    expect(
      parseAndroidLatest({
        url: "http://cdn.example.com/doug-android.apk",
        packageName: "app.dougbot",
        versionCode: 47,
        versionName: "1.0.2",
      }),
    ).toBeNull();
    expect(
      parseAndroidLatest({
        url: "https://a.com/x.apk",
        packageName: "app.dougbot",
        versionCode: 0,
        versionName: "1.0",
      }),
    ).toBeNull();
    expect(parseAndroidLatest(null)).toBeNull();
  });

  test("property: versionCode monotonicity, package isolation, and HTTPS-only invariants across randomized inputs", () => {
    const rng = createRng(0x20261210);
    const packages = ["app.dougbot", "app.dougbot.preview", "com.evil.spoof", ""];
    const schemes = ["https://", "http://", "file://", "ftp://", ""];

    for (let i = 0; i < 300; i++) {
      const installedCode = Math.floor(rng() * 120) - 5;
      const remoteCode = Math.floor(rng() * 120) - 5;
      const pkgA = packages[Math.floor(rng() * packages.length)] ?? "app.dougbot";
      const pkgB = packages[Math.floor(rng() * packages.length)] ?? "app.dougbot";
      const scheme = schemes[Math.floor(rng() * schemes.length)] ?? "https://";
      const url = scheme ? `${scheme}cdn.example.com/build-${i}.apk` : "not-a-url";

      const installed = { packageName: pkgA, versionCode: installedCode, versionName: "1.0.2" };
      const remote = {
        url,
        packageName: pkgB,
        versionCode: remoteCode,
        versionName: "1.0.3",
        sizeBytes: null,
        updatedAt: null,
      };

      const accepted = isNewerAndroidApk(installed, remote);
      const expected = installedCode > 0 && remoteCode > installedCode && pkgA === pkgB && isHttpsUrl(url);
      expect(accepted).toBe(expected);
    }
  });

  test("property: Play Store and iOS exclusion invariant across all OS and store flag permutations", () => {
    for (const os of ["ios", "android", "web"]) {
      for (const playBuild of [true, false]) {
        expect(canSelfUpdateApk(storeOf(os, playBuild))).toBe(os === "android" && !playBuild);
      }
    }
  });

  test("dismissal monotonicity, cooldown check, byte formatting, and localized copy", () => {
    expect(isDismissedForBuild(null, 46)).toBe(false);
    expect(isDismissedForBuild(46, 46)).toBe(true);
    expect(isDismissedForBuild(46, 45)).toBe(true);
    expect(isDismissedForBuild(46, 47)).toBe(false);

    expect(shouldAutoCheck(null, 1000)).toBe(true);
    expect(shouldAutoCheck(1000, 1000 + AUTO_CHECK_COOLDOWN_MS - 1)).toBe(false);
    expect(shouldAutoCheck(1000, 1000 + AUTO_CHECK_COOLDOWN_MS)).toBe(true);

    expect(formatApkSize(125_152_255, "pt-BR")).toBe("119 MB");
    expect(formatApkSize(5 * 1024 * 1024 + 512 * 1024, "pt-BR")).toBe("5,5 MB");
    expect(formatApkSize(5 * 1024 * 1024 + 512 * 1024, "en")).toBe("5.5 MB");
    expect(formatApkSize(0, "pt-BR")).toBeNull();

    const pt = androidUpdateCopy("pt-BR");
    const en = androidUpdateCopy("en");
    expect(pt.subtitle("1.0.2", 47, "119 MB")).toContain("Versão 1.0.2 (47)");
    expect(en.downloading(42)).toContain("42%");
  });
});
