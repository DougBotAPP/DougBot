import { describe, expect, it } from "bun:test";
import { describeAttachError } from "../src/background/debugger-hub";
import { selectExpiredTabs, type TrackedTab, wasClaimedByUser } from "../src/background/tab-cleanup";
import { serialQueue } from "../src/serial";

describe("serialQueue", () => {
  it("runs tasks strictly in order and recovers after a rejected task", async () => {
    const enqueue = serialQueue();
    const order: string[] = [];

    const first = enqueue(async () => {
      await new Promise((r) => setTimeout(r, 10));
      order.push("first");
      return 1;
    });
    const failing = enqueue(async () => {
      order.push("failing");
      throw new Error("boom");
    });
    const third = enqueue(async () => {
      order.push("third");
      return 3;
    });

    expect(await first).toBe(1);
    await expect(failing).rejects.toThrow("boom");
    expect(await third).toBe(3);
    expect(order).toEqual(["first", "failing", "third"]);
  });
});

describe("selectExpiredTabs", () => {
  const now = 1_000_000;
  const entries: TrackedTab[] = [
    { tabId: 1, lastUsedAt: now - 35 * 60_000, groupId: 10, mutedByUs: true },
    { tabId: 2, lastUsedAt: now - 5 * 60_000, groupId: 10, mutedByUs: true },
    { tabId: 3, lastUsedAt: now - 40 * 60_000, groupId: 10, mutedByUs: false },
  ];

  it("closes only idle non-busy tabs past the threshold", () => {
    expect(selectExpiredTabs(entries, 30, now, new Set([3]))).toEqual([1]);
    expect(selectExpiredTabs(entries, 30, now, new Set())).toEqual([1, 3]);
  });

  it("returns nothing when idle close is disabled (0)", () => {
    expect(selectExpiredTabs(entries, 0, now, new Set())).toEqual([]);
  });
});

describe("wasClaimedByUser", () => {
  const NONE = -1;
  const entry: TrackedTab = { tabId: 10, lastUsedAt: 100, groupId: 5, mutedByUs: true };

  it("detects when the user pins a tab or moves it out of the agent group", () => {
    expect(wasClaimedByUser(entry, { pinned: true }, NONE)).toBe(true);
    expect(wasClaimedByUser(entry, { groupId: NONE }, NONE)).toBe(true);
    expect(wasClaimedByUser(entry, { groupId: 9 }, NONE)).toBe(true);
    expect(wasClaimedByUser(entry, { groupId: 5 }, NONE)).toBe(false);
    expect(wasClaimedByUser(entry, { pinned: false }, NONE)).toBe(false);
  });

  it("does not treat ungrouped tabs moving groups as claimed unless pinned", () => {
    const ungrouped: TrackedTab = { tabId: 11, lastUsedAt: 100, groupId: NONE, mutedByUs: false };
    expect(wasClaimedByUser(ungrouped, { groupId: 5 }, NONE)).toBe(false);
    expect(wasClaimedByUser(ungrouped, { pinned: true }, NONE)).toBe(true);
  });
});

describe("describeAttachError", () => {
  it("maps Chrome restricted URLs and DevTools conflicts into actionable messages", () => {
    expect(describeAttachError(new Error("Another debugger is already attached to the tab"))).toContain("DevTools");
    expect(describeAttachError(new Error("Cannot access"), "chrome://settings")).toContain("internal pages");
    expect(describeAttachError(new Error("Cannot access"), "https://chromewebstore.google.com/detail/xyz")).toContain(
      "Chrome Web Store",
    );
    expect(describeAttachError(new Error("Cannot access"), "file:///tmp/index.html")).toContain("file URLs");
  });
});
