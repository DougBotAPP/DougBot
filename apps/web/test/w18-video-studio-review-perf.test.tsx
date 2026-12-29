import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { type ApiClient, type ReviewScene, reviewWords, type VideoReview, type VideoReviewNote } from "@dougbot/client";
import { inScene } from "@dougbot/client/lib/film-review";
import type { StudioBoard, StudioProject } from "@dougbot/ui/app-api";
import { act, cleanup, fireEvent, render, renderHook } from "@testing-library/react";
import { useState } from "react";
import { AppProviders } from "@/app/providers";
import { OrgProvider } from "@/components/org-context";
import { type Attachments, NoteAttachments, useAttachments } from "@/components/video-review/Attachments";
import { askForComparison } from "@/components/video-review/comparison";
import { countNotesByScene } from "@/components/video-review/Storyboard";
import { pickNextCanvas, useStoryFrames } from "@/components/video-review/StoryFrames";
import { BoardEditor } from "@/components/video-studio/BoardEditor";
import { createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { makeServices, renderPage, settle } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const w = reviewWords("en-US");

function makeNote(atMs: number | null, endMs: number | null = null, id = "n"): VideoReviewNote {
  return {
    id,
    version: 1,
    atMs,
    endMs,
    page: null,
    kind: null,
    x: null,
    y: null,
    body: "",
    attachments: [],
    voice: false,
    author: { id: "u1", name: "Ana" },
    sent: false,
    createdAt: "2026-01-01T00:00:00Z",
  };
}

describe("Storyboard O(S + N) note bucketing", () => {
  test("matches naive inScene counts across cuts, ranges, boundaries, gaps, unsorted notes and zero-length scenes", () => {
    const cases: { scenes: ReviewScene[]; notes: VideoReviewNote[] }[] = [
      {
        scenes: [
          { startMs: 0, endMs: 1000, label: "A", approved: false },
          { startMs: 1000, endMs: 2000, label: "B", approved: false },
          { startMs: 2000, endMs: 3000, label: "C", approved: true },
        ],
        notes: [
          makeNote(null),
          makeNote(0),
          makeNote(1000),
          makeNote(3000),
          makeNote(3001),
          makeNote(900, 1100),
          makeNote(0, 3000),
          makeNote(1000, 1000),
          makeNote(3000, 3000),
          makeNote(2500, 500),
          makeNote(500), // unsorted order
          makeNote(Number.NaN),
        ],
      },
      {
        // Gaps and zero-length trailing scene
        scenes: [
          { startMs: 0, endMs: 100, label: "A", approved: false },
          { startMs: 150, endMs: 200, label: "B", approved: false },
          { startMs: 200, endMs: 200, label: "C", approved: false },
        ],
        notes: [makeNote(120), makeNote(120, 140), makeNote(200), makeNote(200, 200), makeNote(50, 200)],
      },
      {
        // Overlapping/unordered scenes fallback
        scenes: [
          { startMs: 1000, endMs: 2000, label: "Late", approved: false },
          { startMs: 0, endMs: 1500, label: "Early", approved: false },
        ],
        notes: [makeNote(500), makeNote(1200), makeNote(1800), makeNote(900, 1600)],
      },
    ];
    for (const { scenes, notes } of cases) {
      const expected = scenes.map((sc, i) => notes.filter((n) => inScene(n, sc, i === scenes.length - 1)).length);
      expect(countNotesByScene(scenes, notes)).toEqual(expected);
    }
  });

  test("buckets 2000 notes across 200 scenes identically and quickly", () => {
    const scenes: ReviewScene[] = Array.from({ length: 200 }, (_, i) => ({
      startMs: i * 1000,
      endMs: (i + 1) * 1000,
      label: `Scene ${i + 1}`,
      approved: false,
    }));
    const notes: VideoReviewNote[] = Array.from({ length: 2000 }, (_, i) =>
      makeNote((i * 397) % 200_000, i % 5 === 0 ? ((i * 397) % 200_000) + 2500 : null, `n-${i}`),
    );
    const expected = scenes.map((sc, i) => notes.filter((n) => inScene(n, sc, i === scenes.length - 1)).length);
    expect(countNotesByScene(scenes, notes)).toEqual(expected);
  });
});

describe("Attachments thumbnail pictureUrl and Blob URL lifecycle", () => {
  test("NoteAttachments renders pictureUrl thumb with fileUrl href and falls back to fileUrl on error", async () => {
    const api = createFakeApi(seedState()) as ApiClient;
    const me = await api.account.me();
    const org = me?.organizations[0];
    if (!me || !org) throw new Error("expected seeded org");
    const host = document.createElement("div");
    const { container } = render(
      <AppProviders services={makeServices(api)}>
        <OrgProvider org={org} me={me}>
          <NoteAttachments items={[{ type: "file", artifactId: "art-1", name: "shot.png", media: "image" }]} w={w} />
        </OrgProvider>
      </AppProviders>,
      { container: host },
    );
    await settle(1);
    const link = container.querySelector("a") as HTMLAnchorElement;
    const img = container.querySelector("img") as HTMLImageElement;
    expect(link.getAttribute("href")).toBe(api.artifacts.fileUrl(ORG_ID, "art-1"));
    expect(img.getAttribute("src")).toBe(api.artifacts.pictureUrl(ORG_ID, "art-1", { size: "thumb" }));

    fireEvent.error(img);
    expect(img.getAttribute("src")).toBe(api.artifacts.fileUrl(ORG_ID, "art-1"));
  });

  test("useAttachments revokes Blob URLs on remove, clear and unmount without leaking", async () => {
    const api = createFakeApi(seedState()) as ApiClient;
    api.artifacts.upload = async () => new Promise(() => {});
    const created: string[] = [];
    const revoked: string[] = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    let seq = 0;
    URL.createObjectURL = () => {
      const url = `blob:test-${++seq}`;
      created.push(url);
      return url;
    };
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url);
    };
    try {
      let current!: Attachments;
      function Harness() {
        current = useAttachments({ id: "rev-1", channelId: ENG_ID, threadId: null });
        return null;
      }
      const { unmount } = await renderPage(<Harness />, { api, org: true });

      act(() => {
        current.addFiles([
          new File(["img1"], "a.png", { type: "image/png" }),
          new File(["img2"], "b.png", { type: "image/png" }),
          new File(["vid3"], "c.mp4", { type: "video/mp4" }),
        ]);
      });
      await settle(1);
      expect(created).toEqual(["blob:test-1", "blob:test-2", "blob:test-3"]);
      expect(revoked).toEqual([]);

      // Removing one item revokes only its Blob URL immediately.
      const firstKey = current.items[0]?.key ?? "";
      expect(firstKey).not.toBe("");
      act(() => current.remove(firstKey));
      await settle(1);
      expect(revoked).toEqual(["blob:test-1"]);

      // Clearing revokes remaining active Blob URLs immediately.
      act(() => current.clear());
      await settle(1);
      expect(revoked).toEqual(["blob:test-1", "blob:test-2", "blob:test-3"]);

      // Adding another file and unmounting revokes it too.
      act(() => current.addFiles([new File(["img4"], "d.png", { type: "image/png" })]));
      await settle(1);
      unmount();
      expect(revoked).toEqual(["blob:test-1", "blob:test-2", "blob:test-3", "blob:test-4"]);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });
});

