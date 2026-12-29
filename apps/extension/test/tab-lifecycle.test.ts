import { describe, expect, it } from "bun:test";
import { describeAttachError } from "../src/background/debugger-hub";
import {
  closeAllAgentTabs,
  selectExpiredTabs,
  syncMuteSetting,
  type TrackedTab,
  trackAgentTab,
  wasClaimedByUser,
} from "../src/background/tab-cleanup";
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

describe("tab-cleanup batched and concurrent chrome IPC", () => {
  it("batches chrome.tabs.remove and falls back to per-tab allSettled when a stale tab fails", async () => {
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    const liveTabs = new Map<number, { id: number; windowId: number; mutedInfo: { muted: boolean } }>();
    const storage: Record<string, unknown> = {};
    const removeCalls: Array<number | number[]> = [];
    let failBatch = false;
    (globalThis as Record<string, unknown>).chrome = {
      tabGroups: { TAB_GROUP_ID_NONE: -1 },
      storage: {
        local: {
          async get(k: string) {
            return { [k]: storage[k] };
          },
          async set(obj: Record<string, unknown>) {
            Object.assign(storage, obj);
          },
        },
      },
      windows: {
        async getAll() {
          return [{ id: 1, tabs: [{ id: 999 }] }];
        },
      },
      tabs: {
        async get(id: number) {
          const t = liveTabs.get(id);
          if (!t) throw new Error("missing");
          return t;
        },
        async update(id: number, patch: { muted?: boolean }) {
          const t = liveTabs.get(id);
          if (t && patch.muted !== undefined) t.mutedInfo.muted = patch.muted;
          return t;
        },
        async remove(ids: number | number[]) {
          removeCalls.push(ids);
          if (Array.isArray(ids)) {
            if (failBatch) throw new Error("stale tab in batch");
            for (const id of ids) liveTabs.delete(id);
            return;
          }
          if (!liveTabs.has(ids)) throw new Error("already gone");
          liveTabs.delete(ids);
        },
        async create() {
          return { id: 1000 };
        },
      },
    };
    try {
      for (const id of [10, 11, 12]) {
        liveTabs.set(id, { id, windowId: 1, mutedInfo: { muted: false } });
        await trackAgentTab(id);
      }
      await syncMuteSetting(false);
      expect(liveTabs.get(10)?.mutedInfo.muted).toBe(false);
      expect(await closeAllAgentTabs()).toBe(3);
      expect(removeCalls).toEqual([[10, 11, 12]]);

      removeCalls.length = 0;
      failBatch = true;
      for (const id of [20, 21, 22]) {
        liveTabs.set(id, { id, windowId: 1, mutedInfo: { muted: true } });
        await trackAgentTab(id);
      }
      liveTabs.delete(21); // simulate user closing tab 21 before sweep
      expect(await closeAllAgentTabs()).toBe(2);
      expect(removeCalls[0]).toEqual([20, 21, 22]);
      expect(liveTabs.size).toBe(0);
    } finally {
      (globalThis as Record<string, unknown>).chrome = prevChrome;
    }
  });
});
