import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import zlib, { inflateSync } from "node:zlib";
import { Resvg } from "@resvg/resvg-js";
import {
  compositeOver,
  encodeRgbaPng,
  opaquePng,
  png,
  renderRgba,
  rounded,
  trimOverlay,
} from "../scripts/icon-png.mjs";
import { expectedFileCount } from "../scripts/made-icons.mjs";
import * as Doug from "../src/brand/doug-icons.js";

const MOBILE = join(import.meta.dir, "..");
const read = (rel: string) => readFileSync(join(MOBILE, rel), "utf8");

type DougExtended = typeof Doug & {
  iconBaseSvg(icon: Partial<Doug.DougIcon>, layer?: "whole" | "front"): string;
  iconEyesSvg(icon: Partial<Doug.DougIcon>, layer?: "whole" | "front"): string;
};
const dougExt = Doug as DougExtended;

/** Checks that `{ }`, `( )`, `[ ]` are balanced outside line/block comments and double-quoted strings. */
function checkBalancedDelimiters(source: string): string | null {
  const stack: string[] = [];
  const pairs: Record<string, string> = { "}": "{", ")": "(", "]": "[" };
  let i = 0;
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;
  while (i < source.length) {
    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";
    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      i++;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (inString) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 2;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 2;
      continue;
    }
    if (ch === '"') {
      inString = true;
      i++;
      continue;
    }
    if (ch === "{" || ch === "(" || ch === "[") {
      stack.push(ch);
    } else if (ch === "}" || ch === ")" || ch === "]") {
      const top = stack.pop();
      if (top !== pairs[ch]) return `mismatch at offset ${i}: expected ${pairs[ch]}, got ${top ?? "empty"}`;
    }
    i++;
  }
  return stack.length === 0 ? null : `unclosed delimiters: ${stack.join("")}`;
}

/** Parses PNG chunks, validates signature + every chunk CRC32, and decodes uncompressed RGBA/RGB pixels. */
function parseAndVerifyPng(buf: Buffer) {
  expect([...buf.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  const chunks: { type: string; data: Buffer }[] = [];
  let offset = 8;
  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const data = buf.subarray(offset + 8, offset + 8 + length);
    const storedCrc = buf.readUInt32BE(offset + 8 + length);
    const computedCrc = zlib.crc32(buf.subarray(offset + 4, offset + 8 + length)) >>> 0;
    expect(storedCrc).toBe(computedCrc);
    chunks.push({ type, data });
    offset += 12 + length;
  }
  expect(offset).toBe(buf.length);
  const ihdr = chunks.find((c) => c.type === "IHDR")?.data;
  expect(ihdr).toBeDefined();
  const width = ihdr?.readUInt32BE(0) ?? 0;
  const height = ihdr?.readUInt32BE(4) ?? 0;
  const bitDepth = ihdr?.[8] ?? 0;
  const colorType = ihdr?.[9] ?? 0;
  expect(chunks.at(-1)?.type).toBe("IEND");

  const idat = Buffer.concat(chunks.filter((c) => c.type === "IDAT").map((c) => c.data));
  const raw = inflateSync(idat);
  const bpp = colorType === 2 ? 3 : 4;
  const stride = width * bpp + 1;
  expect(raw.length).toBe(stride * height);
  const pixels = new Uint8Array(width * height * bpp);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * stride] ?? 0;
    const rowOut = y * width * bpp;
    for (let x = 0; x < width * bpp; x++) {
      const val = raw[y * stride + 1 + x] ?? 0;
      const left = x >= bpp ? (pixels[rowOut + x - bpp] ?? 0) : 0;
      pixels[rowOut + x] = filter === 1 ? (val + left) & 255 : val;
    }
  }
  return { width, height, bitDepth, colorType, pixels };
}

