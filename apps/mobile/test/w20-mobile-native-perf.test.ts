import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const APP = path.join(import.meta.dir, "..");
const read = (rel: string) => fs.readFileSync(path.join(APP, rel), "utf8");

describe("Expo config plugins: performance & functional invariants", () => {
  test("with-android-performance strips verbose/debug/info Android Log calls in R8 while keeping warnings/errors", () => {
    const perf = require("../plugins/with-android-performance") as {
      withPerfProguardRules: (text: string) => string;
      PERF_PROGUARD_MARK: string;
    };
    const rules = perf.withPerfProguardRules("");
    expect(rules).toContain("-assumenosideeffects class android.util.Log");
    expect(rules).toContain("public static int v(...);");
    expect(rules).toContain("public static int d(...);");
    expect(rules).toContain("public static int i(...);");
    // Crash diagnostics stay intact.
    expect(rules).not.toContain("public static int w(...);");
    expect(rules).not.toContain("public static int e(...);");
    // Strict idempotency.
    expect(perf.withPerfProguardRules(rules)).toBe(rules);
  });

  test("with-app-icons hoists Android mkdirSync to 3 dirs, caches Contents.json, and memoizes madeFiles across iOS+Android", async () => {
    const iconsPlugin = require("../plugins/with-app-icons") as {
      (
        config: Record<string, unknown>,
      ): {
        mods: {
          ios: { dangerous: (c: Record<string, unknown>) => Promise<unknown> };
          android: { dangerous: (c: Record<string, unknown>) => Promise<unknown> };
        };
      };
      ICONS: string[];
      MADE: { grounds: string[]; colors: string[]; faces: string[]; poses: string[] };
      MADE_IDS: string[];
      iosName: (id: string) => string;
      androidRes: (id: string) => string;
      iosContents: (files: { filename: string; appearance: string | null }[]) => unknown;
    };

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "doug-app-icons-perf-"));
    try {
      const sources = [
        "scripts/made-icons.mjs",
        "scripts/icon-png.mjs",
        "src/brand/doug-icons.js",
        "src/brand/dougbot-avatar.js",
      ];
      for (const rel of sources) {
        const dst = path.join(tmp, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(path.join(APP, rel), dst);
      }

      const hash = createHash("sha1");
      for (const rel of sources) hash.update(fs.readFileSync(path.join(tmp, rel)));
      hash.update(fs.readFileSync(require.resolve("@dougbot/ui/brand/dougbot-avatar", { paths: [APP] })));
      const cacheDir = path.join(tmp, "node_modules", ".cache", "app-icons", hash.digest("hex").slice(0, 16));
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(path.join(cacheDir, "done"), "");
      const stubPng = Buffer.from("89504e470d0a1a0a", "hex");

      for (const id of iconsPlugin.ICONS.slice(1)) {
        const dir = path.join(tmp, "assets", "app-icons", id);
        fs.mkdirSync(dir, { recursive: true });
        for (const f of [
          "ios.png",
          "ios-dark.png",
          "ios-tinted.png",
          "android-background.png",
          "android-foreground.png",
          "android-monochrome.png",
          "android-legacy.png",
        ]) {
          fs.writeFileSync(path.join(dir, f), stubPng);
        }
      }
      for (const pose of iconsPlugin.MADE.poses) {
        const tail = pose === "peek" ? "-peek" : "";
        for (const ground of iconsPlugin.MADE.grounds)
          for (const color of iconsPlugin.MADE.colors) {
            const dir = path.join(cacheDir, `back-${ground}-${color}${tail}`);
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, "android-background.png"), stubPng);
          }
        for (const face of iconsPlugin.MADE.faces) {
          const dir = path.join(cacheDir, `mono-${face}${tail}`);
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, "android-monochrome.png"), stubPng);
        }
      }
      for (const id of iconsPlugin.MADE_IDS) {
        const dir = path.join(cacheDir, id);
        fs.mkdirSync(dir, { recursive: true });
        for (const f of ["ios.png", "android-foreground.png", "android-legacy.png"]) {
          fs.writeFileSync(path.join(dir, f), stubPng);
        }
      }

      const iosRoot = path.join(tmp, "ios");
      const androidRoot = path.join(tmp, "android");
      fs.mkdirSync(path.join(iosRoot, "DougBot", "Images.xcassets"), { recursive: true });
      fs.mkdirSync(path.join(androidRoot, "app", "src", "main", "res"), { recursive: true });

      const cfg = iconsPlugin({});
      let mkdirCalls = 0;
      let readCalls = 0;
      let stringifyCalls = 0;
      const origMkdir = fs.mkdirSync;
      const origRead = fs.readFileSync;
      const origStringify = JSON.stringify;

      fs.mkdirSync = ((...args: Parameters<typeof fs.mkdirSync>) => {
        mkdirCalls++;
        return origMkdir(...args);
      }) as typeof fs.mkdirSync;
      fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
        readCalls++;
        return origRead(...args);
      }) as typeof fs.readFileSync;
      JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
        stringifyCalls++;
        return origStringify(...args);
      }) as typeof JSON.stringify;

      try {
        await cfg.mods.ios.dangerous({
          modRequest: { projectRoot: tmp, platformProjectRoot: iosRoot, projectName: "DougBot" },
        });
        const iosReadCalls = readCalls;
        const iosMkdirCalls = mkdirCalls;
        await cfg.mods.android.dangerous({
          modRequest: { projectRoot: tmp, platformProjectRoot: androidRoot },
        });
        const androidMkdirCalls = mkdirCalls - iosMkdirCalls;
        const androidReadCalls = readCalls - iosReadCalls;

        // Hoisted to the 3 target resource directories instead of 712 per-file recursive mkdirSync calls.
        expect(androidMkdirCalls).toBe(3);
        // Contents.json templates are pre-serialized once at module load instead of 324x per prebuild.
        expect(stringifyCalls).toBe(0);
        // madeFiles() hashes the 5 generator sources once on iOS and hits the memoized cache on Android.
        expect(iosReadCalls).toBe(5);
        expect(androidReadCalls).toBe(0);
      } finally {
        fs.mkdirSync = origMkdir;
        fs.readFileSync = origRead;
        JSON.stringify = origStringify;
      }

      // Functional output verification across iOS & Android outputs.
      const sampleMade = iconsPlugin.MADE_IDS[0] ?? "made-day-green-normal";
      const sampleIosContents = fs.readFileSync(
        path.join(
          iosRoot,
          "DougBot",
          "Images.xcassets",
          `${iconsPlugin.iosName(sampleMade)}.appiconset`,
          "Contents.json",
        ),
        "utf8",
      );
      expect(JSON.parse(sampleIosContents)).toEqual(
        iconsPlugin.iosContents([{ filename: "App-Icon-1024x1024@1x.png", appearance: null }]),
      );
      const readyContents = fs.readFileSync(
        path.join(iosRoot, "DougBot", "Images.xcassets", "AppIcon-moon.appiconset", "Contents.json"),
        "utf8",
      );
      expect(JSON.parse(readyContents).images).toHaveLength(3);
      const sampleXml = fs.readFileSync(
        path.join(
          androidRoot,
          "app",
          "src",
          "main",
          "res",
          "mipmap-anydpi-v26",
          `${iconsPlugin.androidRes(sampleMade)}.xml`,
        ),
        "utf8",
      );
      expect(sampleXml).toContain("<adaptive-icon");
      expect(sampleXml).toContain("ic_launcher_made_back_day_green");
      expect(sampleXml).toContain("ic_launcher_made_mono_normal");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("iOS and watchOS native module & target performance invariants", () => {
  test("DougFold iOS deduplicates emissions, skips orientation observer when hinge inactive, and cleans up safely in OnDestroy", () => {
    const header = read("modules/doug-fold/ios/DougFoldHinge.h");
    const impl = read("modules/doug-fold/ios/DougFoldHinge.m");
    const mod = read("modules/doug-fold/ios/DougFoldModule.swift");

    expect(header).toContain("@property (nonatomic, readonly) BOOL active;");
    expect(impl).toContain("self.hasEmitted && [self.lastAxis isEqualToString:axis]");
    expect(impl).toContain("self.hasEmitted = NO;");
    expect(mod).toContain("guard hinge.active else { return }");
    // OnDestroy captures the state holder strongly instead of [weak self] so teardown runs even as Module deallocates.
    const onDestroy = mod.slice(mod.indexOf("OnDestroy {"));
    expect(onDestroy).toContain("let state = self.state");
    expect(onDestroy).not.toMatch(/OnDestroy\s*\{\s*DispatchQueue\.main\.async\s*\{\s*\[weak self\]/);
  });

  test("DougLevelBars visits each presented view controller once and skips hidden windows / unattached scenes", () => {
    const bars = read("modules/doug-fold/ios/DougLevelBars.m");
    expect(bars).toContain("presented.presentingViewController == controller");
    expect(bars).toContain("UISceneActivationStateUnattached");
    expect(bars).toContain("if (window.hidden) continue;");
  });

  test("DeviceFilesModule runs Vision OCR on a dedicated concurrent queue inside autoreleasepool with downsampling", () => {
    const src = read("modules/device-files/ios/DeviceFilesModule.swift");
    expect(src).toContain("import ImageIO");
    expect(src).toContain("attributes: .concurrent");
    expect(src).toContain(".runOnQueue(Self.ocrQueue)");
    expect(src).toContain("try autoreleasepool {");
    expect(src).toContain("CGImageSourceCreateThumbnailAtIndex");
    expect(src).toContain("kCGImageSourceThumbnailMaxPixelSize");
  });

  test("DougTalkBridge.refresh dispatches AppShortcuts indexing off the JS thread with coalescing", () => {
    const src = read("plugins/talk-shortcuts/DougTalkShortcuts.swift");
    expect(src).toContain('DispatchQueue(label: "app.dougbot.talk-shortcuts.refresh", qos: .utility)');
    expect(src).toContain("Self.pending?.cancel()");
    expect(src).toContain("Self.queue.asyncAfter(deadline: .now() + Self.coalesceDelay, execute: work)");
  });

  test("NotificationService short-circuits non-block pushes before mutableCopy, skips unchanged XPC writes/delay, and guards delivery with NSLock", () => {
    const src = read("targets/notification-service/NotificationService.swift");
    expect(src).toContain("private let lock = NSLock()");
    expect(src).toContain("Self.sameActions(current.actions, actions)");
    // Non-block check precedes mutableCopy().
    expect(src.indexOf("category.hasPrefix(Self.blockPrefix)")).toBeLessThan(src.indexOf("mutableCopy()"));
    // Delivery helper clears both references to avoid retaining payloads in the 24 MB extension.
    expect(src).toContain("contentHandler = nil");
    expect(src).toContain("bestAttempt = nil");
  });

  test("DougLiveActivity preloads primary face once per Dynamic Island snapshot, suppresses AOD shadows, and uses Equatable subviews", () => {
    const src = read("targets/live-activity/DougLiveActivity.swift");
    expect(src).toContain("let primaryFace = FaceStore.image(agentId: s.agentId, look: look, dark: true)");
    expect(src).toContain("private struct PreloadedFace: View, Equatable");
    expect(src).toContain("radius: dimmed ? 0 : 3");
    expect(src).toContain("radius: (stale || dimmed) ? 0 : 3");
    expect(src).toContain('detail.range(of: " · ")');
    expect(src).not.toContain("components(separatedBy:");
    expect(src).toContain(".textCase(.uppercase)");
    for (const view of ["NameLine", "WhereMark", "OthersCount", "Detail", "AnswerButtons", "CompactMark"]) {
      expect(src).toContain(`private struct ${view}: View, Equatable`);
    }
  });

  test("DougCallActivity preloads caller face once per snapshot, eliminates CallWave per-render arrays/AOD shadows, and uses Equatable subviews", () => {
    const src = read("targets/live-activity/DougCallActivity.swift");
    expect(src).toContain("let callFace = FaceStore.image(agentId: a.agentId, look: look, dark: true)");
    expect(src).toContain("private static let flat: [CGFloat] = Array(repeating: 0.12, count: 14)");
    expect(src).toContain("ForEach(bars.indices, id: \\.self)");
    expect(src).not.toContain("Array(bars.enumerated())");
    expect(src).toContain("radius: dimmed ? 0 : 4");
    expect(src).toContain("radius: dimmed ? 0 : 3");
    for (const view of ["PreloadedCallFace", "CallFace", "CallWords", "CallTime", "CallWave", "CallButtons"]) {
      expect(src).toContain(`private struct ${view}: View, Equatable`);
    }
  });

  test("DougActivityAttributes copies stay byte-identical and decode optional APNs fields via decodeIfPresent", () => {
    const target = read("targets/live-activity/DougActivityAttributes.swift");
    const mod = read("modules/live-activity/ios/DougActivityAttributes.swift");
    expect(mod).toBe(target);
    expect(target.match(/c\.decodeIfPresent\(/g)).toHaveLength(18);
    expect(target).not.toContain("c.decode(");
  });

  test("DougTalkWidgets caches App Group defaults/decoder, skips [Agent] decoding, and precomputes widgetURL outside body", () => {
    const src = read("targets/live-activity/DougTalkWidgets.swift");
    expect(src).toContain("private enum TalkWidgetStore");
    expect(src).toContain("private struct AgentNameOnly: Decodable");
    expect(src).toContain("content.widgetURL(entry.url)");
    expect(src).not.toContain("DougTalk.config?.agentName");
    expect(src).not.toContain("DougTalk.url(mode:");
  });

  test("DeskKeysModule registers observer lazily on OnStartObserving, removes UIKeyCommands in OnDestroy, and skips unchanged sets", () => {
    const src = read("modules/desk-keys/ios/DeskKeysModule.swift");
    expect(src).toContain('OnStartObserving("key")');
    expect(src).toContain('OnStopObserving("key")');
    expect(src).not.toContain("OnCreate {");
    expect(src).toContain("state.clearCommands()");
    expect(src).toContain("if nextRoot === self.state.root && nextKeys == self.state.lastKeys { return }");
  });

  test("DougCar.m removes its one-shot UIApplicationDidFinishLaunchingNotification observer token", () => {
    const src = read("plugins/carplay/DougCar.m");
    expect(src).toContain("__block id token = nil;");
    expect(src).toContain("[NSNotificationCenter.defaultCenter removeObserver:token];");
  });

  test("watchOS app, keychain, strings, and slide-to-approve eliminate redundant syncs, flash writes, allocations, and 60Hz drag diffs", () => {
    const watchApp = read("targets/watch/DougWatchApp.swift");
    expect(watchApp).toContain("private static let refreshCooldown: TimeInterval = 15");
    expect(watchApp).toContain("private static let syncCooldown: TimeInterval = 60");
    expect(watchApp).toContain("let fromBackground = oldPhase == .background");

    const keychain = read("targets/watch/Services/WatchKeychain.swift");
    expect(keychain).toContain("private static let lock = NSLock()");
    expect(keychain).toContain("private static let encoder = JSONEncoder()");
    expect(keychain).toContain("private static let decoder = JSONDecoder()");
    expect(keychain).toContain("private static let baseQuery: [String: Any]");
    expect(keychain).toContain("if cached == next { return true }");

    const strings = read("targets/watch/Design/WatchStrings.swift");
    expect(strings).toContain("locale.utf8.makeIterator()");
    expect(strings).not.toContain("locale.lowercased()");

    const slide = read("targets/watch/Components/WatchSlideToApprove.swift");
    expect(slide).toContain("private struct SlideThumb: View, Equatable");
    expect(slide).toContain("SlideThumb(done: done, size: thumbSize)");
    expect(slide).toContain("if next != progress { progress = next }");
    expect(slide).toContain("private static let trackBevel = WatchTheme.bevel");
  });
});

describe("Android native module performance invariants", () => {
  test("LiveConnectionPackage evicts idle pool only on true backgrounding via daemon executor and 25s HTTP/2 ping", () => {
    const src = read(
      "modules/live-connection/android/src/main/java/app/dougbot/liveconnection/LiveConnectionPackage.kt",
    );
    expect(src).toContain("registerActivityLifecycleCallbacks");
    expect(src).toContain("remaining == 0 && !activity.isChangingConfigurations");
    expect(src).toContain("Executors.newSingleThreadExecutor");
    expect(src).toContain('Thread(runnable, "doug-net-evict").apply { isDaemon = true }');
    expect(src).toContain(".pingInterval(25, TimeUnit.SECONDS)");
    expect(src).not.toContain("Thread { pool.evictAll() }.start()");
  });

  test("DougFoldModule uses lifecycle-managed appContext.mainQueue, caches lastSent across resumes, and moves hinge sensor off UI thread", () => {
    const src = read("modules/doug-fold/android/src/main/java/app/dougbot/fold/DougFoldModule.kt");
    expect(src).toContain("appContext.mainQueue.launch");
    expect(src).not.toContain("CoroutineScope(Dispatchers.Main.immediate)");
    expect(src).toContain("private var lastSent: Map<String, Any>? = null");
    expect(src).toContain("if (next != lastSent)");
    expect(src).toContain('HandlerThread("doug-fold-hinge")');
    expect(src).toContain("thread.quitSafely()");
  });

  test("TalkActivities inflates overLock layout once, cancels pending unlock runnable onPause, and caches KeyguardManager", () => {
    const src = read("modules/talk-entry/android/src/main/java/app/dougbot/talkentry/TalkActivities.kt");
    expect(src).toContain("private var overLockShown = false");
    expect(src).toContain("if (overLockShown) return");
    expect(src).toContain("handler.removeCallbacks(askUnlockRunnable)");
    expect(src).toContain("private val keyguard: KeyguardManager by lazy(LazyThreadSafetyMode.NONE)");
  });

  test("TalkEntryModule caches ComponentNames and state Binder IPC results with foreground invalidation", () => {
    const src = read("modules/talk-entry/android/src/main/java/app/dougbot/talkentry/TalkEntryModule.kt");
    expect(src).toContain("ConcurrentHashMap<String, ComponentName>()");
    expect(src).toContain("OnActivityEntersForeground");
    expect(src).toContain("cachedCanAddWidget");
    expect(src).toContain("cachedIcon");
    expect(src).toContain("cachedAssistant");
  });

  test("EdgeSwipeModule skips pre-layout zero-width views and identical/already-empty gesture exclusion rects", () => {
    const src = read("modules/edge-swipe/android/src/main/java/app/dougbot/edgeswipe/EdgeSwipeModule.kt");
    expect(src).toContain("if (current.isEmpty()) return@AsyncFunction");
    expect(src).toContain("if (right <= 0) return@AsyncFunction");
    expect(src).toContain("prev.left == left && prev.top == topPx && prev.right == right && prev.bottom == bottomPx");
  });

  test("TalkTileService caches app subtitle and skips redundant SystemUI updateTile IPC when unchanged", () => {
    const src = read("modules/talk-entry/android/src/main/java/app/dougbot/talkentry/TalkTileService.kt");
    expect(src).toContain("private val appSubtitle: CharSequence by lazy(LazyThreadSafetyMode.NONE)");
    expect(src).toContain("TextUtils.equals(tile.label, wantedLabel)");
  });

  test("TalkWidgetProvider reuses 2 PendingIntents across layouts and updates all widget IDs in a single batch IPC", () => {
    const src = read("modules/talk-entry/android/src/main/java/app/dougbot/talkentry/TalkWidgetProvider.kt");
    expect(src).toContain("if (ids.isEmpty()) return");
    expect(src).toContain("manager.updateAppWidget(ids, views(context))");
    expect(src).toContain("val voice = press(context, TalkMode.VOICE)");
    expect(src).toContain("val dictate = press(context, TalkMode.DICTATE)");
  });

  test("TalkRequests lazily initializes SecureRandom and encodes hex tickets with a zero-Formatter lookup table", () => {
    const src = read("modules/talk-entry/android/src/main/java/app/dougbot/talkentry/TalkRequests.kt");
    expect(src).toContain("private val random by lazy { SecureRandom() }");
    expect(src).toContain("private val HEX = charArrayOf");
    expect(src).not.toContain('"%02x".format');
  });
});
