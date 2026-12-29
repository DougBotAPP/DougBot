import { afterEach, describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

mock.module("react-native", () => ({
  Platform: { OS: "ios" },
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => undefined }) },
}));

import type { VideoPlayer, VideoThumbnail } from "expo-video";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

const { StudioPlayer, mergeThumbnails, releaseThumbnailMap, useStudioThumbnails } = await import(
  "../../src/features/review/StudioThumbnails"
);

const roots: Root[] = [];
afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop();
    act(() => root?.unmount());
  }
  document.body.innerHTML = "";
});

const src = (rel: string) => readFileSync(join(import.meta.dir, "../../src/features/review", rel), "utf8");

function makeThumb(requestedTime: number) {
  let released = 0;
  return {
    requestedTime,
    width: 270,
    height: 170,
    release() {
      released++;
    },
    get released() {
      return released;
    },
  };
}

describe("StudioThumbnails native bitmap lifecycle & failure cache", () => {
  test("mergeThumbnails evicts non-visible entries over capacity and reports replaced/evicted bitmaps", () => {
    const initial = new Map<number, ReturnType<typeof makeThumb>>();
    for (let i = 0; i < 24; i++) initial.set(i, makeThumb(i));

    // Add 6 new visible frames beyond cap (24): 6 oldest non-visible entries must be evicted.
    const added = [24, 25, 26, 27, 28, 29].map((t) => makeThumb(t));
    const { next, evicted } = mergeThumbnails(initial, added, [24, 25, 26, 27, 28, 29], 24);
    expect(next.size).toBe(24);
    expect(evicted).toHaveLength(6);
    expect(evicted.map((e) => e.requestedTime)).toEqual([0, 1, 2, 3, 4, 5]);

    // Overwriting an existing timestamp puts the replaced bitmap in evicted.
    const replacement = makeThumb(24);
    const { next: afterReplace, evicted: replaced } = mergeThumbnails(next, [replacement], [24], 24);
    expect(afterReplace.get(24)).toBe(replacement);
    expect(replaced).toEqual([added[0]]);

    // releaseThumbnailMap releases every remaining native bitmap and clears the map.
    releaseThumbnailMap(afterReplace);
    expect(afterReplace.size).toBe(0);
    expect(replacement.released).toBe(1);
    for (let i = 6; i < 24; i++) expect(initial.get(i)?.released).toBe(1);
  });

  test("useStudioThumbnails releases bitmaps on eviction, player switch (HD toggle) and unmount, and never retries failed timestamps", async () => {
    const allThumbs: ReturnType<typeof makeThumb>[] = [];
    const makePlayer = (failAt: Set<number> = new Set()) => {
      const calls: number[][] = [];
      const player = {
        async generateThumbnailsAsync(times: number[]) {
          calls.push(times);
          if (times.some((t) => failAt.has(t))) throw new Error("decode failed");
          return times.map((t) => {
            const thumb = makeThumb(t);
            allThumbs.push(thumb);
            return thumb as unknown as VideoThumbnail;
          });
        },
      } as unknown as VideoPlayer;
      return { player, calls };
    };

    const p1 = makePlayer(new Set([999]));
    const p2 = makePlayer();
    let latest: Map<number, VideoThumbnail> = new Map();

    function Consumer({ times }: { times: number[] }) {
      latest = useStudioThumbnails(times);
      return null;
    }
    function Probe({ player, times }: { player: VideoPlayer | null; times: number[] }) {
      return createElement(StudioPlayer.Provider, { value: player }, createElement(Consumer, { times }));
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    const mount = (player: VideoPlayer | null, times: number[]) =>
      act(() => {
        root.render(createElement(Probe, { player, times }));
      });
    const waitDebounce = () =>
      act(async () => {
        await new Promise((r) => setTimeout(r, 160));
      });

    // 1. Scroll across 30 scenes (3 batches of 10): capacity is 24 so 6 bitmaps are evicted & released.
    mount(p1.player, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    await waitDebounce();
    expect(latest.size).toBe(10);

    mount(p1.player, [10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
    await waitDebounce();
    expect(latest.size).toBe(20);

    mount(p1.player, [20, 21, 22, 23, 24, 25, 26, 27, 28, 29]);
    await waitDebounce();
    expect(latest.size).toBe(24);
    expect(allThumbs.slice(0, 6).every((t) => t.released === 1)).toBe(true);
    expect(allThumbs.slice(6).every((t) => t.released === 0)).toBe(true);

    // 2. Failed timestamp is recorded and NOT retried on subsequent scroll updates.
    mount(p1.player, [999]);
    await waitDebounce();
    const callsAfterFail = p1.calls.length;
    mount(p1.player, [29, 999]);
    await waitDebounce();
    expect(p1.calls.length).toBe(callsAfterFail);

    // 3. Switching player (e.g. HD/light swap) releases ALL 24 remaining bitmaps from player 1.
    mount(p2.player, [0, 1]);
    await waitDebounce();
    expect(allThumbs.slice(0, 30).every((t) => t.released === 1)).toBe(true);
    expect(latest.size).toBe(2);

    // 4. Unmount releases player 2's cached bitmaps too (0 leaked native refs).
    act(() => root.unmount());
    roots.pop();
    expect(allThumbs.every((t) => t.released === 1)).toBe(true);
  });
});

describe("Mobile review & studio render-churn guards", () => {
  test("StudioMark memoizes native RNGH Gesture.Race on [width, height] and reads callbacks via ref", () => {
    const code = src("StudioMark.tsx");
    expect(code).toContain("export const StudioMark = memo(");
    expect(code).toContain("useMemo(() => {");
    expect(code).toContain("Gesture.Race(drag, tap)");
    expect(code).toContain("callbacks.current");
  });

  test("ReviewNotes thumbnails use cached pictureUrl(thumb) with cachePolicy, recyclingKey and fileUrl fallback", () => {
    const code = src("ReviewNotes.tsx");
    expect(code).toContain('api.artifacts.pictureUrl(orgId, a.artifactId, { size: "thumb" })');
    expect(code).toContain('cachePolicy="memory-disk"');
    expect(code).toContain("recyclingKey={uri}");
    expect(code).toContain("onError={");
  });

  test("ReviewStage isolates 10Hz playhead ticks, memoizes box & marks, and guards the controls effect", () => {
    const code = src("ReviewStage.tsx");
    expect(code).toContain("class PlayheadClock");
    expect(code).toContain("const box = useMemo(");
    expect(code).toContain("const marks = useMemo(");
    expect(code).toContain("}, [controls, jump, player]);");
  });

  test("ReviewStrip wraps list and tile in memo with stable keyExtractor and getItemLayout", () => {
    const code = src("ReviewStrip.tsx");
    expect(code).toContain("export const ReviewStrip = memo(");
    expect(code).toContain("const StopTile = memo(");
    expect(code).toContain("const keyExtractor =");
    expect(code).toContain("const getItemLayout =");
  });
});
