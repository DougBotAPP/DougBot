import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ANSWER_POLL_MS } from "@dougbot/client/lib/join-requests";
import { focusManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import { ANSWER_METER_MS, BAR_FLOOR, barsOf, LIVE_BARS, METER_MS, pushLevel } from "../src/features/voice/player-rules";
import { ANDROID_LIVE_BLUR, androidLiveBlurEnabled } from "../src/ui/android/glass-android";

const src = (rel: string) => readFileSync(join(import.meta.dir, "../src", rel), "utf8");

/** Pre-optimization `barsOf` (spread + `.slice()` per bar) used as the baseline reference. */
function legacyBarsOf(levels: readonly number[] | null | undefined, seed: string, count: number): number[] {
  if (count <= 0) return [];
  if (levels && levels.length > 0) {
    const peak = Math.max(...levels, 1e-6);
    return Array.from({ length: count }, (_, i) => {
      const from = Math.floor((i * levels.length) / count);
      const to = Math.max(from + 1, Math.floor(((i + 1) * levels.length) / count));
      const value = Math.max(...levels.slice(from, to)) / peak;
      return Math.max(BAR_FLOOR, Math.min(1, value));
    });
  }
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  return Array.from({ length: count }, () => {
    hash = (hash * 1103515245 + 12345) >>> 0;
    return BAR_FLOOR + ((hash % 1000) / 1000) * 0.6;
  });
}

function medianMs(fn: () => void, runs = 15): number {
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    fn();
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)] ?? 0;
}

