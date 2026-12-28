import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_MADE_ICON, madeIconId } from "@dougbot/client/lib/app-icons";
import { build as easBuild } from "../eas.json";
import { opaquePng } from "../scripts/icon-png.mjs";
import { IOS_MADE_SIZES, jobs as madeIconJobs } from "../scripts/made-icons.mjs";
import * as Doug from "../src/brand/doug-icons.js";

const APP = join(import.meta.dir, "..");
const ROOT = join(APP, "../..");
const readApp = (rel: string) => readFileSync(join(APP, rel), "utf8");
const readRoot = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

function bodyOf(source: string, signature: string): string {
  const start = source.indexOf(signature);
  expect(start).toBeGreaterThan(-1);
  let depth = 0;
  let open = -1;
  for (let i = start; i < source.length; i++) {
    if (source[i] === "{") {
      if (depth === 0) open = i;
      depth++;
    } else if (source[i] === "}") {
      depth--;
      if (depth === 0 && open > -1) return source.slice(open + 1, i);
    }
  }
  throw new Error(`Unclosed body for ${signature}`);
}

interface IconPlugin {
  ICONS: string[];
  MADE_IDS: string[];
  IOS_MADE_VARIANTS: { file: string; suffix: string; size: number }[];
  IOS_MADE_DIR: string;
  iosName: (id: string) => string;
  iosMadeInfoPlist: (plist: Record<string, unknown>) => Record<string, unknown>;
}

const iconPlugin = require("../plugins/with-app-icons") as IconPlugin;

