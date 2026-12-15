import { describe, expect, test } from "bun:test";
import {
  createDwellClock,
  dwellSeconds,
  newRespondentId,
  nextScrollStep,
  SCROLL_FEED_PIECE_AT,
  SCROLL_FEED_POSTS,
  scrollFeedOrder,
  scrollTestErrorKey,
  scrollTestHeadline,
  scrollTestMediaOf,
  shareOf,
} from "../src/scroll-tests/logic";

describe("scroll tests (docs/adr/doug-0191-scroll-test.md)", () => {
  test("only pictures and videos go in a feed, never an SVG", () => {
    expect(scrollTestMediaOf("image/jpeg")).toBe("image");
    expect(scrollTestMediaOf("image/png; charset=binary")).toBe("image");
    expect(scrollTestMediaOf("video/mp4")).toBe("video");
    expect(scrollTestMediaOf("image/svg+xml")).toBeNull();
    expect(scrollTestMediaOf("application/pdf")).toBeNull();
    expect(scrollTestMediaOf(null)).toBeNull();
  });

  test("the feed holds every plain post once and the piece at its place", () => {
    const order = scrollFeedOrder();
    expect(order).toHaveLength(SCROLL_FEED_POSTS + 1);
    expect(order[SCROLL_FEED_PIECE_AT]).toBe("piece");
    expect(order.filter((i) => i !== "piece").sort()).toEqual([...Array(SCROLL_FEED_POSTS).keys()]);
  });

  test("the steps go in order and stop at the end", () => {
    expect(nextScrollStep("intro")).toBe("feed");
    expect(nextScrollStep("feed")).toBe("recall");
    expect(nextScrollStep("understood")).toBe("done");
    expect(nextScrollStep("done")).toBe("done");
  });

  test("the dwell clock adds up every time the piece was on screen, and the time it still is", () => {
    const clock = createDwellClock();
    clock.show(100);
    clock.show(150); // A second show while on screen changes nothing.
    clock.hide(600);
    clock.hide(700); // A second hide neither.
    expect(clock.total(1000)).toBe(500);
    clock.show(2000);
    expect(clock.total(2250)).toBe(750);
    clock.hide(2500);
    expect(clock.total(9000)).toBe(1000);
  });

  test("a respondent id is long enough and in the server's alphabet", () => {
    const id = newRespondentId();
    expect(id).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    expect(newRespondentId()).not.toBe(id);
  });

  test("headline shares come only from the answers, none while nobody answered", () => {
    const none = scrollTestHeadline({
      answers: 0,
      seen: { yes: 0, no: 0, unsure: 0 },
      recalled: 0,
      understood: 0,
      medianDwellMs: null,
      dwellMeasured: 0,
    });
    expect(none).toEqual({ answers: 0, recalled: null, seen: null, understood: null, medianDwellMs: null });
    const some = scrollTestHeadline({
      answers: 3,
      seen: { yes: 2, no: 1, unsure: 0 },
      recalled: 1,
      understood: 3,
      medianDwellMs: 1500,
      dwellMeasured: 3,
    });
    expect(some).toEqual({ answers: 3, recalled: 33, seen: 67, understood: 100, medianDwellMs: 1500 });
    expect(shareOf(1, 0)).toBeNull();
  });

  test("dwell reads in seconds, one decimal under ten", () => {
    expect(dwellSeconds(1234)).toBe("1.2");
    expect(dwellSeconds(12_600)).toBe("13");
  });

  test("errors read by the server's code", () => {
    expect(scrollTestErrorKey("scroll_test.not_media", "failed")).toBe("scrollTest.errors.notMedia");
    expect(scrollTestErrorKey("scroll_test.too_many", "failed")).toBe("scrollTest.errors.tooMany");
    expect(scrollTestErrorKey("network", "revokeFailed")).toBe("scrollTest.errors.revokeFailed");
  });
});