describe("BoardEditor memoized strip tiles", () => {
  test("typing in SceneEditor updates only the edited scene without recreating untouched strip thumbnails", async () => {
    const api = createFakeApi(seedState()) as ApiClient;
    let pictureUrlCalls = 0;
    const origPictureUrl = api.artifacts.pictureUrl;
    api.artifacts.pictureUrl = (orgId, id, opts) => {
      pictureUrlCalls++;
      return origPictureUrl(orgId, id, opts);
    };
    const count = 40;
    const initialBoard: StudioBoard = {
      title: "Launch",
      bible: "warm",
      summary: "Summary",
      scenes: Array.from({ length: count }, (_, i) => ({
        label: `Scene ${i + 1}`,
        prompt: `Shot prompt ${i + 1}`,
        seconds: 5,
        camera: "static",
        narration: "",
      })),
    };
    const project: StudioProject = {
      id: "p-1",
      revision: 1,
      title: "Launch",
      client: "",
      stage: "draft",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      cadence: "off",
      input: {
        brief: "Launch",
        client: "",
        language: "en",
        aspect: "16:9",
        preference: "balanced",
        count,
        bible: "",
        sources: [],
        mode: "plan",
        remember: false,
      },
      board: initialBoard,
      frames: Array.from({ length: count }, (_, i) => `still-${i}`),
      sources: [],
      memory: "",
      clips: Array.from({ length: count }, () => null),
      spent: 0,
      outputs: [],
    };

    function EditorHarness() {
      const [board, setBoard] = useState(initialBoard);
      return (
        <BoardEditor
          project={project}
          board={board}
          dirty={board !== initialBoard}
          busy={false}
          canEdit
          pt={false}
          edit={setBoard}
          act={async () => {}}
        />
      );
    }

    const { getByLabelText } = await renderPage(<EditorHarness />, { api, org: true });
    // Initial mount renders 40 strip thumbnails + 1 monitor preview = 41 calls.
    expect(pictureUrlCalls).toBe(41);
    pictureUrlCalls = 0;

    // Type 5 characters in the Caption field of scene 1: untouched 39 strip tiles hit memo(SceneTile),
    // and scene 1's memo(Thumbnail) keeps the same thumbId so pictureUrl is not called for strip tiles at all.
    const caption = getByLabelText("Caption");
    for (const value of ["H", "He", "Hel", "Hell", "Hello"]) {
      fireEvent.change(caption, { target: { value } });
    }
    await settle(1);
    // Only the SceneEditor Monitor (1 per keystroke, not 40 strip tiles × 5 = 200) calls pictureUrl!
    expect(pictureUrlCalls).toBeLessThanOrEqual(10);
  });
});