describe("iOS 320 single-look alternate app icons diet", () => {
  test("made-icons emits opaque display-size iOS PNG jobs instead of 1024x1024 catalog icons", () => {
    expect(IOS_MADE_SIZES).toEqual([120, 180, 152, 167]);
    expect(iconPlugin.IOS_MADE_VARIANTS.map((v) => v.size)).toEqual(IOS_MADE_SIZES);
    const all = madeIconJobs();
    const iosJobs = all.filter((j) => j.path.includes("/ios-"));
    expect(iosJobs).toHaveLength(iconPlugin.MADE_IDS.length * IOS_MADE_SIZES.length);
    expect(all.filter((j) => j.path.endsWith("/ios.png"))).toHaveLength(0);
    for (const job of iosJobs) {
      expect(job.opaque).toBe(true);
      expect(job.layer).toBe("whole");
      expect(IOS_MADE_SIZES).toContain(job.width);
    }
  });

  test("display-size opaque RGB PNGs satisfy ITMS-90717 (no alpha) and shrink total bytes vs 1024x1024", () => {
    const svg = Doug.iconSvg(DEFAULT_MADE_ICON, "whole");
    const legacy1024 = opaquePng(svg, 1024);
    let displayBytes = 0;
    for (const size of IOS_MADE_SIZES) {
      const bytes = opaquePng(svg, size);
      // PNG signature + IHDR dimensions + color type 2 (RGB, no alpha channel).
      expect([...bytes.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
      expect(bytes.readUInt32BE(16)).toBe(size);
      expect(bytes.readUInt32BE(20)).toBe(size);
      expect(bytes[25]).toBe(2);
      displayBytes += bytes.length;
    }
    expect(displayBytes).toBeLessThan(legacy1024.length);
  });

  test("with-app-icons registers all 320 made icons in Info.plist for iPhone and iPad idempotently", () => {
    const base = {
      CFBundleDisplayName: "DougBot",
      CFBundleIcons: {
        CFBundlePrimaryIcon: { CFBundleIconName: "AppIcon" },
        CFBundleAlternateIcons: { Existing: { CFBundleIconFiles: ["Existing"] } },
      },
    };
    const snapshot = JSON.stringify(base);
    const out = iconPlugin.iosMadeInfoPlist(base);
    expect(JSON.stringify(base)).toBe(snapshot);

    const iphone = (out.CFBundleIcons as { CFBundleAlternateIcons: Record<string, unknown> }).CFBundleAlternateIcons;
    const ipad = (out["CFBundleIcons~ipad"] as { CFBundleAlternateIcons: Record<string, unknown> })
      .CFBundleAlternateIcons;

    expect(iphone.Existing).toEqual({ CFBundleIconFiles: ["Existing"] });
    const sampleId = madeIconId(DEFAULT_MADE_ICON);
    const sampleName = iconPlugin.iosName(sampleId);
    expect(iphone[sampleName]).toEqual({
      CFBundleIconFiles: [sampleName],
      UIPrerenderedIcon: true,
    });
    expect(ipad[sampleName]).toEqual({
      CFBundleIconFiles: [sampleName, `${sampleName}-76x76`, `${sampleName}-83.5x83.5`],
      UIPrerenderedIcon: true,
    });
    expect(Object.keys(iphone)).toHaveLength(iconPlugin.MADE_IDS.length + 1);
    expect(Object.keys(ipad)).toHaveLength(iconPlugin.MADE_IDS.length);
    expect(iconPlugin.iosMadeInfoPlist(structuredClone(out))).toEqual(out);
  });

  test("with-app-icons optimizes asset catalog for space and keeps only OTHERS in xcassets", () => {
    const src = readApp("plugins/with-app-icons.js");
    expect(src).toContain('build.buildSettings.ASSETCATALOG_COMPILER_OPTIMIZATION = "space"');
    expect(src).toMatch(
      /ASSETCATALOG_COMPILER_ALTERNATE_APPICON_NAMES = `"\$\{OTHERS\.map\(iosName\)\.join\(" "\)\}"`/,
    );
    expect(src).not.toContain("[...OTHERS, ...MADE_IDS].map(iosName)");
    expect(src).toContain("withInfoPlist");
    expect(src).toContain("IOSConfig.XcodeUtils.addResourceFileToGroup");
  });
});

describe("Android build ABI and thin Play Services ML Kit OCR", () => {
  test("GitHub Actions production direct-download APK builds arm64-v8a only while Play AAB keeps both ABIs", () => {
    const yml = readRoot(".github/workflows/android.yml");
    expect(yml).not.toContain("\t");
    expect(easBuild.apk.env.ORG_GRADLE_PROJECT_reactNativeArchitectures).toBe("arm64-v8a");
    expect(yml).toMatch(/task=:app:assembleReleaseWithFirebase\n\s+architectures=arm64-v8a\b(?!,)/);
    expect(yml).toMatch(/task=:app:bundleReleaseWithFirebase\n\s+architectures=arm64-v8a,armeabi-v7a\b/);
    expect(yml).toMatch(/task=assembleRelease\n\s+architectures=arm64-v8a\b(?!,)/);
  });

  test("device-files uses thin Play Services ML Kit text recognition and declares OCR metadata", () => {
    const gradle = readApp("modules/device-files/android/build.gradle");
    expect(gradle).toContain("com.google.android.gms:play-services-mlkit-text-recognition:19.0.1");
    expect(gradle).not.toContain("com.google.mlkit:text-recognition:");

    const manifestPath = join(APP, "modules/device-files/android/src/main/AndroidManifest.xml");
    expect(existsSync(manifestPath)).toBe(true);
    const manifest = readFileSync(manifestPath, "utf8");
    expect(manifest).toContain('android:name="com.google.mlkit.vision.DEPENDENCIES"');
    expect(manifest).toContain('android:value="ocr"');
    expect(manifest).not.toContain("package=");
  });
});

describe("AndroidChatRowView native perf improvements", () => {
  test("android-chat-row declares react-android so OkHttpClientProvider and okhttp3 compile", () => {
    const gradle = readApp("modules/android-chat-row/android/build.gradle");
    expect(gradle).toContain("implementation 'com.facebook.react:react-android'");
  });

  test("AndroidChatRowView uses OkHttp pool, ComponentCallbacks2 trim, background thread pool, and BitmapShader", () => {
    const kt = readApp(
      "modules/android-chat-row/android/src/main/java/app/dougbot/androidchatrow/AndroidChatRowView.kt",
    );
    // OkHttp instead of raw HttpURLConnection
    expect(kt).toContain("import com.facebook.react.modules.network.OkHttpClientProvider");
    expect(kt).toContain("import okhttp3.Request");
    expect(kt).toContain("OkHttpClientProvider.getOkHttpClient().newCall(");
    expect(kt).not.toContain("HttpURLConnection");

    // Memory pressure eviction registered once on applicationContext
    expect(kt).toContain("ComponentCallbacks2");
    expect(kt).toContain("context.applicationContext");
    expect(kt).toContain("TRIM_MEMORY_UI_HIDDEN -> bitmapCache.evictAll()");
    expect(kt).toContain("TRIM_MEMORY_RUNNING_LOW -> bitmapCache.trimToSize(bitmapCache.maxSize() / 2)");
    expect(kt).toContain("trimRegistered.compareAndSet(false, true)");

    // Timeout-enabled background daemon thread pool
    expect(kt).toContain("ThreadPoolExecutor(");
    expect(kt).toContain("allowCoreThreadTimeOut(true)");
    expect(kt).toContain("Process.THREAD_PRIORITY_BACKGROUND");
    expect(kt).toContain("isDaemon = true");
    expect(kt).not.toContain("Executors.newFixedThreadPool");

    // Single-pass BitmapShader with zero allocations or clipPath in onDraw
    expect(kt).toContain("BitmapShader(bmp, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP)");
    const draw = bodyOf(kt, "override fun onDraw(canvas: Canvas)");
    expect(draw).toContain("canvas.drawRoundRect(avatarRect, cornerPx, cornerPx, avatarShaderPaint)");
    expect(draw).not.toContain("clipPath");
    expect(draw).not.toContain("canvas.save()");
    expect(draw).not.toContain("BitmapShader(");
  });
});

describe("WatchBridgeModule and LiveActivityModule iOS fixes", () => {
  test("WatchBridgeModule defers WCSession activation, caches status without JS-thread XPC, dispatches async, and dedupes/prunes faces", () => {
    const swift = readApp("modules/watch-bridge/ios/WatchBridgeModule.swift");
    const onCreate = bodyOf(swift, "OnCreate {");
    expect(onCreate).not.toContain("activate()");
    expect(swift).toContain("OnStartObserving {");
    expect(swift).toContain("self.ensureActivated()");

    const status = bodyOf(swift, 'Function("status")');
    expect(status).toContain("self.delegate.currentSnapshot()");
    expect(status).not.toContain("WCSession.default");

    const syncContext = bodyOf(swift, 'Function("syncContext")');
    expect(syncContext).toContain("self.queue.async");
    expect(syncContext).toContain("updateApplicationContext");

    const transferFace = bodyOf(swift, 'Function("transferFace")');
    expect(transferFace).toContain("self.queue.async");
    expect(transferFace).toContain("existing == data");
    expect(transferFace).toContain("pruneStaleFacesIfNeeded");
    expect(swift).toContain("14 * 24 * 3600");
  });

  test("LiveActivityModule synchronizes state with NSLock, cancels tasks on end/destroy, and caches defaults as static let", () => {
    const swift = readApp("modules/live-activity/ios/LiveActivityModule.swift");
    expect(swift).toContain("private let stateLock = NSLock()");
    expect(swift).toContain("private var watchTasks = [String: (Task<Void, Never>, Task<Void, Never>)]()");
    expect(swift).toContain("private static let defaults: UserDefaults");
    expect(swift).not.toContain("private static var defaults: UserDefaults");

    // JS caller signatures stay intact
    expect(swift).toContain('Function("available")');
    expect(swift).toContain('Function("list")');
    expect(swift).toContain('Function("takePresses")');

    // End handler cancels sibling pushTokenUpdates task and evicts id from all maps
    const watch = bodyOf(swift, "private func watch(_ activity: Activity<DougActivityAttributes>)");
    expect(watch).toContain("self.tokens.removeValue(forKey: id)");
    expect(watch).toContain("self.watched.remove(id)");
    expect(watch).toContain("self.watchTasks.removeValue(forKey: id)");
    expect(watch).toContain("tasks?.0.cancel()");

    // OnDestroy cancels all tasks
    const onDestroy = bodyOf(swift, "OnDestroy {");
    expect(onDestroy).toContain("tokenTask.cancel()");
    expect(onDestroy).toContain("stateTask.cancel()");
  });
});

describe("Apple Watch extensions, Live Activity views, and CarPlay optimizations", () => {
  test("WatchAPIClient streams voice uploads from temp file, disables URLCache, drops pre-ready subscribe, and sends If-None-Match on boot", () => {
    const swift = readApp("targets/watch/Services/WatchAPIClient.swift");
    expect(swift).toContain("config.urlCache = nil");
    expect(swift).toContain(".reloadIgnoringLocalCacheData");
    expect(swift).not.toContain("URLSession.shared");
    expect(swift).toContain("Self.session.upload(for: request, fromFile: fileUrl)");
    expect(swift).toContain("defer { try? FileManager.default.removeItem(at: tempUrl) }");
    expect(swift).toContain('req.setValue(cached.etag, forHTTPHeaderField: "If-None-Match")');
    expect(swift).toContain('http.value(forHTTPHeaderField: "ETag")');
    expect(swift).toContain("http.statusCode == 304");

    // Duplicate pre-ready subscribe loop removed from open(), kept in handle() case "ready"
    const open = bodyOf(swift, "private func open()");
    expect(open).not.toContain('"subscribe"');
    const handle = bodyOf(swift, "private func handle(_ message: URLSessionWebSocketTask.Message)");
    expect(handle).toContain('case "ready":');
    expect(handle).toContain('"subscribe"');
  });

  test("WatchDougFace, DougLook, and DougWatchWidget use bounded NSCache with ImageIO downsampling and single-step GeometryReader", () => {
    for (const rel of [
      "targets/watch/Components/WatchDougFace.swift",
      "targets/live-activity/DougLook.swift",
      "targets/watch-widget/DougWatchWidget.swift",
    ]) {
      const swift = readApp(rel);
      expect(swift).toContain("import ImageIO");
      expect(swift).toContain("NSCache<NSString, UIImage>");
      expect(swift).toContain("totalCostLimit");
      expect(swift).toContain("CGImageSourceCreateThumbnailAtIndex");
    }

    const watchFace = readApp("targets/watch/Components/WatchDougFace.swift");
    expect(watchFace).not.toContain("private var images: [String: UIImage]");

    const look = readApp("targets/live-activity/DougLook.swift");
    const stepSegments = bodyOf(look, "struct StepSegments: View");
    // Only the active step branch uses GeometryReader, not the outer ForEach body.
    expect(stepSegments).toMatch(/else if i == done && now \{\s*GeometryReader/);
  });

  test("DougCarKeychain short-circuits open() once migrated and supports reset()", () => {
    const swift = readApp("plugins/carplay/DougCarScene.swift");
    const open = bodyOf(swift, "static func open(force: Bool = false)");
    expect(open).toContain("if !force && UserDefaults.standard.bool(forKey: flag) { return }");
    expect(open).toContain("UserDefaults.standard.removeObject(forKey: flag)");
    expect(swift).toContain("@objc static func reset()");
  });
});