describe("iOS native StageView shared 128x256 CGImage backdrop", () => {
  test("expo-module.config.json, StageView.podspec, and StageViewModule.swift are configured cleanly", () => {
    const config = JSON.parse(read("modules/android-stage/expo-module.config.json")) as {
      platforms: string[];
      android: { modules: string[] };
      apple: { modules: string[] };
    };
    expect(config.platforms).toContain("android");
    expect(config.platforms).toContain("apple");
    expect(config.apple.modules).toEqual(["StageViewModule"]);

    const podspec = read("modules/android-stage/ios/StageView.podspec");
    expect(podspec).toContain("s.name           = 'StageView'");
    expect(podspec).toContain("s.dependency 'ExpoModulesCore'");
    expect(podspec).toContain("s.static_framework = true");
    expect(podspec).toContain("'CoreGraphics', 'UIKit'");

    const swift = read("modules/android-stage/ios/StageViewModule.swift");
    expect(checkBalancedDelimiters(swift)).toBeNull();
    expect(swift).toContain('Name("AndroidStage")');
    expect(swift).toContain("View(IOSStageView.self)");
    expect(swift).toContain("OnViewDidUpdateProps");
    expect(swift).toContain("bitmapWidth = 128");
    expect(swift).toContain("bitmapHeight = 256");
    expect(swift).toContain("isOpaque = true");
    expect(swift).toContain("isUserInteractionEnabled = false");
    expect(swift).toContain("layer.contentsGravity = .resize");
    expect(swift).toContain("layer.contents = image");
    expect(swift).toContain("private static var imageCache: [BackdropKey: CGImage]");
    expect(swift).toContain("ctx.scaleBy(x: 1, y: -1)");
    // Must not override draw(_:) so CoreAnimation allocates zero full-screen CABackingStore.
    expect(swift).not.toMatch(/override\s+func\s+draw\s*\(/);

    for (const prop of [
      "baseColor",
      "topLeftColor",
      "topLeftAlpha",
      "topLeftRx",
      "topLeftRy",
      "bottomRightColor",
      "bottomRightAlpha",
      "bottomRightRx",
      "bottomRightRy",
    ]) {
      expect(swift).toContain(`Prop("${prop}")`);
    }

    // Stop offsets match vidro-lima.ts and AndroidStageView.kt identically.
    const swiftOffsets = /stopOffsets: \[CGFloat\] = \[([^\]]*)\]/.exec(swift)?.[1];
    const jsOffsets = /STAGE_STOP_OFFSETS = \[([^\]]*)\]/.exec(read("src/ui/motion/vidro-lima.ts"))?.[1];
    expect(swiftOffsets).toBeDefined();
    expect(jsOffsets).toBeDefined();
    const nums = (s: string) => s.split(",").map((v) => Number(v.trim()));
    expect(nums(swiftOffsets ?? "")).toEqual(nums(jsOffsets ?? ""));
  });

  test("Stage.tsx routes iOS to IOSStageView with clean SVG fallback when native module is absent", () => {
    const stage = read("src/ui/Stage.tsx");
    expect(stage).toContain('import { IOSStageView } from "../../modules/android-stage/src";');
    expect(stage).toContain('if (Platform.OS === "ios" && IOSStageView)');
    expect(stage).toContain("<IOSStageView");
    // SVG fallback stays intact for Expo Go / tests / older binaries.
    expect(stage).toContain("<Svg");

    const resolver = read("modules/android-stage/src/index.ts");
    expect(resolver).toContain('if (Platform.OS !== "ios") return null;');
    expect(resolver).toContain('requireOptionalNativeModule("AndroidStage")');
  });
});