describe("StoryFrames source-affinity and persistent decoder", () => {
  test("pickNextCanvas prefers queued tiles matching the loaded source before switching", () => {
    const mk = (src: string, time: number) => {
      const c = document.createElement("canvas");
      c.dataset.src = src;
      c.dataset.time = String(time);
      return c;
    };
    const pending = new Set([mk("A", 100), mk("B", 200), mk("A", 300), mk("B", 400), mk("A", 500), mk("B", 600)]);
    let loaded = "";
    let switches = 0;
    const order: string[] = [];
    while (pending.size > 0) {
      const next = pickNextCanvas(pending, loaded);
      if (!next) break;
      pending.delete(next);
      if (next.dataset.src !== loaded) {
        switches++;
        loaded = next.dataset.src ?? "";
      }
      order.push(`${next.dataset.src}@${next.dataset.time}`);
    }
    expect(switches).toBe(2);
    expect(order).toEqual(["A@100", "A@300", "A@500", "B@200", "B@400", "B@600"]);
  });

  test("useStoryFrames reuses one video element across sources updates and only tears down on unmount", () => {
    const videos: HTMLVideoElement[] = [];
    const origCreate = document.createElement.bind(document);
    let loadCalls = 0;
    document.createElement = ((tag: string, options?: ElementCreationOptions) => {
      const el = origCreate(tag, options);
      if (tag === "video") {
        const v = el as HTMLVideoElement;
        v.load = () => {
          loadCalls++;
        };
        videos.push(v);
      }
      return el;
    }) as typeof document.createElement;
    const origIO = globalThis.IntersectionObserver;
    const observers: { observe: (el: Element) => void; trigger: () => void }[] = [];
    globalThis.IntersectionObserver = class FakeIO {
      private cb: IntersectionObserverCallback;
      private els: Element[] = [];
      constructor(cb: IntersectionObserverCallback) {
        this.cb = cb;
        observers.push({
          observe: (el) => this.els.push(el),
          trigger: () =>
            this.cb(
              this.els.map((target) => ({ target, isIntersecting: true }) as IntersectionObserverEntry),
              this as unknown as IntersectionObserver,
            ),
        });
      }
      observe(el: Element) {
        this.els.push(el);
      }
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
      root = null;
      rootMargin = "";
      thresholds = [];
    } as unknown as typeof IntersectionObserver;

    try {
      const rail = document.createElement("div");
      const c1 = document.createElement("canvas");
      c1.dataset.src = "/v1.mp4";
      c1.dataset.time = "500";
      rail.appendChild(c1);
      const ref = { current: rail };

      const { rerender, unmount } = renderHook(({ sources }: { sources: string }) => useStoryFrames(ref, sources), {
        initialProps: { sources: "s1" },
      });
      expect(videos).toHaveLength(1);
      observers[0]?.trigger();
      expect(videos[0]?.src).toContain("/v1.mp4");

      // Updating sources keeps the exact same decoder element without calling load() teardown.
      rerender({ sources: "s1|s2" });
      expect(videos).toHaveLength(1);
      expect(loadCalls).toBe(0);

      // Unmount tears down the decoder.
      unmount();
      expect(loadCalls).toBe(1);
    } finally {
      document.createElement = origCreate;
      globalThis.IntersectionObserver = origIO;
    }
  });
});