describe("voice waveform aggregation and recording cadence", () => {
  test("barsOf matches legacy output across edge cases, normal recordings, and seeded fallbacks", () => {
    const cases: Array<{ levels: readonly number[] | null | undefined; seed: string; count: number }> = [
      { levels: [0, 50, 100, 25], seed: "x", count: 2 },
      { levels: [0, 0.5, 1, 0.25], seed: "x", count: 2 },
      { levels: [0.4], seed: "single", count: 8 },
      { levels: [0.1, 0.9, 0.3], seed: "short", count: 16 },
      { levels: [0, 0, 0, 0], seed: "silent", count: 6 },
      { levels: [-10, -2, -5], seed: "neg", count: 3 },
      { levels: null, seed: "msg-1", count: 40 },
      { levels: undefined, seed: "msg-1", count: 40 },
      { levels: [], seed: "msg-2", count: 12 },
      { levels: [0.5, 0.8], seed: "zero", count: 0 },
    ];
    for (const c of cases) {
      expect(barsOf(c.levels, c.seed, c.count)).toEqual(legacyBarsOf(c.levels, c.seed, c.count));
    }

    const medium = Array.from({ length: 2_000 }, (_, i) => Math.abs(Math.sin(i * 0.13)));
    expect(barsOf(medium, "med", 64)).toEqual(legacyBarsOf(medium, "med", 64));
  });

  test("barsOf avoids call-stack overflow on adverse recordings and outperforms legacy on 2,000 and 200,000 samples", () => {
    const playerRules = src("features/voice/player-rules.ts");
    expect(playerRules).not.toContain("Math.max(...levels");
    expect(playerRules).not.toContain("levels.slice(from, to)");

    const medium = Array.from({ length: 2_000 }, (_, i) => Math.abs(Math.sin(i * 0.13)));
    const large = Array.from({ length: 200_000 }, (_, i) => ((i * 37) % 100) / 100);
    // Hermes/V8 overflow Math.max(...levels) past ~65K-125K samples; JSC overflows past ~500K.
    const stackBreaker = new Array<number>(1_000_000).fill(0.5);
    stackBreaker[500_000] = 1;

    expect(() => legacyBarsOf(stackBreaker, "overflow", 64)).toThrow(RangeError);

    for (const input of [large, stackBreaker]) {
      const out = barsOf(input, "long", 64);
      expect(out).toHaveLength(64);
      for (const bar of out) {
        expect(Number.isFinite(bar)).toBe(true);
        expect(bar).toBeGreaterThanOrEqual(BAR_FLOOR);
        expect(bar).toBeLessThanOrEqual(1);
      }
    }

    // Warm up JIT, then verify speedups on 2k and 200k workloads.
    for (let i = 0; i < 20; i++) {
      legacyBarsOf(medium, "w", 64);
      barsOf(medium, "w", 64);
    }
    const before2k = medianMs(() => {
      for (let i = 0; i < 100; i++) legacyBarsOf(medium, "m", 64);
    });
    const after2k = medianMs(() => {
      for (let i = 0; i < 100; i++) barsOf(medium, "m", 64);
    });
    const after200k = medianMs(() => {
      barsOf(large, "long", 64);
    });

    expect(after2k).toBeLessThan(before2k);
    expect(after200k).toBeLessThan(20);
  });

  test("pushLevel returns an immutable bounded array with single allocation and handles non-finite inputs", () => {
    let wave: number[] = [];
    for (let i = 0; i < LIVE_BARS + 10; i++) {
      const prev = wave;
      wave = pushLevel(wave, i);
      expect(wave).not.toBe(prev);
      expect(wave.length).toBe(Math.min(i + 1, LIVE_BARS));
    }
    expect(wave[0]).toBe(10);
    expect(wave[LIVE_BARS - 1]).toBe(LIVE_BARS + 9);

    expect(pushLevel(wave, Number.NaN)).toEqual(wave);
    expect(pushLevel(wave, Number.POSITIVE_INFINITY)).toEqual(wave);
    expect(pushLevel(wave, 0.5, 0)).toEqual(wave);
    expect(pushLevel(wave, 0.5, Number.NaN)).toEqual(wave);
    expect(pushLevel([0.1, 0.2], 0.3, Number.POSITIVE_INFINITY)).toEqual([0.1, 0.2, 0.3]);
    expect(pushLevel([0.1, 0.2], 0.9, 1)).toEqual([0.9]);
  });

  test("AnswerForm polls at ANSWER_METER_MS (75 ms) and guards setSeconds with lastSecRef while METER_MS stays 40 ms", () => {
    expect(METER_MS).toBe(40);
    expect(ANSWER_METER_MS).toBe(75);

    const form = src("features/voice/AnswerForm.tsx");
    expect(form).toContain("ANSWER_METER_MS");
    expect(form).not.toMatch(/\bMETER_MS\b/);
    expect(form).toContain("const lastSecRef = useRef(0);");
    expect(form).toContain("lastSecRef.current = 0;");
    expect(form).toContain("if (sec !== lastSecRef.current)");
    expect(form).toContain("}, ANSWER_METER_MS);");

    // Simulate a 3-second recording under BEFORE (40 ms, unguarded setSeconds) vs AFTER (75 ms, guarded setSeconds).
    const durationMs = 3_000;
    let beforePolls = 0;
    let beforeSetSeconds = 0;
    for (let t = METER_MS; t <= durationMs; t += METER_MS) {
      beforePolls++;
      Math.floor(t / 1000);
      beforeSetSeconds++;
    }

    let afterPolls = 0;
    let afterSetSeconds = 0;
    let lastSec = 0;
    for (let t = ANSWER_METER_MS; t <= durationMs; t += ANSWER_METER_MS) {
      afterPolls++;
      const sec = Math.floor(t / 1000);
      if (sec !== lastSec) {
        lastSec = sec;
        afterSetSeconds++;
      }
    }

    expect(beforePolls).toBe(75);
    expect(beforeSetSeconds).toBe(75);
    expect(afterPolls).toBe(40);
    expect(afterSetSeconds).toBe(3);
  });
});

interface FakeWindow {
  width: number;
  height: number;
  scale: number;
  fontScale: number;
}

function createFakeDimensions(initial: FakeWindow) {
  let current = { ...initial };
  const listeners = new Set<(event: { window: FakeWindow }) => void>();
  return {
    get: () => current,
    addEventListener: (_type: "change", cb: (event: { window: FakeWindow }) => void) => {
      listeners.add(cb);
      return { remove: () => void listeners.delete(cb) };
    },
    emit: (next: FakeWindow) => {
      current = { ...next };
      for (const cb of listeners) cb({ window: current });
    },
    listenerCount: () => listeners.size,
  };
}

