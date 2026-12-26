import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applyToolbarBadge, type BadgeState, resetToolbarBadgeCache } from "../src/background/notices";

const originalChrome = (globalThis as { chrome?: unknown }).chrome;

interface ActionCall {
  method: "setBadgeBackgroundColor" | "setBadgeTextColor" | "setBadgeText" | "setTitle";
  arg: Record<string, string>;
}

function installActionMock(opts?: {
  onCall?: (method: ActionCall["method"], arg: Record<string, string>) => Promise<void> | void;
}) {
  const calls: ActionCall[] = [];
  const record = (method: ActionCall["method"]) => (arg: Record<string, string>) => {
    calls.push({ method, arg });
    const res = opts?.onCall?.(method, arg);
    return res instanceof Promise ? res : Promise.resolve();
  };

  (globalThis as { chrome?: unknown }).chrome = {
    i18n: {
      getMessage: (key: string, sub?: string | string[]) =>
        sub ? `${key}:${Array.isArray(sub) ? sub.join("|") : sub}` : key,
    },
    action: {
      setBadgeBackgroundColor: record("setBadgeBackgroundColor"),
      setBadgeTextColor: record("setBadgeTextColor"),
      setBadgeText: record("setBadgeText"),
      setTitle: record("setTitle"),
    },
  };
  return calls;
}

const idleState = (overrides: Partial<BadgeState> = {}): BadgeState => ({
  agentAllowed: false,
  workingAgent: null,
  waitingApproval: null,
  annotating: null,
  ...overrides,
});

beforeEach(() => {
  resetToolbarBadgeCache();
});

afterEach(() => {
  resetToolbarBadgeCache();
  if (originalChrome === undefined) {
    delete (globalThis as { chrome?: unknown }).chrome;
  } else {
    (globalThis as { chrome?: unknown }).chrome = originalChrome;
  }
});