describe("comparison.ts parallel design slide processing", () => {
  test("decodes and encodes up to 9 design slide pairs concurrently while preserving exact output order", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const origImage = globalThis.Image;
    const proto = HTMLCanvasElement.prototype as unknown as Record<string, unknown>;
    const origCtx = proto.getContext;
    const origToBlob = proto.toBlob;

    globalThis.Image = class FakeImage {
      src = "";
      naturalWidth = 1000;
      naturalHeight = 800;
      async decode() {
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        await new Promise((r) => setTimeout(r, 15));
        inFlight--;
      }
    } as unknown as typeof Image;
    proto.getContext = () => ({ fillStyle: "", fillRect() {}, drawImage() {} });
    proto.toBlob = (cb: BlobCallback) => cb(new Blob(["jpg"], { type: "image/jpeg" }));

    try {
      const uploadedNames: string[] = [];
      const pages = Array.from({ length: 9 }, (_, i) => `p${i + 1}`);
      const ver = (version: number) => ({
        version,
        artifactId: `a${version}`,
        note: "",
        light: false,
        pages,
        source: false,
        editedBy: null,
        createdAt: "",
      });
      const api = {
        videoReviews: { pageUrl: (_o: string, _r: string, v: number, p: number) => `/v${v}/p${p}` },
        artifacts: {
          fileUrl: () => "/file",
          uploadBatch: async (_o: string, files: File[]) => {
            uploadedNames.push(...files.map((f) => f.name));
            return { artifacts: files.map((_, i) => ({ id: `id-${i}` })) };
          },
        },
        dms: { open: async () => ({ channelId: "dm-1" }) },
        chat: { post: async () => ({ id: "msg-1" }) },
      } as unknown as ApiClient;

      const t0 = performance.now();
      await askForComparison({
        api,
        orgId: ORG_ID,
        review: { id: "rev-1", medium: "design", title: "Deck", versions: [ver(1), ver(2)] } as VideoReview,
        pair: [ver(1), ver(2)],
        requests: [],
        current: 3,
        players: [],
        agentId: "agent-1",
        words: w,
      });
      const elapsedMs = performance.now() - t0;

      // All 9 pairs (18 images) ran in parallel instead of 9 sequential waves of 2.
      expect(maxInFlight).toBe(18);
      expect(elapsedMs).toBeLessThan(2000);
      // Output order preserves `samplePlaces` order (current slide 3 first, then 1, 2, 4..9).
      expect(uploadedNames).toEqual([
        "review.json",
        "slide-3.jpg",
        "slide-1.jpg",
        "slide-2.jpg",
        "slide-4.jpg",
        "slide-5.jpg",
        "slide-6.jpg",
        "slide-7.jpg",
        "slide-8.jpg",
        "slide-9.jpg",
      ]);
    } finally {
      globalThis.Image = origImage;
      proto.getContext = origCtx;
      proto.toBlob = origToBlob;
    }
  });
});
