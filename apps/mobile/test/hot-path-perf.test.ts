import { describe, expect, test } from "bun:test";
import { createPosterCache } from "../src/features/media-gen/poster-cache";
import { createPlaybackController } from "../src/features/voice/playback-controller";

const readSrc = (rel: string) => Bun.file(new URL(`../src/${rel}`, import.meta.url).pathname).text();

describe("media-gen poster LRU cache", () => {
  test("bounds entries, refreshes recency on get, and calls release() on evicted native refs", () => {
    const released: string[] = [];
    const makeRef = (id: string) => ({
      id,
      release: () => {
        released.push(id);
      },
    });

    const cache = createPosterCache<ReturnType<typeof makeRef>>(2);
    cache.set("a", makeRef("a"));
    cache.set("b", makeRef("b"));
    // Touch "a" so "b" becomes least-recently used.
    expect(cache.get("a")?.id).toBe("a");
    cache.set("c", makeRef("c"));

    expect(cache.size()).toBe(2);
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")?.id).toBe("a");
    expect(cache.get("c")?.id).toBe("c");
    expect(released).toEqual(["b"]);

    // Overwriting an existing key with a new instance releases the old one.
    cache.set("a", makeRef("a2"));
    expect(released).toEqual(["b", "a"]);

    // Clearing releases remaining refs without throwing even if a release() throws.
    cache.set("bad", {
      id: "bad",
      release: () => {
        released.push("bad");
        throw new Error("already released");
      },
    });
    expect(() => cache.clear()).not.toThrow();
    expect(cache.size()).toBe(0);
    expect(released).toContain("bad");
  });
});

describe("event-driven voice playback (zero polling intervals)", () => {
  type StatusListener = (status: {
    isLoaded: boolean;
    playing: boolean;
    currentTime: number;
    duration: number;
    didJustFinish: boolean;
    error?: string;
  }) => void;

  test("drives load, progress, completion, and errors purely from playbackStatusUpdate without setInterval", async () => {
    let listener: StatusListener | null = null;
    let getterReads = 0;
    let loadedState = false;
    let played = 0;

    const controller = createPlaybackController({
      onIos: false,
      configureAudioMode: async () => undefined,
      createAudioPlayer: (() => ({
        get isLoaded() {
          return loadedState;
        },
        get duration() {
          getterReads++;
          return 10;
        },
        get currentTime() {
          getterReads++;
          return 0;
        },
        get currentStatus() {
          getterReads++;
          return { didJustFinish: false };
        },
        replace: () => {
          loadedState = false;
        },
        setPlaybackRate: () => undefined,
        seekTo: async () => undefined,
        play: () => {
          played++;
        },
        pause: () => undefined,
        setActiveForLockScreen: () => undefined,
        addListener: (_event: string, cb: StatusListener) => {
          listener = cb;
          return { remove: () => undefined };
        },
      })) as never,
    });

    const origSetInterval = globalThis.setInterval;
    let intervalCalls = 0;
    globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
      intervalCalls++;
      return origSetInterval(...args);
    }) as typeof setInterval;

    try {
      const progress: number[] = [];
      let ended = 0;
      let errored = 0;

      const startPromise = controller.startPlayback({
        id: "msg-1",
        source: { uri: "https://example.test/v.m4a" },
        durationMs: 10_000,
        from: 0,
        speed: 1,
        onProgress: (f) => progress.push(f),
        onEnd: () => {
          ended++;
        },
        onError: () => {
          errored++;
        },
      });

      // Wait for setAudioModeAsync microtask and listener registration.
      await Promise.resolve();
      await Promise.resolve();
      expect(listener).not.toBeNull();

      // Simulate native load completion event (no 50ms busy-poll needed).
      loadedState = true;
      listener?.({ isLoaded: true, playing: false, currentTime: 0, duration: 10, didJustFinish: false });
      await startPromise;

      expect(played).toBe(1);
      expect(intervalCalls).toBe(0);
      expect(controller.playingId()).toBe("msg-1");

      // Progress ticks arrive directly from native events with 0 synchronous JSI getter reads.
      const readsBeforeTicks = getterReads;
      listener?.({ isLoaded: true, playing: true, currentTime: 2.5, duration: 10, didJustFinish: false });
      listener?.({ isLoaded: true, playing: true, currentTime: 5.0, duration: 10, didJustFinish: false });
      expect(getterReads).toBe(readsBeforeTicks);
      expect(progress).toEqual([0.25, 0.5]);

      // Finish event stops playback and fires onEnd.
      listener?.({ isLoaded: true, playing: false, currentTime: 10, duration: 10, didJustFinish: true });
      expect(ended).toBe(1);
      expect(controller.playingId()).toBeNull();
      expect(errored).toBe(0);

      // Native error event while loading immediately resolves as failed.
      const failPromise = controller.startPlayback({
        id: "msg-2",
        source: { uri: "https://example.test/bad.m4a" },
        durationMs: 5_000,
        from: 0,
        speed: 1,
        onProgress: () => undefined,
        onEnd: () => undefined,
        onError: () => {
          errored++;
        },
      });
      await Promise.resolve();
      await Promise.resolve();
      listener?.({
        isLoaded: false,
        playing: false,
        currentTime: 0,
        duration: 0,
        didJustFinish: false,
        error: "decode failed",
      });
      await failPromise;
      expect(errored).toBe(1);
      expect(intervalCalls).toBe(0);
      controller.stopPlayback();
    } finally {
      globalThis.setInterval = origSetInterval;
    }
  });
});

