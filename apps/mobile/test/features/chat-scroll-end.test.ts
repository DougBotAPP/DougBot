import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { atConversationStart, olderStep } from "../../src/features/chat/older-pages";
import { SUBSCRIBED_WAIT_MS, watchActiveRuns } from "../../src/features/chat/runs-check";
import {
  animatesToEnd,
  composerRepins,
  createEndLanding,
  type EndMetrics,
  JUMP_SCREENS,
  keepRowData,
  LANDED_PX,
  LANDING_MS,
  unmeasuredAfter,
} from "../../src/features/chat/scroll-end";

const screen = readFileSync(new URL("../../src/features/chat/ChatScreen.tsx", import.meta.url), "utf8");
const live = readFileSync(new URL("../../src/features/chat/live.ts", import.meta.url), "utf8");

/**
 * A list with tall rows it hasn't measured: each scroll to the end lands on the guessed end, then the rows it passed
 * measure and the end moves down by `growth` (until `grows` runs out).
 */
function tallList(start: EndMetrics, growth = 900, grows = 2) {
  let m = { ...start };
  let t = 0;
  const scrolls: boolean[] = [];
  let landed = 0;
  const frames: (() => void)[] = [];
  const landing = createEndLanding({
    metrics: () => m,
    scrollToEnd: (animated) => {
      scrolls.push(animated);
      m = { ...m, distanceFromEnd: 0, unmeasuredAhead: false };
    },
    landed: () => landed++,
    now: () => t,
    frame: (fn) => frames.push(fn),
  });
  return {
    landing,
    scrolls,
    landedCount: () => landed,
    runFrame: () => {
      for (const fn of frames.splice(0)) fn();
    },
    measure: () => {
      if (grows-- <= 0) return;
      m = { ...m, distanceFromEnd: m.distanceFromEnd + growth };
      landing.grew();
    },
    at: (ms: number) => {
      t = ms;
    },
    set: (next: Partial<EndMetrics>) => {
      m = { ...m, ...next };
    },
  };
}

