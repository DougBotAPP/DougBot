import { afterEach, describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import * as videoSpeed from "@dougbot/ui/video-speed";
import * as React from "react";
import { act, createElement, type ReactNode } from "react";
import * as jsxDevRuntime from "react/jsx-dev-runtime";
import * as jsxRuntime from "react/jsx-runtime";
import { createRoot, type Root } from "react-dom/client";
import * as audioPlaceMod from "../src/features/files/audio-place";
import * as filesLogicMod from "../src/features/files/logic";
import * as androidUpdateLogicMod from "../src/features/updates/android-update-logic";
import * as uploadsMod from "../src/features/whatsapp/uploads";

const MOBILE_ROOT = resolve(import.meta.dir, "..");
const nodeRequire = createRequire(import.meta.url);

/**
 * Compiles one TypeScript/TSX source file to CommonJS in memory with all imports externalized so tests can inject
 * isolated native/Expo stubs without calling global `mock.module` (which would collide with sibling mobile tests
 * running in the same `bun test` process).
 */
async function loadModule<T>(relPath: string, overrides: Record<string, unknown>): Promise<T> {
  const entry = resolve(MOBILE_ROOT, relPath);
  const built = await Bun.build({
    entrypoints: [entry],
    format: "cjs",
    target: "node",
    external: ["*"],
  });
  if (!built.success || !built.outputs[0]) {
    throw new Error(`Failed to build ${relPath}: ${built.logs.map(String).join("\n")}`);
  }
  const code = await built.outputs[0].text();
  const mod = { exports: {} as T };
  const localRequire = (specifier: string): unknown => {
    if (specifier in overrides) return overrides[specifier];
    if (specifier === "react") return React;
    if (specifier === "react/jsx-runtime") return jsxRuntime;
    if (specifier === "react/jsx-dev-runtime") return jsxDevRuntime;
    if (specifier === "@dougbot/ui/video-speed") return videoSpeed;
    return nodeRequire(specifier);
  };
  new Function("module", "exports", "require", code)(mod, mod.exports, localRequire);
  return mod.exports;
}

const reactNativeStub = {
  Platform: { OS: "android" as const },
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => undefined }) },
  StyleSheet: { create: <T>(s: T) => s, hairlineWidth: 1, absoluteFill: {} },
  View: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  Pressable: ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
  }) =>
    createElement(
      "button",
      { type: "button", onClick: onPress, disabled, "aria-label": accessibilityLabel },
      typeof children === "function"
        ? (children as (s: { pressed: boolean }) => ReactNode)({ pressed: false })
        : children,
    ),
  ActivityIndicator: () => createElement("span", { "data-loading": "true" }, "loading"),
};

const uiStub = {
  Icon: ({ name }: { name: string }) => createElement("span", { "data-icon": name }, name),
  LineIcon: ({ name }: { name: string }) => createElement("span", { "data-line-icon": name }, name),
  Text: ({ children }: { children?: ReactNode }) => createElement("span", null, children),
  Button: ({ label, onPress }: { label: string; onPress?: () => void }) =>
    createElement("button", { type: "button", onClick: onPress }, label),
};

const sharedHooksStub = {
  useColors: () => ({
    ink: "#111",
    plate: "#eee",
    badge: "#e11",
    amber: "#d97706",
    greenText: "#15803d",
    chip: "#ddd",
  }),
  useOrgId: () => "org-test",
};

const i18nStub = {
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "pt-BR" },
  }),
};

let root: Root | undefined;

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = undefined;
  audioPlaceMod.resetAudioPlaceForTest();
  audioPlaceMod.setAudioPlayingReader(() => null);
});