describe("mobile hot-path structural perf invariants", () => {
  test("media-gen parts memoizes tiles & sources and avoids idle hardware video decoders", async () => {
    const src = await readSrc("features/media-gen/parts.tsx");
    expect(src).toContain("export const GenerationTile = memo(");
    expect(src).toContain("useMemo(() => ownSource(url), [url])");
    expect(src).not.toContain("useVideoPlayer(");
    expect(src).not.toContain("<VideoView");
    expect(src).toContain("generateThumbnailsAsync([0]");
    expect(src).toContain("player?.release()");
  });

  test("CreativeReview lazy-mounts single Outtakes player and drives Panorama drag on UI thread", async () => {
    const src = await readSrc("features/blocks/CreativeReview.tsx");
    expect(src).toContain("function ActiveMomentPlayer(");
    expect(src).toContain("player.timeUpdateEventInterval = playing ? 0.1 : 0;");
    expect(src).toContain("const Slice = memo(function Slice(");
    expect(src).toContain("Gesture.Pan()");
    expect(src).toContain("useAnimatedStyle(");
    expect(src).toContain("scheduleOnRN(");
    expect(src).not.toContain("PanResponder");
    expect(src).not.toContain("setDragOffset");
  });

  test("BottomEdgeGlow hoists core colors, mounts ImpulseWave conditionally, and keeps 4 native gradients at rest", async () => {
    const src = await readSrc("ui/motion/BottomEdgeGlow.tsx");
    expect(src).toContain("const CORE_COLORS_DARK = [");
    expect(src).toContain("const CORE_COLORS_LIGHT = [");
    expect(src).toContain("{impulse > 0 ? <ImpulseWave");
    const beamSection = src.slice(src.indexOf("styles.beam"), src.indexOf("const TOTAL_H"));
    const beamGradients = beamSection.match(/<LinearGradient\b/g) ?? [];
    expect(beamGradients.length).toBe(4);
  });

  test("OpeningStudio enables 20Hz time updates only on the active playing clip", async () => {
    const src = await readSrc("features/blocks/OpeningStudio.tsx");
    expect(src).toContain("video.timeUpdateEventInterval = 0;");
    expect(src).toContain("player.timeUpdateEventInterval = active ? 0.05 : 0;");
    expect(src).toContain("const Clip = memo(function Clip(");
  });

  test("Briefing isolates progress updates and memoizes ChapterRow", async () => {
    const src = await readSrc("features/doug-central/Briefing.tsx");
    expect(src).toContain("function BriefingProgress(");
    expect(src).toContain("const ChapterRow = memo(function ChapterRow(");
    expect(src).toContain("onGone={handleGone}");
  });

  test("closed Sheet and Modal guards release trees and skip hidden hooks", async () => {
    const [host, team, sheets, studio, draft, onb] = await Promise.all([
      readSrc("features/shared/SheetHost.tsx"),
      readSrc("features/right-hand/TeamCard.tsx"),
      readSrc("features/doug-central/Sheets.tsx"),
      readSrc("features/blocks/StudioParts.tsx"),
      readSrc("features/approvals/ApprovalDraftSheet.tsx"),
      readSrc("features/onboarding/OnboardingFlow.tsx"),
    ]);
    expect(host).toContain("if (!isOpen.current) setContent(null);");
    expect(team).toContain("{rendered ? <TeamMapBody");
    expect(team).toContain("{rendered ? (");
    expect(team).toContain("<TeamTemplatesBody");
    expect(sheets).toContain("onGone?: () => void;");
    expect(sheets).toContain("<TargetSheetBody");
    expect(sheets).toContain("<WorkspacesPickBody");
    expect(studio).toContain("<Sheet open={editing && p.editable} onClose={() => setEditing(false)} solid>");
    expect(studio).toContain("{editing && p.editable ? (");
    expect(draft).toContain("function ApprovalDraftSheetBody(");
    const previewBody = draft.slice(
      draft.indexOf("export function ApprovalDraftPreview"),
      draft.indexOf("function ApprovalDraftSheetBody"),
    );
    expect(previewBody).not.toContain("useFieldText(");
    expect(onb).toContain("const deleteModal = deletingAccount ? (");
  });

  test("ListRow, live-files, UnreadTopics, Browser, HeaderUsageRing, and LockScreen hot-path invariants", async () => {
    const [row, layout, focus, office, cover, shapes, unread, browserParts, browserCard, ring, lock] =
      await Promise.all([
        readSrc("ui/ListRow.tsx"),
        readSrc("features/live-files/slides/LayoutScreen.tsx"),
        readSrc("features/live-files/slides/SlideFocus.tsx"),
        readSrc("features/live-files/office/OfficePages.tsx"),
        readSrc("features/live-files/shared/LiveCover.tsx"),
        readSrc("features/live-files/canvas/ShapeItems.tsx"),
        readSrc("features/chat/UnreadTopicsScreen.tsx"),
        readSrc("features/browser/parts.tsx"),
        readSrc("features/browser/BrowserCard.tsx"),
        readSrc("features/shell/HeaderUsageRing.tsx"),
        readSrc("features/app-lock/LockScreen.tsx"),
      ]);

    const listRowFn = row.slice(row.indexOf("export const ListRow = memo("));
    expect(listRowFn).not.toContain("useConvoPreview(");
    expect((listRowFn.match(/useTextScale\(/g) ?? []).length).toBe(1);

    expect(layout).toContain("onChoose={choose}");
    expect(focus).toContain("onTap={tapElement}");
    expect(focus).toContain("onHold={elementMenu}");
    expect(office).toContain("getItemLayout={getItemLayout}");
    expect(office).toContain("const DeckSlideRow = memo(");
    expect(cover).toContain("useMemo<DocBlock[]>");
    expect(cover).toContain("strokePaths = useMemo(");
    expect(shapes).toContain("strokePath(shape.points)");
    expect(shapes).toContain("useMemo(() => (shape.points?.length ? strokePath(shape.points) : null)");
    expect(unread).toContain("const TopicRow = memo(function TopicRow(");
    expect(browserParts).toContain("const frameSource = useMemo(");
    expect(browserCard).toContain("const pictureSource = useMemo(");
    expect(browserCard).toContain("const thumbFrameSource = useMemo(");

    const ringInner = ring.slice(
      ring.indexOf("function HeaderUsageRingInner"),
      ring.indexOf("function HeaderUsageRingActive"),
    );
    expect(ringInner).not.toContain("useNow(");
    expect(ring).toContain("if (!accounts?.length) return null;");

    expect(lock).toContain("const lockedOut = lockoutMs > 0;");
    expect(lock).toContain("}, [lockedOut, pinRecord]);");
  });
});
