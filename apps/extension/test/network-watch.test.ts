import { expect, test } from "bun:test";
import { createNetworkWatch, SETTLE_MAX_MS, settlePlan } from "../src/network-watch";

/** The tab's own requests during an agent's action (docs/adr/doug-0079-person-browser.md). */

test("a request the page draws stays open until it finishes or fails", () => {
  const w = createNetworkWatch();
  w.event(1, "Network.requestWillBeSent", { requestId: "a", type: "Fetch" }, 100);
  w.event(1, "Network.requestWillBeSent", { requestId: "b", type: "XHR" }, 110);
  expect(w.pending(1, 0)).toBe(2);
  w.event(1, "Network.loadingFinished", { requestId: "a" }, 200);
  expect(w.pending(1, 0)).toBe(1);
  w.event(1, "Network.loadingFailed", { requestId: "b" }, 210);
  expect(w.pending(1, 0)).toBe(0);
});

test("pictures, fonts and styles never hold a step, and other tabs are apart", () => {
  const w = createNetworkWatch();
  for (const type of ["Image", "Font", "Stylesheet", "Media"])
    w.event(1, "Network.requestWillBeSent", { requestId: type, type }, 100);
  w.event(2, "Network.requestWillBeSent", { requestId: "x", type: "Fetch" }, 100);
  expect(w.pending(1, 0)).toBe(0);
  expect(w.pending(2, 0)).toBe(1);
  w.forget(2);
  expect(w.pending(2, 0)).toBe(0);
});

test("a request opened long before the action (a long poll) is left out; a redirect stays one request", () => {
  const w = createNetworkWatch();
  w.event(1, "Network.requestWillBeSent", { requestId: "poll", type: "XHR" }, 100);
  w.event(1, "Network.requestWillBeSent", { requestId: "nav", type: "Document" }, 5000);
  w.event(1, "Network.requestWillBeSent", { requestId: "nav", type: "Document" }, 5100);
  expect(w.pending(1, 4000)).toBe(1);
  w.event(1, "Network.loadingFinished", { requestId: "nav" }, 5200);
  expect(w.pending(1, 4000)).toBe(0);
  w.event(1, "Page.frameNavigated", { requestId: "zzz" }, 5300);
  w.event(1, "Network.requestWillBeSent", null, 5300);
  expect(w.pending(1, 0)).toBe(1);
});

test("a fill, a hover or a scroll skips the load wait; a click gets its 400 ms", () => {
  expect(settlePlan("fill")).toEqual({ lateMs: 0, load: false });
  expect(settlePlan("hover")).toEqual({ lateMs: 0, load: false });
  expect(settlePlan("scroll")).toEqual({ lateMs: 0, load: false });
  expect(settlePlan("click")).toEqual({ lateMs: 400, load: true });
  expect(settlePlan("press")).toEqual({ lateMs: 400, load: true });
  expect(settlePlan("open")).toEqual({ lateMs: 0, load: true });
  expect(SETTLE_MAX_MS).toBe(2000);
});