describe("going to the latest message", () => {
  test("far from the end, or over rows not measured, the trip goes at once; close, it animates", () => {
    expect(animatesToEnd({ distanceFromEnd: 300, scrollLength: 700, unmeasuredAhead: false })).toBe(true);
    expect(animatesToEnd({ distanceFromEnd: JUMP_SCREENS * 700 + 1, scrollLength: 700, unmeasuredAhead: false })).toBe(
      false,
    );
    expect(animatesToEnd({ distanceFromEnd: 300, scrollLength: 700, unmeasuredAhead: true })).toBe(false);
  });

  test("rows measured on the way take the list back to the end until it rests there: one tap is enough", () => {
    const list = tallList({ distanceFromEnd: 5000, scrollLength: 700, unmeasuredAhead: true });
    list.landing.start();
    // Nothing moves before the frame that has the hold cleared.
    expect(list.scrolls).toEqual([]);
    list.runFrame();
    expect(list.scrolls).toEqual([false]);
    expect(list.landedCount()).toBe(1);
    list.at(100);
    list.measure();
    list.at(300);
    list.measure();
    expect(list.scrolls).toEqual([false, false, false]);
    // Said once per trip.
    expect(list.landedCount()).toBe(1);
    expect(list.landing.landing()).toBe(true);
    list.at(LANDING_MS + 1);
    expect(list.landing.landing()).toBe(false);
  });

  test("the button stays until the list lands: an animated trip says it only once the scroll gets there", () => {
    let m: EndMetrics = { distanceFromEnd: 400, scrollLength: 700, unmeasuredAhead: false };
    let landed = 0;
    const frames: (() => void)[] = [];
    const landing = createEndLanding({
      metrics: () => m,
      scrollToEnd: () => {},
      landed: () => landed++,
      now: () => 0,
      frame: (fn) => frames.push(fn),
    });
    landing.start();
    for (const fn of frames.splice(0)) fn();
    expect(landed).toBe(0);
    m = { ...m, distanceFromEnd: 200 };
    landing.scrolled();
    expect(landed).toBe(0);
    m = { ...m, distanceFromEnd: LANDED_PX };
    landing.scrolled();
    expect(landed).toBe(1);
  });

  test("the person dragging the list ends the trip where it is", () => {
    const list = tallList({ distanceFromEnd: 5000, scrollLength: 700, unmeasuredAhead: true });
    list.landing.start();
    list.landing.cancel();
    list.runFrame();
    expect(list.scrolls).toEqual([]);
    const again = tallList({ distanceFromEnd: 5000, scrollLength: 700, unmeasuredAhead: true });
    again.landing.start();
    again.runFrame();
    again.landing.cancel();
    again.measure();
    expect(again.scrolls).toEqual([false]);
    expect(again.landing.landing()).toBe(false);
  });

  test("a second tap starts its own trip: the first one's frame does nothing", () => {
    const list = tallList({ distanceFromEnd: 5000, scrollLength: 700, unmeasuredAhead: true });
    list.landing.start();
    list.landing.start();
    list.runFrame();
    expect(list.scrolls).toEqual([false]);
  });

  test("rows past the last one drawn that were never measured", () => {
    const sizes = new Map([
      ["a", 100],
      ["b", 100],
    ]);
    expect(unmeasuredAfter(["a", "b", "c"], 1, sizes)).toBe(true);
    expect(unmeasuredAfter(["a", "b"], 0, sizes)).toBe(false);
  });

  test("the composer's first measure takes a following list to its end, as its growing does", () => {
    expect(composerRepins(0, 96, true)).toBe(true);
    expect(composerRepins(96, 120, true)).toBe(true);
    expect(composerRepins(96, 96, true)).toBe(false);
    expect(composerRepins(0, 96, false)).toBe(false);
    expect(screen).toContain("const grew = composerRepins(boxHeight.current, height, followingEnd.current);");
  });

  test("the screen goes through the landing: no animated scroll aimed at guessed heights, no 'at the end' before it", () => {
    const toEnd = screen.slice(
      screen.indexOf("const toEnd = useCallback("),
      screen.indexOf("}, [letGo, endLanding]);"),
    );
    expect(toEnd).toContain("readHoldRef.current = false;");
    expect(toEnd).toContain("endLanding.start();");
    expect(toEnd).not.toContain("setAtEnd(true)");
    expect(toEnd).not.toContain("scrollToEnd({ animated: true })");
    expect(screen).toMatch(/onContentSizeChange=\{onContentSize\}/);
    expect(screen).toMatch(
      /const onContentSize = useCallback\(\s*\(_w: number, h: number\) => \{\s*setContentHeight\(h\);\s*endLanding\.grew\(\);/,
    );
    expect(screen).toContain("endLanding.cancel();");
  });
});

describe("the rows the list redraws", () => {
  test("the same values keep the same object; a changed one makes a new one", () => {
    const fn = () => {};
    const first = keepRowData(null, { a: 1, b: "x", f: fn });
    expect(keepRowData(first, { a: 1, b: "x", f: fn })).toBe(first);
    const changed = keepRowData(first, { a: 2, b: "x", f: fn });
    expect(changed).not.toBe(first);
    expect(keepRowData(changed, { a: 2, b: "x" })).not.toBe(changed);
  });

  test("the list is handed the values rows show, never the render function, as what makes it redraw", () => {
    expect(screen).toContain("extraData={rowData}");
    expect(screen).not.toContain("extraData={renderItem}");
    expect(screen).toContain("const renderItem = useLatest(drawRow);");
  });
});

describe("older pages", () => {
  const page = 100;
  test("a short copy from the disk waits for the server's page; a short page read is the start", () => {
    expect(olderStep({ length: 50, served: false, page }, false)).toBe("wait");
    expect(olderStep({ length: 50, served: true, page }, false)).toBe("start");
    expect(olderStep({ length: 100, served: false, page }, false)).toBe("fetch");
    expect(olderStep({ length: 100, served: true, page }, true)).toBe("start");
    expect(atConversationStart({ length: 50, served: false, page }, false)).toBe(false);
    expect(atConversationStart({ length: 50, served: true, page }, false)).toBe(true);
    expect(atConversationStart({ length: 100, served: true, page }, true)).toBe(true);
  });

  test("30-message prefetched pages paginate seamlessly even after local deletions or snapshot reloads", () => {
    const prefetched = 30;
    // Full 30-message prefetched page allows scroll-up and is not at conversation start.
    expect(olderStep({ length: 30, served: true, page: prefetched, hasMore: true }, false)).toBe("fetch");
    expect(atConversationStart({ length: 30, served: true, page: prefetched, hasMore: true }, false)).toBe(false);
    // Deleting a message drops length to 29, yet hasMore keeps scroll-up enabled.
    expect(olderStep({ length: 29, served: true, page: prefetched, hasMore: true }, false)).toBe("fetch");
    expect(atConversationStart({ length: 29, served: true, page: prefetched, hasMore: true }, false)).toBe(false);
    // Short channel (< 30 messages) prefetched is immediately at conversation start.
    expect(olderStep({ length: 12, served: true, page: prefetched, hasMore: false }, false)).toBe("start");
    expect(atConversationStart({ length: 12, served: true, page: prefetched, hasMore: false }, false)).toBe(true);
    // Restored 30-message disk snapshot waits for server refetch instead of locking at conversation start.
    expect(olderStep({ length: 30, served: false, page, hasMore: false }, false)).toBe("wait");
    expect(atConversationStart({ length: 30, served: false, page, hasMore: false }, false)).toBe(false);
  });

  test("the screen asks the rule, never the page's length alone", () => {
    expect(screen).not.toMatch(/top\.data\.length < MESSAGES_PAGE/);
    expect(screen).toContain("olderStep(");
    expect(screen).toContain("messagesPageLimit(");
    expect(screen).toContain("messagesPageHasMore(");
  });
});

describe("opening a conversation", () => {
  const connection = (isOpen: boolean) => {
    const listeners = new Set<(id: string) => void>();
    return {
      isOpen,
      onSubscribed: (l: (id: string) => void) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
      confirm: (id: string) => {
        for (const l of listeners) l(id);
      },
    };
  };

  test("with the socket open, the active runs are asked for once, at the subscription's confirmation", async () => {
    const c = connection(true);
    let checks = 0;
    let caught = 0;
    const stop = watchActiveRuns(
      c,
      "c1",
      () => checks++,
      () => caught++,
      30,
    );
    expect(checks).toBe(0);
    c.confirm("other");
    c.confirm("c1");
    expect([checks, caught]).toEqual([1, 1]);
    await Bun.sleep(50);
    expect(checks).toBe(1);
    // A reconnect confirms again: asked again.
    c.confirm("c1");
    expect([checks, caught]).toEqual([2, 2]);
    stop();
    c.confirm("c1");
    expect(checks).toBe(2);
  });

  test("no confirmation in time (already subscribed under this screen), or no socket: it asks by itself", async () => {
    const c = connection(true);
    let checks = 0;
    const stop = watchActiveRuns(
      c,
      "c1",
      () => checks++,
      () => {},
      20,
    );
    await Bun.sleep(40);
    expect(checks).toBe(1);
    stop();
    let offline = 0;
    watchActiveRuns(
      connection(false),
      "c1",
      () => offline++,
      () => {},
    )();
    expect(offline).toBe(1);
    expect(SUBSCRIBED_WAIT_MS).toBeLessThanOrEqual(1500);
  });

  test("the chat asks through it, never on mount and again on the confirmation", () => {
    const flat = live.replace(/\s+/g, " ");
    expect(flat).toContain("const offSubscribed = watchActiveRuns(connection, channelId, check, () => {");
    expect(flat).not.toMatch(/check\(\); \/\/ The conversation's lists are read again/);
  });

  test("the read mark waits for the conversation's first read", () => {
    expect(screen).toMatch(
      /if \(peeking \|\| !focused \|\| !inFront \|\| !member \|\| !postedNow \|\| firstReadOn\) return;/,
    );
  });
});