describe("audio-place isolation, LRU bounds, zero-probe memory, and signed-source cache", () => {
  test("subscribeAudioId notifies only the matching id (1 instead of 20) while global subscribeAudio stays backwards-compatible", () => {
    const perIdCalls = new Array<number>(20).fill(0);
    let globalCalls = 0;
    const unsubs: (() => void)[] = [];
    for (let i = 0; i < 20; i++) {
      unsubs.push(
        audioPlaceMod.subscribeAudioId(`file:row-${i}@1`, () => {
          perIdCalls[i] = (perIdCalls[i] ?? 0) + 1;
        }),
      );
    }
    unsubs.push(
      audioPlaceMod.subscribeAudio(() => {
        globalCalls++;
      }),
    );

    audioPlaceMod.moveAudio("file:row-0@1", { total: 100, at: 0.25 });

    expect(perIdCalls[0]).toBe(1);
    expect(perIdCalls.slice(1).every((n) => n === 0)).toBe(true);
    expect(globalCalls).toBe(1);

    for (const off of unsubs) off();
  });

  test("places and drawn enforce MAX_PLACES LRU cap while never evicting subscribed or playing entries", () => {
    const subscribedId = "file:pinned-sub@1";
    const playingProtectedId = "file:pinned-play@1";
    const offSub = audioPlaceMod.subscribeAudioId(subscribedId, () => undefined);
    audioPlaceMod.setAudioPlayingReader(() => playingProtectedId);

    audioPlaceMod.moveAudio(subscribedId, { total: 90, at: 0.4 });
    audioPlaceMod.moveAudio(playingProtectedId, { total: 80, at: 0.5 });

    const overflow = 40;
    for (let i = 0; i < audioPlaceMod.MAX_PLACES + overflow; i++) {
      audioPlaceMod.moveAudio(`file:transient-${i}@1`, { total: 30, at: 0.1 });
    }

    // Subscribed and currently playing entries survive overflow intact.
    expect(audioPlaceMod.audioPlace(subscribedId)).toMatchObject({ total: 90, at: 0.4 });
    expect(audioPlaceMod.drawnAudio(subscribedId)).toMatchObject({ total: 90, at: 0.4 });
    expect(audioPlaceMod.audioPlace(playingProtectedId)).toMatchObject({ total: 80, at: 0.5 });
    expect(audioPlaceMod.drawnAudio(playingProtectedId)).toMatchObject({ total: 80, at: 0.5 });

    // Oldest transient entries were evicted back to START; newest survived.
    expect(audioPlaceMod.audioPlace("file:transient-0@1").total).toBe(0);
    expect(audioPlaceMod.drawnAudio("file:transient-0@1").total).toBe(0);
    expect(audioPlaceMod.audioPlace(`file:transient-${audioPlaceMod.MAX_PLACES + overflow - 1}@1`).total).toBe(30);

    offSub();
  });

  test("probedZero is bounded at MAX_PLACES and clears when positive duration is reported or cleared", () => {
    for (let i = 0; i < audioPlaceMod.MAX_PLACES + 15; i++) {
      audioPlaceMod.markAudioProbedZero(`file:zero-${i}@1`);
    }
    expect(audioPlaceMod.isAudioProbedZero("file:zero-0@1")).toBe(false);
    const latest = `file:zero-${audioPlaceMod.MAX_PLACES + 14}@1`;
    expect(audioPlaceMod.isAudioProbedZero(latest)).toBe(true);

    // Positive duration clears the zero-probe mark.
    audioPlaceMod.moveAudio(latest, { total: 42 });
    expect(audioPlaceMod.isAudioProbedZero(latest)).toBe(false);

    audioPlaceMod.markAudioProbedZero("file:manual-clear@1");
    expect(audioPlaceMod.isAudioProbedZero("file:manual-clear@1")).toBe(true);
    audioPlaceMod.clearAudioProbedZero("file:manual-clear@1");
    expect(audioPlaceMod.isAudioProbedZero("file:manual-clear@1")).toBe(false);
  });

  test("signed-source cache respects TTL, MAX_AUDIO_SOURCES bound, coalesces in-flight calls, and drops errors", async () => {
    const key = audioPlaceMod.audioSourceKey("org-1", "art-1", 2);
    expect(key).toBe("org-1/art-1/2");
    expect(audioPlaceMod.audioSourceKey("org-1", "art-1")).toBe("org-1/art-1/latest");

    const t0 = 1_000_000;
    const src = { uri: "https://cdn.example.com/signed.mp3", headers: { cookie: "a=1" } };
    audioPlaceMod.cacheAudioSource(key, src, t0);
    expect(audioPlaceMod.cachedAudioSource(key, t0 + audioPlaceMod.AUDIO_SOURCE_TTL_MS - 1)).toBe(src);
    expect(audioPlaceMod.cachedAudioSource(key, t0 + audioPlaceMod.AUDIO_SOURCE_TTL_MS)).toBeNull();

    // LRU cap at MAX_AUDIO_SOURCES.
    for (let i = 0; i < audioPlaceMod.MAX_AUDIO_SOURCES + 10; i++) {
      audioPlaceMod.cacheAudioSource(
        audioPlaceMod.audioSourceKey("org-1", `art-cap-${i}`, 1),
        { uri: `https://cdn.example.com/${i}`, headers: {} },
        t0,
      );
    }
    expect(audioPlaceMod.cachedAudioSource(audioPlaceMod.audioSourceKey("org-1", "art-cap-0", 1), t0)).toBeNull();
    expect(
      audioPlaceMod.cachedAudioSource(
        audioPlaceMod.audioSourceKey("org-1", `art-cap-${audioPlaceMod.MAX_AUDIO_SOURCES + 9}`, 1),
        t0,
      ),
    ).not.toBeNull();

    // Concurrent resolveAudioSource coalesces into 1 fetch and caches result.
    let fetches = 0;
    const coalesceKey = audioPlaceMod.audioSourceKey("org-1", "coalesce", 1);
    const fetcher = async () => {
      fetches++;
      await Bun.sleep(5);
      return { uri: "https://cdn.example.com/coalesced.mp3", headers: {} };
    };
    const [a, b] = await Promise.all([
      audioPlaceMod.resolveAudioSource(coalesceKey, fetcher),
      audioPlaceMod.resolveAudioSource(coalesceKey, fetcher),
    ]);
    expect(fetches).toBe(1);
    expect(a).toBe(b);
    expect(await audioPlaceMod.resolveAudioSource(coalesceKey, fetcher)).toBe(a);
    expect(fetches).toBe(1);

    audioPlaceMod.dropAudioSource(coalesceKey);
    expect(audioPlaceMod.cachedAudioSource(coalesceKey)).toBeNull();

    // Failed fetch is never cached.
    let failCount = 0;
    const failKey = audioPlaceMod.audioSourceKey("org-1", "fail", 1);
    await expect(
      audioPlaceMod.resolveAudioSource(failKey, async () => {
        failCount++;
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(failCount).toBe(1);
    expect(audioPlaceMod.cachedAudioSource(failKey)).toBeNull();
  });
});

describe("AudioPlayer render isolation, cached signed-link reuse, zero-probe guard, and Intl cache", () => {
  async function loadAudioPlayerHarness() {
    let remoteCalls = 0;
    let remoteSeq = 0;
    let probeDurationSec = 120;
    let soundLengthCalls = 0;
    let trackRenders = 0;
    let currentPlayingId: string | null = null;
    const playbackListeners = new Set<() => void>();
    const failSourceUris = new Set<string>();

    const emitPlayback = () => {
      for (const fn of playbackListeners) fn();
    };
    const playbackStub = {
      playingId: () => currentPlayingId,
      subscribePlayback: (fn: () => void) => {
        playbackListeners.add(fn);
        return () => void playbackListeners.delete(fn);
      },
      startPlayback: async (req: { id: string; source: { uri?: string }; onError: () => void }) => {
        if (req.source?.uri && failSourceUris.has(req.source.uri)) {
          currentPlayingId = null;
          emitPlayback();
          req.onError();
          return;
        }
        currentPlayingId = req.id;
        emitPlayback();
      },
      stopPlayback: () => {
        if (currentPlayingId === null) return;
        currentPlayingId = null;
        emitPlayback();
      },
      seekPlayback: () => undefined,
      setPlaybackSpeed: () => undefined,
      soundLength: async () => {
        soundLengthCalls++;
        return probeDurationSec;
      },
    };

    const mod = await loadModule<{
      AudioPlayer: React.ComponentType<{
        fileId: string;
        version: number | undefined;
        name: string;
        ready?: boolean;
        onFailed: () => void;
      }>;
      speedFormatter: (locale: string) => Intl.NumberFormat;
      formatAudioSpeed: (locale: string, speed: number) => string;
    }>("src/features/files/AudioPlayer.tsx", {
      "@dougbot/client": { useApi: () => ({}) },
      "react-i18next": i18nStub,
      "react-native": reactNativeStub,
      "@/ui": uiStub,
      "../shared/hooks": sharedHooksStub,
      "../shared/parts": { tapHaptic: () => undefined },
      "../voice/playback": playbackStub,
      "./audio-place": audioPlaceMod,
      "./logic": filesLogicMod,
      "./source": {
        remote: async (_api: unknown, orgId: string, id: string, version?: number) => {
          remoteCalls++;
          remoteSeq++;
          return {
            uri: `https://cdn.example.com/${orgId}/${id}/${version ?? "latest"}?n=${remoteSeq}`,
            headers: { cookie: "sid=1" },
          };
        },
      },
      "./VideoPlayer": {
        Track: ({ value }: { value: number }) => {
          trackRenders++;
          return createElement("span", { "data-track": value });
        },
      },
    });

    return {
      ...mod,
      playback: playbackStub,
      failSourceUris,
      get remoteCalls() {
        return remoteCalls;
      },
      set probeDurationSec(v: number) {
        probeDurationSec = v;
      },
      get soundLengthCalls() {
        return soundLengthCalls;
      },
      get trackRenders() {
        return trackRenders;
      },
      resetCounters() {
        remoteCalls = 0;
        soundLengthCalls = 0;
        trackRenders = 0;
      },
    };
  }

  test("mount + play calls remote() once instead of twice, and falls back to fresh remote() if cached playback errors", async () => {
    const h = await loadAudioPlayerHarness();
    const container = document.createElement("div");
    root = createRoot(container);
    let failedCalls = 0;

    await act(async () => {
      root?.render(
        createElement(h.AudioPlayer, {
          fileId: "audio-cache-1",
          version: 1,
          name: "nota.mp3",
          onFailed: () => {
            failedCalls++;
          },
        }),
      );
    });
    await act(async () => {
      await Bun.sleep(5);
    });
    expect(h.remoteCalls).toBe(1);

    // Tapping play reuses the fresh signed link fetched on mount (remoteCalls stays 1).
    const playBtn = container.querySelector("button") as HTMLButtonElement;
    await act(async () => {
      playBtn.click();
      await Bun.sleep(5);
    });
    expect(h.remoteCalls).toBe(1);
    expect(h.playback.playingId()).toBe("file:audio-cache-1@1");
    expect(failedCalls).toBe(0);

    // Stop playback, mark cached URI as stale/failing, and tap play again -> falls back to fresh remote().
    await act(async () => {
      h.playback.stopPlayback();
    });
    const staleKey = audioPlaceMod.audioSourceKey("org-test", "audio-cache-1", 1);
    const staleSrc = audioPlaceMod.cachedAudioSource(staleKey);
    expect(staleSrc).not.toBeNull();
    h.failSourceUris.add(staleSrc?.uri ?? "");

    await act(async () => {
      playBtn.click();
      await Bun.sleep(5);
    });
    expect(h.remoteCalls).toBe(2);
    expect(h.playback.playingId()).toBe("file:audio-cache-1@1");
    expect(failedCalls).toBe(0);
  });

  test("file whose duration probe returns 0 is marked probedZero and not re-probed on list recycle", async () => {
    const h = await loadAudioPlayerHarness();
    h.probeDurationSec = 0;
    const container = document.createElement("div");
    root = createRoot(container);

    for (let cycle = 0; cycle < 4; cycle++) {
      await act(async () => {
        root?.render(
          createElement(h.AudioPlayer, {
            fileId: "zero-probe-clip",
            version: 1,
            name: "stream.ogg",
            onFailed: () => undefined,
          }),
        );
      });
      await act(async () => {
        await Bun.sleep(5);
      });
      await act(async () => {
        root?.render(null);
      });
    }

    expect(audioPlaceMod.isAudioProbedZero("file:zero-probe-clip@1")).toBe(true);
    expect(h.soundLengthCalls).toBe(1);
    expect(h.remoteCalls).toBe(1);
  });

  test("20 mounted AudioPlayer rows: boolean playing selector, React.memo w/ inline onFailed, and Intl.NumberFormat reuse", async () => {
    const h = await loadAudioPlayerHarness();
    const container = document.createElement("div");
    root = createRoot(container);

    for (let i = 0; i < 20; i++) {
      audioPlaceMod.moveAudio(`file:list-${i}@1`, { total: 100, at: 0 });
    }

    function RowList({ seq }: { seq: number }) {
      void seq;
      return createElement(
        "div",
        null,
        ...Array.from({ length: 20 }, (_, i) =>
          createElement(h.AudioPlayer, {
            key: `list-${i}`,
            fileId: `list-${i}`,
            version: 1,
            name: `clip-${i}.mp3`,
            // Fresh inline arrow on every parent render (same as MessageFiles / DocumentViewer).
            onFailed: () => undefined,
          }),
        ),
      );
    }

    await act(async () => {
      root?.render(createElement(RowList, { seq: 0 }));
    });
    expect(h.trackRenders).toBe(20);

    // Parent re-renders 10 times with inline onFailed -> 0 AudioPlayer re-renders thanks to memo.
    h.resetCounters();
    for (let s = 1; s <= 10; s++) {
      await act(async () => {
        root?.render(createElement(RowList, { seq: s }));
      });
    }
    expect(h.trackRenders).toBe(0);

    // Starting and stopping row 0 only re-renders row 0 (1 on start + 1 on stop = 2, not 40).
    h.resetCounters();
    await act(async () => {
      await h.playback.startPlayback({
        id: "file:list-0@1",
        source: { uri: "https://cdn.example.com/ok.mp3" },
        onError: () => undefined,
      });
    });
    expect(h.trackRenders).toBe(1);
    await act(async () => {
      h.playback.stopPlayback();
    });
    expect(h.trackRenders).toBe(2);

    // Intl.NumberFormat is cached per locale and not re-instantiated across 100 playback ticks.
    expect(h.speedFormatter("pt-BR")).toBe(h.speedFormatter("pt-BR"));
    expect(h.formatAudioSpeed("pt-BR", 1.5)).toBe("1,5");
    expect(h.formatAudioSpeed("en-US", 1.5)).toBe("1.5");

    let nfConstructions = 0;
    const RealNF = Intl.NumberFormat;
    (Intl as unknown as { NumberFormat: typeof Intl.NumberFormat }).NumberFormat = new Proxy(RealNF, {
      construct(target, args, newTarget) {
        nfConstructions++;
        return Reflect.construct(target, args, newTarget);
      },
    });
    try {
      h.resetCounters();
      for (let tick = 1; tick <= 100; tick++) {
        await act(async () => {
          audioPlaceMod.moveAudio("file:list-0@1", { at: tick * 0.005 });
        });
      }
      // Only row 0 re-rendered once per tick (100 total across 20 rows), with 0 new Intl.NumberFormat instances.
      expect(h.trackRenders).toBe(100);
      expect(nfConstructions).toBe(0);
    } finally {
      (Intl as unknown as { NumberFormat: typeof Intl.NumberFormat }).NumberFormat = RealNF;
    }
  });
});

describe("useAndroidAppUpdate IPC caching and AndroidAppUpdateNotice memoization", () => {
  test("getInstalledVersion Binder IPC runs once across 100 download progress ticks and idle parent renders", async () => {
    let installedVersionCalls = 0;
    let surfaceRenders = 0;
    let progressListener: ((ev: { bytesWritten: number; totalBytes: number; percent: number }) => void) | null = null;
    let resolveDownload: ((v: { path: string; versionCode: number; versionName: string }) => void) | null = null;
    const kv = new Map<string, string>();

    const apkUpdaterNative = {
      getInstalledVersion: () => {
        installedVersionCalls++;
        return { packageName: "app.dougbot", versionCode: 40, versionName: "1.0.2" };
      },
      canInstall: () => true,
      openInstallPermissionSettings: () => true,
      cancelDownload: () => true,
      clearDownloaded: () => true,
      probeRemoteApk: async () => null,
      downloadAndVerify: () =>
        new Promise((resolve) => {
          resolveDownload = resolve;
        }),
      installDownloaded: () => "launched" as const,
      addListener: (_ev: string, cb: (ev: { bytesWritten: number; totalBytes: number; percent: number }) => void) => {
        progressListener = cb;
        return {
          remove: () => {
            progressListener = null;
          },
        };
      },
    };

    const updaterMod = await loadModule<{
      getInstalledAndroidApp: () => androidUpdateLogicMod.InstalledAndroidApp;
      resetInstalledAndroidAppCacheForTest: () => void;
      checkForAndroidUpdate: (force?: boolean) => Promise<"available" | "up_to_date" | "error">;
      startAndroidAppUpdate: () => Promise<void>;
      useAndroidAppUpdate: () => {
        enabled: boolean;
        snapshot: androidUpdateLogicMod.AndroidUpdateState;
        installed: androidUpdateLogicMod.InstalledAndroidApp | null;
        visibleInChats: boolean;
      };
    }>("src/features/updates/useAndroidAppUpdate.ts", {
      "expo-constants": {
        __esModule: true,
        default: {
          expoConfig: {
            version: "1.0.2",
            android: { package: "app.dougbot", versionCode: 40 },
            extra: { apkUpdater: true },
          },
        },
      },
      "react-native": reactNativeStub,
      "@/lib/error-reports": { buildNumber: () => "40" },
      "@/lib/open-link": { openLink: () => undefined },
      "@/lib/server": { serverUrl: () => "https://api.example.com" },
      "@/lib/storage": {
        readValueSync: (k: string) => kv.get(k) ?? null,
        writeValueSync: (k: string, v: string) => void kv.set(k, v),
      },
      "@/lib/store": { canSelfUpdateApkHere: () => true },
      "@/lib/useAppActive": { useAppActive: () => true },
      "./android-update-logic": androidUpdateLogicMod,
      "./apk-updater-native": { apkUpdaterNative },
    });

    const noticeMod = await loadModule<{ AndroidAppUpdateNotice: React.ComponentType }>(
      "src/features/updates/AndroidAppUpdateNotice.tsx",
      {
        "react-i18next": i18nStub,
        "react-native": reactNativeStub,
        "@/ui": uiStub,
        "../shared/hooks": sharedHooksStub,
        "../shared/parts": {
          useSurface: () => {
            surfaceRenders++;
            return { backgroundColor: "#fff" };
          },
        },
        "./android-update-logic": androidUpdateLogicMod,
        "./useAndroidAppUpdate": updaterMod,
      },
    );

    // Direct cache & identity check + reset helper.
    const first = updaterMod.getInstalledAndroidApp();
    const second = updaterMod.getInstalledAndroidApp();
    expect(first).toBe(second);
    expect(installedVersionCalls).toBe(1);

    updaterMod.resetInstalledAndroidAppCacheForTest();
    installedVersionCalls = 0;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          url: "https://cdn.example.com/doug-45.apk",
          packageName: "app.dougbot",
          versionCode: 45,
          versionName: "1.0.5",
          sizeBytes: 42 * 1024 * 1024,
          updatedAt: "2026-12-28T00:00:00Z",
        }),
      }) as unknown as Response) as unknown as typeof fetch;

    try {
      const hookResults: ReturnType<typeof updaterMod.useAndroidAppUpdate>[] = [];
      function HookSpy({ tick }: { tick: number }) {
        void tick;
        hookResults.push(updaterMod.useAndroidAppUpdate());
        return null;
      }
      function ChatsHost({ seq }: { seq: number }) {
        return createElement(
          "div",
          { "data-seq": seq },
          createElement(noticeMod.AndroidAppUpdateNotice),
          createElement(HookSpy, { tick: seq }),
        );
      }

      const container = document.createElement("div");
      root = createRoot(container);

      // 25 parent renders while idle: AndroidAppUpdateNotice memo skips re-renders, hook return stays memoized, IPC = 1.
      surfaceRenders = 0;
      for (let i = 0; i < 25; i++) {
        await act(async () => {
          root?.render(createElement(ChatsHost, { seq: i }));
        });
      }
      expect(surfaceRenders).toBe(1);
      expect(installedVersionCalls).toBe(1);
      expect(hookResults[0]?.enabled).toBe(true);
      expect(hookResults[0]?.installed).toEqual({
        packageName: "app.dougbot",
        versionCode: 40,
        versionName: "1.0.2",
      });
      expect(hookResults[0]).toBe(hookResults[24]);

      // Update check + 100 APK download progress ticks: native IPC stays 1 total across the entire flow.
      await act(async () => {
        expect(await updaterMod.checkForAndroidUpdate(true)).toBe("available");
      });
      let dlPromise!: Promise<void>;
      await act(async () => {
        dlPromise = updaterMod.startAndroidAppUpdate();
      });
      for (let pct = 1; pct <= 100; pct++) {
        await act(async () => {
          progressListener?.({ bytesWritten: pct * 420_000, totalBytes: 42_000_000, percent: pct });
        });
      }
      expect(installedVersionCalls).toBe(1);

      await act(async () => {
        resolveDownload?.({ path: "/cache/doug-45.apk", versionCode: 45, versionName: "1.0.5" });
        await dlPromise;
      });
      expect(installedVersionCalls).toBe(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("whatsapp/uploads per-chat snapshot isolation and frozen EMPTY identity", () => {
  const sampleFile = {
    uri: "file:///tmp/clip.mp4",
    name: "clip.mp4",
    mimeType: "video/mp4",
    size: 8_000_000,
    kind: "video" as const,
  };

  test("unrelated chats keep exact EMPTY and cached array identities and receive 0 notifications across 100 progress ticks", async () => {
    const emptyA = uploadsMod.uploadsIn("acc-w28", "idle-1");
    const emptyB = uploadsMod.uploadsIn("acc-w28", "idle-2");
    expect(Object.is(emptyA, emptyB)).toBe(true);
    expect(Object.isFrozen(emptyA)).toBe(true);
    expect(emptyA).toHaveLength(0);

    // 4 other chats with active uploads that must stay untouched while chat-0 ticks 100 times.
    const otherIds: string[] = [];
    for (let c = 1; c <= 4; c++) {
      otherIds.push(
        uploadsMod.startUpload(
          {
            accountId: "acc-w28",
            chatId: `chat-${c}`,
            file: { ...sampleFile, name: `other-${c}.mp4` },
            caption: "",
            replyToId: null,
            asDocument: false,
            voice: false,
          },
          () => new Promise(() => {}),
        ),
      );
    }

    let onProgress!: (share: number) => void;
    let finish!: () => void;
    uploadsMod.startUpload(
      {
        accountId: "acc-w28",
        chatId: "chat-0",
        file: sampleFile,
        caption: "",
        replyToId: null,
        asDocument: false,
        voice: false,
      },
      (_input, upload) => {
        onProgress = upload.onProgress;
        return new Promise((resolve) => {
          finish = () => resolve({ chatId: "chat-0", kind: "video" });
        });
      },
    );

    let activeChatNotifs = 0;
    let unrelatedChatNotifs = 0;
    let globalNotifs = 0;
    const unsubs: (() => void)[] = [];
    unsubs.push(
      uploadsMod.subscribeUploadsIn("acc-w28", "chat-0", () => {
        activeChatNotifs++;
      }),
    );
    for (let c = 1; c <= 9; c++) {
      unsubs.push(
        uploadsMod.subscribeUploadsIn("acc-w28", `chat-${c}`, () => {
          unrelatedChatNotifs++;
        }),
      );
    }
    unsubs.push(
      uploadsMod.subscribeUploads(() => {
        globalNotifs++;
      }),
    );

    const beforeUnrelated = Array.from({ length: 9 }, (_, i) => uploadsMod.uploadsIn("acc-w28", `chat-${i + 1}`));
    for (let i = 4; i < 9; i++) {
      expect(Object.is(beforeUnrelated[i], emptyA)).toBe(true);
    }

    for (let tick = 1; tick <= 100; tick++) {
      onProgress((tick + 0.001) / 100);
      for (let i = 0; i < 9; i++) {
        expect(Object.is(uploadsMod.uploadsIn("acc-w28", `chat-${i + 1}`), beforeUnrelated[i])).toBe(true);
      }
    }

    expect(activeChatNotifs).toBe(100);
    expect(unrelatedChatNotifs).toBe(0);
    expect(globalNotifs).toBe(100);

    // Completing chat-0 returns it to shared frozen EMPTY and cleans up without disturbing others.
    finish();
    await Bun.sleep(0);
    expect(Object.is(uploadsMod.uploadsIn("acc-w28", "chat-0"), emptyA)).toBe(true);
    expect(unrelatedChatNotifs).toBe(0);

    for (const off of unsubs) off();
    for (const id of otherIds) uploadsMod.cancelUpload(id);
    expect(Object.is(uploadsMod.uploadsIn("acc-w28", "chat-1"), emptyA)).toBe(true);
  });
});