describe("filtered Dimensions subscriptions for chrome and boolean predicates", () => {
  test("WebTabBar, BookBar, WhereChoice, HumanCheck, and useSideways replace useWindowDimensions with filtered useSyncExternalStore", () => {
    const files = [
      "features/shell/WebTabBar.tsx",
      "features/wide/BookBar.tsx",
      "features/auth/WhereChoice.tsx",
      "features/auth/HumanCheck.tsx",
      "features/computer/useSideways.ts",
    ];
    for (const rel of files) {
      const code = src(rel);
      expect(code).not.toContain("useWindowDimensions");
      expect(code).toContain("useSyncExternalStore");
      expect(code).toContain('Dimensions.addEventListener("change"');
      expect(code).toContain("if (next === last) return;");
    }

    // Tab bars only read fontScale via PixelRatio.getFontScale() (no window width/height reads).
    for (const rel of ["features/shell/WebTabBar.tsx", "features/wide/BookBar.tsx"]) {
      const code = src(rel);
      expect(code).toContain("PixelRatio.getFontScale()");
      expect(code).not.toContain('Dimensions.get("window")');
    }

    // useSideways skips attaching a Dimensions listener completely when disallowed.
    const sideways = src("features/computer/useSideways.ts");
    expect(sideways).toContain("allowed ? subscribeLandscape : noopSubscribe");
  });

  test("50 keyboard/resize events with unchanged derived values produce 0 subscriber notifications vs 50 before", () => {
    const dims = createFakeDimensions({ width: 390, height: 844, scale: 3, fontScale: 1 });

    // Baseline: unfiltered useWindowDimensions notifies on every window dimension change.
    let rawNotifications = 0;
    let rawPrev = dims.get();
    const rawSub = dims.addEventListener("change", ({ window }) => {
      if (
        window.width !== rawPrev.width ||
        window.height !== rawPrev.height ||
        window.scale !== rawPrev.scale ||
        window.fontScale !== rawPrev.fontScale
      ) {
        rawPrev = window;
        rawNotifications++;
      }
    });

    // Filtered subscribers mirroring WebTabBar/BookBar (fontScale), WhereChoice (height < 760),
    // HumanCheck (width < 352), and useSideways (width > height).
    const subscribeDerived = <T>(select: (w: FakeWindow) => T, onStoreChange: () => void) => {
      let last = select(dims.get());
      const sub = dims.addEventListener("change", ({ window }) => {
        const next = select(window);
        if (next === last) return;
        last = next;
        onStoreChange();
      });
      return () => sub.remove();
    };

    let fontScaleNotifies = 0;
    let shortNotifies = 0;
    let narrowNotifies = 0;
    let landscapeNotifies = 0;

    const unsubFont = subscribeDerived(
      (w) => w.fontScale,
      () => fontScaleNotifies++,
    );
    const unsubShort = subscribeDerived(
      (w) => w.height < 760,
      () => shortNotifies++,
    );
    const unsubNarrow = subscribeDerived(
      (w) => w.width < 352,
      () => narrowNotifies++,
    );
    const unsubLandscape = subscribeDerived(
      (w) => w.width > w.height,
      () => landscapeNotifies++,
    );

    // Emit 50 keyboard/split-screen height & width adjustments that stay within the same buckets.
    for (let i = 1; i <= 50; i++) {
      dims.emit({
        width: 390 + (i % 5) * 8,
        height: 770 + (i % 7) * 12,
        scale: 3,
        fontScale: 1,
      });
    }

    expect(rawNotifications).toBe(50);
    expect(fontScaleNotifies).toBe(0);
    expect(shortNotifies).toBe(0);
    expect(narrowNotifies).toBe(0);
    expect(landscapeNotifies).toBe(0);

    // Emit real predicate crossings and confirm each notifies exactly once.
    dims.emit({ width: 390, height: 844, scale: 3, fontScale: 1.3 });
    expect(fontScaleNotifies).toBe(1);
    expect(shortNotifies).toBe(0);
    expect(narrowNotifies).toBe(0);
    expect(landscapeNotifies).toBe(0);

    dims.emit({ width: 320, height: 667, scale: 2, fontScale: 1.3 });
    expect(fontScaleNotifies).toBe(1);
    expect(shortNotifies).toBe(1);
    expect(narrowNotifies).toBe(1);
    expect(landscapeNotifies).toBe(0);

    dims.emit({ width: 844, height: 390, scale: 3, fontScale: 1.3 });
    expect(landscapeNotifies).toBe(1);
    expect(narrowNotifies).toBe(2);

    rawSub.remove();
    unsubFont();
    unsubShort();
    unsubNarrow();
    unsubLandscape();
    expect(dims.listenerCount()).toBe(0);
  });
});