describe("applyToolbarBadge", () => {
  it("memoizes repeated identical states and skips redundant Chrome IPCs", async () => {
    const calls = installActionMock();
    const waiting = idleState({
      agentAllowed: true,
      waitingApproval: { agentName: "Doug", label: "click submit", tabId: 1 },
    });

    await applyToolbarBadge(waiting);
    expect(calls).toEqual([
      { method: "setBadgeBackgroundColor", arg: { color: "#2563eb" } },
      { method: "setBadgeTextColor", arg: { color: "#ffffff" } },
      { method: "setBadgeText", arg: { text: "WAIT" } },
      { method: "setTitle", arg: { title: "badgeWaiting:Doug|click submit" } },
    ]);

    calls.length = 0;
    await applyToolbarBadge(waiting);
    await applyToolbarBadge({
      ...waiting,
      waitingApproval: { agentName: "Doug", label: "click submit", tabId: 2 },
    });
    expect(calls).toEqual([]);

    resetToolbarBadgeCache();
    await applyToolbarBadge(waiting);
    expect(calls).toHaveLength(4);
  });

  it("dispatches only changed fields in parallel across state transitions", async () => {
    const pending: Array<() => void> = [];
    const calls = installActionMock({
      onCall: () =>
        new Promise<void>((resolve) => {
          pending.push(resolve);
        }),
    });

    // Initial waiting state: all 4 IPCs should be in flight simultaneously before any resolves.
    const first = applyToolbarBadge(idleState({ waitingApproval: { agentName: "Doug", label: "open tab", tabId: 1 } }));
    expect(pending).toHaveLength(4);
    for (const resolve of pending.splice(0)) resolve();
    await first;
    calls.length = 0;

    // Same waiting state with new label: only title changes.
    const second = applyToolbarBadge(
      idleState({ waitingApproval: { agentName: "Doug", label: "fill form", tabId: 1 } }),
    );
    expect(pending).toHaveLength(1);
    for (const resolve of pending.splice(0)) resolve();
    await second;
    expect(calls).toEqual([{ method: "setTitle", arg: { title: "badgeWaiting:Doug|fill form" } }]);
    calls.length = 0;

    // Transition to annotating (count 0 -> PIN): bg, text, title change; fg (#ffffff) is unchanged.
    const third = applyToolbarBadge(idleState({ annotating: { tabId: 1, count: 0 } }));
    expect(pending).toHaveLength(3);
    for (const resolve of pending.splice(0)) resolve();
    await third;
    expect(calls).toEqual([
      { method: "setBadgeBackgroundColor", arg: { color: "#e04f33" } },
      { method: "setBadgeText", arg: { text: "PIN" } },
      { method: "setTitle", arg: { title: "badgeAnnotating" } },
    ]);
    calls.length = 0;

    // Annotating count increment: only badge text changes.
    const fourth = applyToolbarBadge(idleState({ annotating: { tabId: 1, count: 3 } }));
    expect(pending).toHaveLength(1);
    for (const resolve of pending.splice(0)) resolve();
    await fourth;
    expect(calls).toEqual([{ method: "setBadgeText", arg: { text: "3" } }]);
    calls.length = 0;

    // Transition to workingAgent: text clears and title changes (colors untouched).
    const fifth = applyToolbarBadge(idleState({ agentAllowed: true, workingAgent: "Ana" }));
    expect(pending).toHaveLength(2);
    for (const resolve of pending.splice(0)) resolve();
    await fifth;
    expect(calls).toEqual([
      { method: "setBadgeText", arg: { text: "" } },
      { method: "setTitle", arg: { title: "agentWorking:Ana" } },
    ]);
    calls.length = 0;

    // Transition working -> allowed -> idle: only title changes each time.
    const sixth = applyToolbarBadge(idleState({ agentAllowed: true }));
    expect(pending).toHaveLength(1);
    for (const resolve of pending.splice(0)) resolve();
    await sixth;
    expect(calls).toEqual([{ method: "setTitle", arg: { title: "agentAllowed" } }]);
    calls.length = 0;

    const seventh = applyToolbarBadge(idleState());
    expect(pending).toHaveLength(1);
    for (const resolve of pending.splice(0)) resolve();
    await seventh;
    expect(calls).toEqual([{ method: "setTitle", arg: { title: "actionTitle" } }]);
    calls.length = 0;

    // Returning to annotating: bg (#e04f33) and fg (#ffffff) are still active in Chrome, so only text & title update.
    const eighth = applyToolbarBadge(idleState({ annotating: { tabId: 1, count: 1 } }));
    expect(pending).toHaveLength(2);
    for (const resolve of pending.splice(0)) resolve();
    await eighth;
    expect(calls).toEqual([
      { method: "setBadgeText", arg: { text: "1" } },
      { method: "setTitle", arg: { title: "badgeAnnotating" } },
    ]);
  });

  it("resets the cached snapshot when a Chrome action call fails so the next sync retries", async () => {
    let failText = true;
    const calls = installActionMock({
      onCall: (method) => {
        if (method === "setBadgeText" && failText) {
          return Promise.reject(new Error("transient ipc error"));
        }
        return Promise.resolve();
      },
    });

    const waiting = idleState({ waitingApproval: { agentName: "Doug", label: "confirm", tabId: 1 } });
    await applyToolbarBadge(waiting);
    expect(calls).toHaveLength(4);

    // Because setBadgeText failed, the snapshot was invalidated and the identical state retries cleanly.
    calls.length = 0;
    failText = false;
    await applyToolbarBadge(waiting);
    expect(calls).toHaveLength(4);

    // Once succeeded, repeating the same state is memoized again.
    calls.length = 0;
    await applyToolbarBadge(waiting);
    expect(calls).toEqual([]);
  });

  it("recovers cleanly when a Chrome action call throws synchronously", async () => {
    let throwSync = true;
    const calls = installActionMock({
      onCall: (method) => {
        if (method === "setTitle" && throwSync) {
          throw new Error("chrome.action unavailable");
        }
        return Promise.resolve();
      },
    });

    const state = idleState({ agentAllowed: true });
    await applyToolbarBadge(state);
    expect(calls).toHaveLength(2);

    calls.length = 0;
    throwSync = false;
    await applyToolbarBadge(state);
    expect(calls).toHaveLength(2);

    calls.length = 0;
    await applyToolbarBadge(state);
    expect(calls).toEqual([]);
  });
});