describe("WatchOS battery, SwiftUI invalidation, and CoreAudio optimizations", () => {
  const watchFiles = [
    "targets/watch/Services/WatchStore.swift",
    "targets/watch/Services/WatchVoiceEngine.swift",
    "targets/watch/Components/WatchDougFace.swift",
    "targets/watch/Views/VoiceHomeView.swift",
    "targets/watch/Views/LiveCallView.swift",
    "targets/watch/Views/WatchRootView.swift",
    "targets/watch/DougWatchApp.swift",
  ];

  test("all modified WatchOS Swift files have balanced delimiters", () => {
    for (const file of watchFiles) {
      expect({ file, err: checkBalancedDelimiters(read(file)) }).toEqual({ file, err: null });
    }
  });

  test("WatchStore isolates 20 Hz audioLevel into WatchAudioMeter and throttles lifecycle wakeups", () => {
    const store = read("targets/watch/Services/WatchStore.swift");
    expect(store).toContain("final class WatchAudioMeter: ObservableObject");
    expect(store).toContain("let audioMeter = WatchAudioMeter()");
    expect(store).not.toContain("@Published var audioLevel");
    expect(store).toContain("func handleForeground()");
    expect(store).toContain("func enterBackground()");
    expect(store).toContain("foregroundRefreshCooldown");
    expect(store).toContain("foregroundSyncCooldown");
    expect(store).toContain("socket.disconnect()");

    const app = read("targets/watch/DougWatchApp.swift");
    expect(app).toContain(".environmentObject(store.audioMeter)");
    expect(app).toContain("store.handleForeground()");
    expect(app).toContain("store.enterBackground()");

    const root = read("targets/watch/Views/WatchRootView.swift");
    expect(root).toContain(".environmentObject(store.audioMeter)");

    // No Watch view may observe store.audioLevel directly anymore.
    const liveCall = read("targets/watch/Views/LiveCallView.swift");
    expect(liveCall).not.toContain("store.audioLevel");
    expect(liveCall).toContain("private struct LiveAuroraGlow: View");
    expect(liveCall).toContain("private struct LiveAgentOrb: View");
    expect(liveCall).toContain("private struct LiveWaveform: View");
    expect(liveCall).toContain("private struct LiveRecordingMeter: View");
    const liveCallBody = liveCall.slice(
      liveCall.indexOf("struct LiveCallView: View"),
      liveCall.indexOf("private struct LiveAuroraGlow: View"),
    );
    expect(liveCallBody).not.toContain("@EnvironmentObject private var audioMeter");
  });

  test("WatchDougFace rasterizes static shells with drawingGroup and pauses offscreen/inactive animations", () => {
    const face = read("targets/watch/Components/WatchDougFace.swift");
    expect(face).toContain(".drawingGroup()");
    expect(face).toContain("@Environment(\\.scenePhase) private var scenePhase");
    expect(face).toContain("scenePhase == .active");
    expect(face).toContain("paused: isLuminanceReduced || scenePhase != .active");

    const home = read("targets/watch/Views/VoiceHomeView.swift");
    expect(home).toContain("isDimmed: isLuminanceReduced || !isFocused");
    expect(home).toContain("animated: isFocused && !isLuminanceReduced");
  });

  test("WatchVoiceEngine uses Accelerate vDSP, non-blocking ring handoff, and circular byte buffer", () => {
    const voice = read("targets/watch/Services/WatchVoiceEngine.swift");
    expect(voice).toContain("import Accelerate");
    expect(voice).toContain("import os");
    expect(voice).toContain("vDSP_vflt16");
    expect(voice).toContain("vDSP_vsmul");
    expect(voice).toContain("vDSP_rmsqv");
    expect(voice).toContain("os_unfair_lock_trylock");
    expect(voice).toContain("DispatchSource.makeUserDataAddSource(queue: captureQueue)");
    expect(voice).toContain("private final class CaptureSlotRing");
    expect(voice).not.toContain("pending.removeFirst(");

    // CoreAudio tap closure must not call locked(), NSLock, or socket.send directly.
    const tapIdx = voice.indexOf("input.installTap(");
    expect(tapIdx).toBeGreaterThan(-1);
    const tapBlock = voice.slice(tapIdx, voice.indexOf("\n    }", tapIdx));
    expect(tapBlock).toContain("enqueueFromAudioThread");
    expect(tapBlock).not.toContain("locked");
    expect(tapBlock).not.toContain("socket.send");

    const watchConfig = read("targets/watch/expo-target.config.js");
    expect(watchConfig).toContain('"Accelerate"');
  });
});