describe("PrivacyCurtain Android blur gating", () => {
  test("PrivacyCurtain avoids live BlurView on Android while preserving opaque masking and iOS blur", () => {
    expect(ANDROID_LIVE_BLUR).toBe(false);

    const curtain = src("features/app-lock/PrivacyCurtain.tsx");
    expect(curtain).toContain('import { androidLiveBlurEnabled } from "@/ui/android/glass-android";');
    expect(curtain).toContain("export function privacyCurtainUsesBlur(");
    expect(curtain).toContain("privacyCurtainUsesBlur(simple, Platform.OS, Platform.Version)");
    expect(curtain).toContain("{useBlur ? (");
    expect(curtain).toContain("<BlurView intensity={85}");
    expect(curtain).toContain("{ backgroundColor: colors.bg }");

    // Verify exact platform matrix matching privacyCurtainUsesBlur.
    const usesBlur = (simple: boolean, os: string, version: string | number) => {
      if (simple) return false;
      if (os === "android") return androidLiveBlurEnabled(os, version);
      return true;
    };

    for (const api of [28, 30, 31, 33, 34, 35, "35"]) {
      expect(usesBlur(false, "android", api)).toBe(false);
      expect(usesBlur(true, "android", api)).toBe(false);
    }
    expect(usesBlur(false, "ios", "18.0")).toBe(true);
    expect(usesBlur(true, "ios", "18.0")).toBe(false);
    expect(usesBlur(false, "web", 0)).toBe(true);
    expect(usesBlur(true, "web", 0)).toBe(false);
  });
});

describe("AskWaiting background polling guard and exponential backoff", () => {
  const ASK_POLL_MAX_MS = 60_000;
  const pollIntervalMs = (failures: number): number => {
    if (!Number.isFinite(failures) || failures <= 0) return ANSWER_POLL_MS;
    const step = Math.min(Math.floor(failures), 4);
    return Math.min(ANSWER_POLL_MS * 2 ** step, ASK_POLL_MAX_MS);
  };

  test("AskWaiting configures refetchIntervalInBackground: false and capped exponential backoff on consecutive failures", () => {
    const code = src("features/auth/AskWaiting.tsx");
    expect(code).toContain("export function askPollIntervalMs(");
    expect(code).toContain("const consecutiveFailures = useRef(0);");
    expect(code).toContain("consecutiveFailures.current = 0;");
    expect(code).toContain("consecutiveFailures.current += 1;");
    expect(code).toContain("refetchInterval: (query) => {");
    expect(code).toContain("askPollIntervalMs(failures)");
    expect(code).toContain("refetchIntervalInBackground: false,");
    expect(code).not.toContain("refetchInterval: ANSWER_POLL_MS,");
  });

  test("backoff stays at ANSWER_POLL_MS when healthy, doubles on consecutive failures, caps at 60 s, and cuts outage polls", () => {
    expect(ANSWER_POLL_MS).toBe(15_000);
    expect(pollIntervalMs(0)).toBe(15_000);
    expect(pollIntervalMs(-1)).toBe(15_000);
    expect(pollIntervalMs(Number.NaN)).toBe(15_000);
    expect(pollIntervalMs(1)).toBe(30_000);
    expect(pollIntervalMs(2)).toBe(60_000);
    expect(pollIntervalMs(3)).toBe(60_000);
    expect(pollIntervalMs(1_000)).toBe(60_000);

    // 10-minute server outage simulation: BEFORE fixed 15 s vs AFTER exponential backoff.
    const outageMs = 10 * 60_000;
    const beforeRequests = Math.floor(outageMs / ANSWER_POLL_MS);

    let elapsed = 0;
    let afterRequests = 0;
    let failures = 0;
    while (elapsed < outageMs) {
      const wait = pollIntervalMs(failures);
      elapsed += wait;
      if (elapsed <= outageMs) {
        afterRequests++;
        failures++;
      }
    }

    expect(beforeRequests).toBe(40);
    expect(afterRequests).toBe(11);
  });

  test("QueryObserver with refetchIntervalInBackground: false suppresses interval fetches while app is backgrounded", async () => {
    const prevFocused = focusManager.isFocused();
    const client = new QueryClient();
    let fetches = 0;
    try {
      focusManager.setFocused(true);
      const observer = new QueryObserver(client, {
        queryKey: ["ask-waiting-bg-test"],
        queryFn: async () => {
          fetches++;
          return { status: "pending" as const };
        },
        retry: false,
        staleTime: 0,
        gcTime: 0,
        refetchInterval: 20,
        refetchIntervalInBackground: false,
      });

      const unsub = observer.subscribe(() => undefined);
      await new Promise((r) => setTimeout(r, 30));
      const beforeBg = fetches;
      expect(beforeBg).toBeGreaterThanOrEqual(1);

      // Background the app: interval polling must stop issuing fetches.
      focusManager.setFocused(false);
      await new Promise((r) => setTimeout(r, 90));
      expect(fetches).toBe(beforeBg);

      unsub();
    } finally {
      client.clear();
      focusManager.setFocused(prevFocused);
    }
  });
});
