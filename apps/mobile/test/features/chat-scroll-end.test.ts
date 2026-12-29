import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { exhaust, product } from "@dougbot/ui/testing/property";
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
} from "../../src/features/chat/scroll-end";

const screen = readFileSync(new URL("../../src/features/chat/ChatScreen.tsx", import.meta.url), "utf8");
const live = readFileSync(new URL("../../src/features/chat/live.ts", import.meta.url), "utf8");

function metrics(distanceFromEnd: number, guessed = false): EndMetrics {
  return {
    distanceFromEnd,
    scrollLength: 700,
    end: 0,
    data: [{ key: "a" }, { key: "b" }],
    sizes: new Map(guessed ? [] : [["b", 100]]),
  };
}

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
      m = { ...m, distanceFromEnd: 0, end: m.data.length - 1 };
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
    expect(animatesToEnd(metrics(300))).toBe(true);
    expect(animatesToEnd(metrics(JUMP_SCREENS * 700 + 1))).toBe(false);
    expect(animatesToEnd(metrics(300, true))).toBe(false);
  });

  test("rows measured on the way take the list back to the end until it rests there: one tap is enough", () => {
    const list = tallList(metrics(5000, true));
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
    let m: EndMetrics = metrics(400);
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
    const list = tallList(metrics(5000, true));
    list.landing.start();
    list.landing.cancel();
    list.runFrame();
    expect(list.scrolls).toEqual([]);
    const again = tallList(metrics(5000, true));
    again.landing.start();
    again.runFrame();
    again.landing.cancel();
    again.measure();
    expect(again.scrolls).toEqual([false]);
    expect(again.landing.landing()).toBe(false);
  });

  test("a second tap starts its own trip: the first one's frame does nothing", () => {
    const list = tallList(metrics(5000, true));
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
    expect(animatesToEnd({ ...metrics(300), data: [{ key: "a" }, { key: "b" }, { key: "c" }], end: 1, sizes })).toBe(
      false,
    );
    expect(animatesToEnd({ ...metrics(300), sizes })).toBe(true);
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

  test("the screen asks the rule, never the page's length alone", () => {
    expect(screen).not.toMatch(/top\.data\.length < MESSAGES_PAGE/);
    expect(screen).toContain("olderStep(");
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

test("baf9b4d769: identical row data requires the same own keys, including undefined values", () => {
  const keys = ["a", "b", "constructor", "__proto__"];
  exhaust(product(keys, keys, [undefined, false, NaN, 0, -0], [undefined, false, NaN, 0, -0]), ([a, b, x, y]) => {
    const before = { [a]: x };
    const after = { [b]: y };
    expect(keepRowData(before, after)).toBe(a === b && Object.is(x, y) ? before : after);
  });
});

test("c1dcc2b297, f180650bf6: only a following conversation repins on first measure or dock growth", () => {
  const heights = [0, 0.25, 44, 44.5, 44.51, 96, 320];
  exhaust(product(heights, heights, [true, false]), ([old, next, following]) => {
    const grew = old === 0 ? next > 0 : next - old > 0.5;
    expect(composerRepins(old, next, following)).toBe(following && grew);
  });
});

test("baf9b4d769: a landing only visits the unrendered suffix on a nearby trip, stopping at its first unknown height", () => {
  const keys = ["a", "b", "c", "d", "e"];
  const masks = Array.from({ length: 1 << keys.length }, (_, i) => i);
  exhaust(product(masks, [-1, 0, 1, 2, 3, 4, 5], [0, 24, 25, 1400, 1401, 12000]), ([mask, end, distance]) => {
    const sizes = new Map(keys.flatMap((k, i) => (mask & (1 << i) ? [[k, 40] as const] : [])));
    const tail = keys.slice(end + 1);
    const missing = tail.findIndex((k) => !sizes.has(k));
    const visited: string[] = [];
    const data = keys.map((key) => ({
      get key() {
        visited.push(key);
        return key;
      },
    }));
    const m = { ...metrics(distance), end, sizes, data };
    const moves: boolean[] = [];
    let landed = 0;
    const landing = createEndLanding({
      metrics: () => m,
      frame: (fn) => fn(),
      now: () => 0,
      scrollToEnd: (animated) => {
        moves.push(animated);
        m.distanceFromEnd = 0;
      },
      landed: () => landed++,
    });
    landing.start();
    landing.scrolled();
    m.distanceFromEnd = 80;
    landing.grew();
    const near = distance > 24 && distance <= 1400;
    expect(moves).toEqual(distance <= 24 ? [false] : [near && missing === -1, false]);
    expect(landed).toBe(1);
    expect(visited).toEqual(near ? tail.slice(0, missing === -1 ? tail.length : missing + 1) : []);
  });
});