describe("Android native radio/PDF/OCR and PrintReview optimizations", () => {
  test("LiveConnectionPackage uses 25s pingInterval, onActivityStopped eviction, and shared executor", () => {
    const live = read(
      "modules/live-connection/android/src/main/java/app/dougbot/liveconnection/LiveConnectionPackage.kt",
    );
    expect(checkBalancedDelimiters(live)).toBeNull();
    expect(live).toContain("PING_INTERVAL_SECONDS = 25L");
    expect(live).toContain(".pingInterval(PING_INTERVAL_SECONDS, TimeUnit.SECONDS)");
    expect(live).not.toContain(".pingInterval(5,");
    expect(live).toContain("override fun onActivityStopped(activity: Activity)");
    expect(live).toContain("!activity.isChangingConfigurations");
    expect(live).toContain("evictExecutor.execute");
    expect(live).not.toContain("override fun onPause(");
    expect(live).not.toContain("Thread { pool.evictAll() }.start()");
  });

  test("DeviceFilesModule caches PdfRenderer + TextRecognizer, closes on OnDestroy, and downsamples OCR", () => {
    const dev = read("modules/device-files/android/src/main/java/app/dougbot/devicefiles/DeviceFilesModule.kt");
    expect(checkBalancedDelimiters(dev)).toBeNull();
    expect(dev).toContain("private var cachedPdfRenderer: PdfRenderer? = null");
    expect(dev).toContain("private var cachedRecognizer: TextRecognizer? = null");
    expect(dev).toContain("OnDestroy {");
    expect(dev).toContain("closeCachedPdfLocked()");
    expect(dev).toContain("closeRecognizer()");
    expect(dev).toContain("OCR_MAX_SIDE = 1600");
    expect(dev).toContain("inJustDecodeBounds = true");
    expect(dev).toContain("inSampleSize = sampleSize");
    expect(dev).toContain("ExifInterface");
    expect(dev).toContain("ownedBitmap?.recycle()");
  });

  test("PrintReview blurs cropped ROI per mask and exchanges file:// URIs instead of base64 strings", () => {
    const pr = read("src/features/chat/PrintReview.tsx");
    expect(pr).toContain("const pad = Math.ceil(sigma * 3);");
    expect(pr).toContain("const srcRoi = Skia.XYWHRect(");
    expect(pr).toContain("const dstRoi = Skia.XYWHRect(");
    expect(pr).toContain("canvas.drawImageRect(image, srcRoi, dstRoi, paint);");
    expect(pr).toContain("output.encodeToBytes(ImageFormat.PNG, 100)");
    expect(pr).toContain("await fileOut.write(bytes);");
    expect(pr).toContain("return fileOut.uri;");
    expect(pr).not.toContain("encodeToBase64");
    expect(pr).not.toContain("data:image/png;base64,");
  });
});

describe("Build, icon generation, Gradle, EAS, and Xcode Cloud optimizations", () => {
  test("cached eyeless base + trimmed eye overlay matches full iconSvg pixel-for-pixel across layers", () => {
    const cases: Array<{ icon: Doug.DougIcon; layer: "whole" | "front" | "legacy"; width: number }> = [
      { icon: { ground: "day", color: "green", face: "normal", pose: "front" }, layer: "whole", width: 256 },
      { icon: { ground: "day", color: "pink", face: "wink", pose: "peek" }, layer: "whole", width: 256 },
      { icon: { ground: "night", color: "violet", face: "happy", pose: "front" }, layer: "whole", width: 256 },
      { icon: { ground: "night", color: "cyan", face: "surprised", pose: "peek" }, layer: "whole", width: 256 },
      { icon: { ground: "day", color: "yellow", face: "angry", pose: "front" }, layer: "front", width: 192 },
      { icon: { ground: "night", color: "blue", face: "laugh", pose: "peek" }, layer: "front", width: 192 },
      { icon: { ground: "day", color: "orange", face: "asleep", pose: "peek" }, layer: "legacy", width: 192 },
      { icon: { ground: "night", color: "white", face: "sad", pose: "front" }, layer: "legacy", width: 192 },
    ];

    for (const { icon, layer, width } of cases) {
      const fullSvg = layer === "legacy" ? rounded(Doug.iconSvg(icon)) : Doug.iconSvg(icon, layer);
      const expected = new Resvg(fullSvg, {
        fitTo: { mode: "width", value: width },
        font: { loadSystemFonts: false },
      }).render().pixels;

      const baseLayer = layer === "front" ? "front" : "whole";
      const baseSvg =
        layer === "legacy" ? rounded(dougExt.iconBaseSvg(icon, "whole")) : dougExt.iconBaseSvg(icon, baseLayer);
      const eyesRaw = dougExt.iconEyesSvg(icon, baseLayer);
      const eyesSvg = layer === "legacy" ? rounded(eyesRaw) : eyesRaw;

      const base = renderRgba(baseSvg, width);
      const overlay = trimOverlay(renderRgba(eyesSvg, width));
      // Trimmed eye bounding box covers a tiny fraction of the canvas.
      const eyeArea = Math.max(0, overlay.x1 - overlay.x0 + 1) * Math.max(0, overlay.y1 - overlay.y0 + 1);
      expect(eyeArea).toBeGreaterThan(0);
      expect(eyeArea).toBeLessThan(width * width * 0.25);

      const composited = compositeOver(base, overlay);
      let maxDiff = 0;
      for (let i = 0; i < expected.length; i++) {
        const diff = Math.abs((composited[i] ?? 0) - (expected[i] ?? 0));
        if (diff > maxDiff) maxDiff = diff;
      }
      expect({ icon, layer, maxDiff }).toEqual({ icon, layer, maxDiff: expect.any(Number) });
      // Allow <= 2 LSB for anti-aliased edge rounding between Skia internal premul and straight-alpha source-over.
      expect(maxDiff).toBeLessThanOrEqual(2);
    }
  }, 30_000);

  test("encodeRgbaPng with Sub filter produces bit-valid opaque RGB and RGBA PNGs smaller than filter-0", () => {
    const svg = Doug.iconSvg(Doug.SHIPPED_ICON, "whole");
    const rgba = renderRgba(svg, 256);

    const subOpaque = encodeRgbaPng(rgba.pixels, 256, 256, { opaque: true, filter: "sub", level: 6 });
    const legacyOpaque = opaquePng(svg, 256);
    const parsedSub = parseAndVerifyPng(subOpaque);
    const parsedLegacy = parseAndVerifyPng(legacyOpaque);

    expect(parsedSub.width).toBe(256);
    expect(parsedSub.height).toBe(256);
    expect(parsedSub.bitDepth).toBe(8);
    expect(parsedSub.colorType).toBe(2);
    expect(Buffer.from(parsedSub.pixels).equals(Buffer.from(parsedLegacy.pixels))).toBe(true);
    expect(subOpaque.length).toBeLessThan(legacyOpaque.length);

    const fgSvg = Doug.iconSvg(Doug.SHIPPED_ICON, "front");
    const fgRgba = renderRgba(fgSvg, 192);
    const subRgba = encodeRgbaPng(fgRgba.pixels, 192, 192, { opaque: false, filter: "sub", level: 6 });
    const parsedRgba = parseAndVerifyPng(subRgba);
    const refRgba = parseAndVerifyPng(png(fgSvg, 192));
    expect(parsedRgba.width).toBe(192);
    expect(parsedRgba.height).toBe(192);
    expect(parsedRgba.colorType).toBe(6);
    let maxRgbaDiff = 0;
    for (let i = 0; i < refRgba.pixels.length; i++) {
      const diff = Math.abs((parsedRgba.pixels[i] ?? 0) - (refRgba.pixels[i] ?? 0));
      if (diff > maxRgbaDiff) maxRgbaDiff = diff;
    }
    expect(maxRgbaDiff).toBeLessThanOrEqual(2);
  }, 30_000);

  test("made-icons platform counts and with-app-icons platform split are consistent", () => {
    expect(expectedFileCount("ios")).toBe(320);
    expect(expectedFileCount("android")).toBe(320 * 2 + 32 + 20);
    expect(expectedFileCount("all")).toBe(320 + 320 * 2 + 32 + 20);

    const pluginSrc = read("plugins/with-app-icons.js");
    expect(pluginSrc).toContain('madeFiles(projectRoot, "ios")');
    expect(pluginSrc).toContain('madeFiles(projectRoot, "android")');
    expect(pluginSrc).toContain('"--platform", platform');
  });

  test("with-android-performance configures PNG crunch skip, Gradle cache, and non-legacy .so packaging idempotently", () => {
    type Item = { type: "property"; key: string; value: string };
    type Manifest = { manifest: { application?: { $?: Record<string, string> }[] } };
    const perf = require("../plugins/with-android-performance") as {
      withPerfGradleProperties: (items: Item[]) => Item[];
      withBuildPerfGradleProperties: (items: Item[]) => Item[];
      withHardwareAcceleratedManifest: (m: Manifest) => Manifest;
      withNativePackagingManifest: (m: Manifest) => Manifest;
    };

    const props1 = perf.withBuildPerfGradleProperties([
      { type: "property", key: "android.enablePngCrunchInReleaseBuilds", value: "true" },
    ]);
    const props2 = perf.withBuildPerfGradleProperties(props1);
    expect(props2).toEqual(props1);
    expect(Object.fromEntries(props1.map((p) => [p.key, p.value]))).toEqual({
      "android.enablePngCrunchInReleaseBuilds": "false",
      "org.gradle.caching": "true",
      "expo.useLegacyPackaging": "false",
    });

    const manifest: Manifest = { manifest: { application: [{ $: { "android:name": ".MainApplication" } }] } };
    const m1 = perf.withNativePackagingManifest(perf.withHardwareAcceleratedManifest(manifest));
    const m2 = perf.withNativePackagingManifest(perf.withHardwareAcceleratedManifest(structuredClone(m1)));
    expect(m2).toEqual(m1);
    expect(m1.manifest.application?.[0]?.$).toEqual({
      "android:name": ".MainApplication",
      "android:hardwareAccelerated": "true",
      "android:extractNativeLibs": "false",
    });
  });

  test("eas.json enables Gradle parallel + cache on large Android production runner and cache on other profiles", () => {
    const eas = JSON.parse(read("eas.json")) as {
      build: {
        preview: { android: { env: { GRADLE_OPTS: string } } };
        apk: { env: { GRADLE_OPTS: string } };
        production: { android: { resourceClass: string; env: { GRADLE_OPTS: string } } };
      };
    };
    expect(eas.build.production.android.resourceClass).toBe("large");
    const prodOpts = eas.build.production.android.env.GRADLE_OPTS;
    expect(prodOpts).toContain("-Dorg.gradle.parallel=true");
    expect(prodOpts).toContain("-Dorg.gradle.workers.max=4");
    expect(prodOpts).toContain("-Dorg.gradle.caching=true");
    expect(eas.build.preview.android.env.GRADLE_OPTS).toContain("-Dorg.gradle.caching=true");
    expect(eas.build.apk.env.GRADLE_OPTS).toContain("-Dorg.gradle.caching=true");
  });

  test("Xcode Cloud ci_post_clone.sh guards brew/bun installs and passes POSIX sh + bash syntax checks", () => {
    const script = read("ios/ci_scripts/ci_post_clone.sh");
    expect(script).toContain("HOMEBREW_NO_AUTO_UPDATE=1");
    expect(script).toContain("HOMEBREW_NO_INSTALL_CLEANUP=1");
    expect(script).toContain("command -v node");
    expect(script).toContain("command -v pod");
    expect(script).toContain("command -v bun");
    expect(script).toContain("pod install --deployment");

    const scriptPath = join(MOBILE, "ios/ci_scripts/ci_post_clone.sh");
    expect(Bun.spawnSync(["sh", "-n", scriptPath]).exitCode).toBe(0);
    expect(Bun.spawnSync(["bash", "-n", scriptPath]).exitCode).toBe(0);
  });
});
