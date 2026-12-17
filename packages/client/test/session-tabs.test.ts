import { describe, expect, test } from "bun:test";
import { withCurrent } from "../src/conversation/hooks";
import { type ConversationSession, latestOfChains } from "../src/conversation/types";
import {
  closeSessionTab,
  FIRST_SESSION_KEY,
  latestOfTab,
  MAX_OPEN_TABS,
  openSessionTab,
  reopenedLocally,
  resolveSessionTabs,
  sessionRootKey,
} from "../src/lib/session-tabs";

/** A conversation's sessions as tabs (docs/adr/doug-0056-conversation-sessions.md, addendum 2026-12-10). */

const EPOCH = "1970-01-01T00:00:00.000Z";
const at = (minute: number) => new Date(Date.UTC(2026, 11, 10, 12, minute)).toISOString();

const session = (over: Partial<ConversationSession> & { id: string | null }): ConversationSession => ({
  startedAt: at(0),
  endedAt: null,
  current: false,
  title: null,
  messages: 1,
  spans: [],
  heldRunIds: [],
  continuesId: null,
  ...over,
});

/** The first conversation (A), "+" (B), back to A (A1), "+" again (C, empty and current). */
function conversation() {
  const first = session({ id: null, startedAt: at(0), endedAt: at(10), title: "Relatório", messages: 4 });
  const b = session({ id: "b", startedAt: at(10), endedAt: at(20), title: "Outro assunto", messages: 2 });
  const a1 = session({
    id: "a1",
    startedAt: at(20),
    endedAt: at(30),
    spans: [{ from: EPOCH, until: at(10) }],
    messages: 0,
    title: "Relatório",
  });
  const c = session({ id: "c", startedAt: at(30), current: true, messages: 0 });
  return { first, b, a1, c, list: [c, a1, b, first] };
}

describe("sessionRootKey", () => {
  test("a chain keeps its root's key, the first session's is `first`", () => {
    const { first, b, a1, c, list } = conversation();
    expect(sessionRootKey(first, list)).toBe(FIRST_SESSION_KEY);
    expect(sessionRootKey(a1, list)).toBe(FIRST_SESSION_KEY);
    expect(sessionRootKey(b, list)).toBe("b");
    expect(sessionRootKey(c, list)).toBe("c");
    const b1 = session({ id: "b1", continuesId: "b", spans: [{ from: at(10), until: at(20) }] });
    const b2 = session({ id: "b2", continuesId: "b1", spans: [{ from: at(10), until: at(20) }] });
    expect(sessionRootKey(b2, [...list, b1, b2])).toBe("b");
  });

  test("a chain whose root rolled off the list is named by the id it points at; a loop ends", () => {
    const orphan = session({ id: "x2", continuesId: "x1" });
    expect(sessionRootKey(orphan, [orphan])).toBe("x1");
    const loopA = session({ id: "la", continuesId: "lb" });
    const loopB = session({ id: "lb", continuesId: "la" });
    expect(["la", "lb"]).toContain(sessionRootKey(loopA, [loopA, loopB]));
  });

  test("a chain from the first session is `first` even with a middle row past the list's end", () => {
    const deep = session({ id: "a9", continuesId: "a8", spans: [{ from: EPOCH, until: at(10) }] });
    expect(sessionRootKey(deep, [deep])).toBe(FIRST_SESSION_KEY);
  });
});

describe("latestOfChains", () => {
  test("`first` is gone on even when the session that reopened it also continues an id", () => {
    const first = session({ id: null });
    const a2 = session({ id: "a2", continuesId: "a1", spans: [{ from: EPOCH, until: at(10) }], current: true });
    expect(latestOfChains([a2, first]).map((s) => s.id)).toEqual(["a2"]);
  });
});

describe("resolveSessionTabs", () => {
  test("a conversation that never had a boundary has one tab", () => {
    const tabs = resolveSessionTabs({ sessions: [], storedKeys: ["b", "c"] });
    expect(tabs.tabs).toEqual([{ rootKey: FIRST_SESSION_KEY, session: null, current: true, isEmpty: false }]);
    expect(tabs.closed).toEqual([]);
    expect(tabs.openKeys).toEqual([FIRST_SESSION_KEY]);
    expect(tabs.currentRoot).toBe(FIRST_SESSION_KEY);
  });

  test("with nothing kept, the current tab alone, the rest in ⌄ newest first", () => {
    const { list } = conversation();
    const tabs = resolveSessionTabs({ sessions: list, storedKeys: null });
    expect(tabs.openKeys).toEqual(["c"]);
    expect(tabs.tabs[0]).toMatchObject({ rootKey: "c", current: true, isEmpty: true });
    expect(tabs.closed.map((s) => s.id)).toEqual(["a1", "b"]);
  });

  test("the kept order stays; the current one shows as current without moving", () => {
    const { list } = conversation();
    const tabs = resolveSessionTabs({ sessions: list, storedKeys: [FIRST_SESSION_KEY, "b", "c"] });
    expect(tabs.tabs.map((t) => t.rootKey)).toEqual([FIRST_SESSION_KEY, "b", "c"]);
    expect(tabs.tabs.map((t) => t.current)).toEqual([false, false, true]);
    // The first tab is the chain's latest session, the one to reopen.
    expect(tabs.tabs[0]?.session?.id).toBe("a1");
    expect(tabs.closed).toEqual([]);
  });

  test("switching tabs (a reopening) keeps the order and makes no duplicate", () => {
    const { list, c } = conversation();
    const b1 = session({
      id: "b1",
      startedAt: at(40),
      current: true,
      continuesId: "b",
      spans: [{ from: at(10), until: at(20) }],
      messages: 0,
    });
    const after = withCurrent(b1)(list) ?? [];
    const tabs = resolveSessionTabs({ sessions: after, storedKeys: [FIRST_SESSION_KEY, "b", "c"] });
    expect(tabs.tabs.map((t) => t.rootKey)).toEqual([FIRST_SESSION_KEY, "b", "c"]);
    expect(tabs.currentRoot).toBe("b");
    expect(tabs.tabs[1]?.session?.id).toBe("b1");
    // The empty "+" tab peeked away from stays open.
    expect(tabs.tabs[2]).toMatchObject({ rootKey: "c", current: false, isEmpty: true });
    expect(tabs.tabs[2]?.session?.endedAt).toBe(b1.startedAt);
    expect(after.filter((s) => s.id === c.id)).toHaveLength(1);
  });

  test("a new current tab (a '+', another device) goes at the end; tabs gone from the server leave", () => {
    const { list } = conversation();
    const tabs = resolveSessionTabs({ sessions: list, storedKeys: ["gone", FIRST_SESSION_KEY, FIRST_SESSION_KEY] });
    expect(tabs.openKeys).toEqual([FIRST_SESSION_KEY, "c"]);
    expect(tabs.closed.map((s) => s.id)).toEqual(["b"]);
  });

  test("a closed empty session is no place to go back to", () => {
    const { list } = conversation();
    const d = session({ id: "d", startedAt: at(40), current: true, messages: 1 });
    const later = withCurrent(d)(list) ?? [];
    const tabs = resolveSessionTabs({ sessions: later, storedKeys: [FIRST_SESSION_KEY, "d"] });
    expect(tabs.closed.map((s) => s.id)).toEqual(["b"]);
  });

  test("a current tab being closed is not put back while the switch is on its way", () => {
    const { list } = conversation();
    const tabs = resolveSessionTabs({ sessions: list, storedKeys: [FIRST_SESSION_KEY, "b"], closing: "c" });
    expect(tabs.openKeys).toEqual([FIRST_SESSION_KEY, "b"]);
    expect(tabs.closed.map((s) => s.id)).toEqual([]);
  });

  test("past the cap the oldest tabs not in front close", () => {
    const many = Array.from({ length: MAX_OPEN_TABS + 3 }, (_, i) =>
      session({ id: `s${i}`, startedAt: at(i), current: i === 0, title: `Sessão ${i}` }),
    );
    const keys = many.map((s) => s.id ?? "");
    const tabs = resolveSessionTabs({ sessions: many, storedKeys: keys });
    expect(tabs.openKeys).toHaveLength(MAX_OPEN_TABS);
    // The current one (the oldest of all) stays; s1…s3 close.
    expect(tabs.openKeys[0]).toBe("s0");
    expect(tabs.openKeys).not.toContain("s1");
    expect(tabs.openKeys).not.toContain("s3");
    expect(tabs.closed.map((s) => s.id)).toEqual(["s3", "s2", "s1"]);
  });

  test("an older session reopened twice keeps both branches with stable keys", () => {
    const first = session({ id: null, startedAt: at(0), endedAt: at(10) });
    const x = session({ id: "x", startedAt: at(10), endedAt: at(20) });
    const x1 = session({
      id: "x1",
      startedAt: at(20),
      endedAt: at(30),
      continuesId: "x",
      spans: [{ from: at(10), until: at(20) }],
    });
    const x2 = session({
      id: "x2",
      startedAt: at(30),
      current: true,
      continuesId: "x",
      spans: [{ from: at(10), until: at(20) }],
    });
    const list = [x2, x1, x, first];
    expect(sessionRootKey(x1, list)).toBe("x");
    expect(sessionRootKey(x2, list)).toBe("x2");
    const tabs = resolveSessionTabs({ sessions: list, storedKeys: ["x"] });
    expect(tabs.openKeys).toEqual(["x", "x2"]);
    expect(tabs.tabs.map((t) => [t.rootKey, t.session?.id, t.current])).toEqual([
      ["x", "x1", false],
      ["x2", "x2", true],
    ]);
    // Continuing the forked branch keeps its own stable key without colliding with `x`.
    const x2b = session({
      id: "x2b",
      startedAt: at(40),
      current: true,
      continuesId: "x2",
      spans: [
        { from: at(10), until: at(20) },
        { from: at(30), until: at(40) },
      ],
    });
    const after = withCurrent(x2b)(list) ?? [];
    expect(sessionRootKey(x2b, after)).toBe("x2");
    expect(sessionRootKey(x1, after)).toBe("x");
  });

  test("two independent continuations of `first` (4 intervals vs 1 interval) stay separate and accessible", () => {
    const first = session({ id: null, startedAt: at(0), endedAt: at(10), title: "Conversa inicial", messages: 3 });
    const other = session({ id: "other", startedAt: at(10), endedAt: at(15), title: "Outro assunto", messages: 1 });
    // Continuation A: reopened from `first`, carried through 4 intervals including the user's request.
    const a1 = session({
      id: "a1",
      startedAt: at(15),
      endedAt: at(20),
      continuesId: null,
      spans: [{ from: EPOCH, until: at(10) }],
      title: "Pedido importante A",
      messages: 2,
    });
    const a2 = session({
      id: "a2",
      startedAt: at(25),
      endedAt: at(30),
      continuesId: "a1",
      spans: [
        { from: EPOCH, until: at(10) },
        { from: at(15), until: at(20) },
      ],
      title: "Pedido importante A",
      messages: 2,
    });
    const a3 = session({
      id: "a3",
      startedAt: at(35),
      endedAt: at(40),
      continuesId: "a2",
      spans: [
        { from: EPOCH, until: at(10) },
        { from: at(15), until: at(20) },
        { from: at(25), until: at(30) },
      ],
      title: "Pedido importante A",
      messages: 2,
    });
    const a4 = session({
      id: "a4",
      startedAt: at(45),
      endedAt: at(50),
      continuesId: "a3",
      spans: [
        { from: EPOCH, until: at(10) },
        { from: at(15), until: at(20) },
        { from: at(25), until: at(30) },
        { from: at(35), until: at(40) },
      ],
      title: "Pedido importante A",
      messages: 1,
    });
    // Continuation B: reopened again directly from `first`, only 1 interval, without A's request.
    const b1 = session({
      id: "b1",
      startedAt: at(55),
      endedAt: null,
      current: true,
      continuesId: null,
      spans: [{ from: EPOCH, until: at(10) }],
      title: "Conversa inicial",
      messages: 0,
    });
    const list = [b1, a4, a3, a2, a1, other, first];

    expect(sessionRootKey(a4, list)).toBe(FIRST_SESSION_KEY);
    expect(sessionRootKey(b1, list)).toBe("b1");
    expect(latestOfTab(list, FIRST_SESSION_KEY)).toBe(a4);
    expect(latestOfTab(list, "b1")).toBe(b1);

    // With existing open tabs, Continuation A stays on `first` and Continuation B opens as its own tab.
    const withStored = resolveSessionTabs({ sessions: list, storedKeys: [FIRST_SESSION_KEY, "other"] });
    expect(withStored.openKeys).toEqual([FIRST_SESSION_KEY, "other", "b1"]);
    expect(withStored.currentRoot).toBe("b1");
    expect(withStored.tabs.find((t) => t.rootKey === FIRST_SESSION_KEY)?.session).toBe(a4);
    expect(withStored.tabs.find((t) => t.rootKey === "b1")?.session).toBe(b1);
    expect(withStored.closed).toEqual([]);

    // Without stored keys, Continuation A is still accessible in "Outras sessões", never hidden behind B.
    const freshDevice = resolveSessionTabs({ sessions: list, storedKeys: null });
    expect(freshDevice.openKeys).toEqual(["b1"]);
    expect(freshDevice.closed.map((s) => s.id)).toEqual(["a4", "other"]);

    // Switching to Continuation A locally and then on the server preserves A's spans and both tabs' keys.
    const shownA = reopenedLocally(list, a4, at(60));
    expect(shownA.id).toBe(`pending:${FIRST_SESSION_KEY}`);
    expect(shownA.continuesId).toBe("a4");
    expect(shownA.spans).toHaveLength(5);
    const pendingList = withCurrent(shownA)(list) ?? [];
    expect(sessionRootKey(shownA, pendingList)).toBe(FIRST_SESSION_KEY);
    expect(sessionRootKey(b1, pendingList)).toBe("b1");
    const pendingTabs = resolveSessionTabs({ sessions: pendingList, storedKeys: [FIRST_SESSION_KEY, "other", "b1"] });
    expect(pendingTabs.openKeys).toEqual([FIRST_SESSION_KEY, "other", "b1"]);
    expect(pendingTabs.currentRoot).toBe(FIRST_SESSION_KEY);

    const a5 = session({
      id: "a5",
      startedAt: at(61),
      endedAt: null,
      current: true,
      continuesId: "a4",
      spans: shownA.spans,
      title: "Pedido importante A",
      messages: 0,
    });
    const afterA = withCurrent(a5)(list) ?? [];
    expect(sessionRootKey(a5, afterA)).toBe(FIRST_SESSION_KEY);
    expect(sessionRootKey(b1, afterA)).toBe("b1");

    // Switching back to Continuation B preserves B's context and leaves Continuation A intact.
    const shownB = reopenedLocally(afterA, b1, at(65));
    expect(shownB.id).toBe("pending:b1");
    expect(shownB.continuesId).toBe("b1");
    expect(shownB.spans).toEqual([{ from: EPOCH, until: at(10) }]);
    const b2 = session({
      id: "b2",
      startedAt: at(66),
      endedAt: null,
      current: true,
      continuesId: "b1",
      spans: [{ from: EPOCH, until: at(10) }],
      title: "Conversa inicial",
      messages: 0,
    });
    const afterB = withCurrent(b2)(afterA) ?? [];
    expect(sessionRootKey(b2, afterB)).toBe("b1");
    expect(sessionRootKey(a5, afterB)).toBe(FIRST_SESSION_KEY);
    const backTabs = resolveSessionTabs({ sessions: afterB, storedKeys: [FIRST_SESSION_KEY, "other", "b1"] });
    expect(backTabs.openKeys).toEqual([FIRST_SESSION_KEY, "other", "b1"]);
    expect(backTabs.tabs.find((t) => t.rootKey === FIRST_SESSION_KEY)?.session?.id).toBe("a5");
    expect(backTabs.tabs.find((t) => t.rootKey === "b1")?.session?.id).toBe("b2");
  });

  test("an earlier empty sibling of `first` never hides a later continuation with messages", () => {
    const first = session({ id: null, startedAt: at(0), endedAt: at(10), title: "Inicial", messages: 2 });
    const emptyB1 = session({
      id: "b1",
      startedAt: at(12),
      endedAt: at(15),
      continuesId: null,
      spans: [{ from: EPOCH, until: at(10) }],
      messages: 0,
    });
    const richA1 = session({
      id: "a1",
      startedAt: at(20),
      endedAt: at(25),
      continuesId: null,
      spans: [{ from: EPOCH, until: at(10) }],
      title: "Pedido real",
      messages: 3,
    });
    const emptyB2 = session({
      id: "b2",
      startedAt: at(30),
      current: true,
      continuesId: "b1",
      spans: [{ from: EPOCH, until: at(10) }],
      messages: 0,
    });
    const list = [emptyB2, richA1, emptyB1, first];
    expect(sessionRootKey(emptyB2, list)).toBe(FIRST_SESSION_KEY);
    expect(sessionRootKey(richA1, list)).toBe("a1");
    const tabs = resolveSessionTabs({ sessions: list, storedKeys: [FIRST_SESSION_KEY] });
    expect(tabs.openKeys).toEqual([FIRST_SESSION_KEY]);
    expect(tabs.closed.map((s) => s.id)).toEqual(["a1"]);
  });

  test("mid-chain forks and rolled-off ancestors keep distinct branch keys; pending preview does not split a branch", () => {
    const first = session({ id: null, startedAt: at(0), endedAt: at(10) });
    const a1 = session({ id: "a1", startedAt: at(15), endedAt: at(20), spans: [{ from: EPOCH, until: at(10) }] });
    const a2 = session({
      id: "a2",
      startedAt: at(25),
      endedAt: at(30),
      continuesId: "a1",
      spans: [{ from: EPOCH, until: at(10) }],
    });
    const forkC1 = session({
      id: "c1",
      startedAt: at(35),
      endedAt: at(40),
      continuesId: "a1",
      spans: [{ from: EPOCH, until: at(10) }],
    });
    const forkC2 = session({
      id: "c2",
      startedAt: at(45),
      current: true,
      continuesId: "c1",
      spans: [{ from: EPOCH, until: at(10) }],
    });
    const forked = [forkC2, forkC1, a2, a1, first];
    expect(sessionRootKey(a2, forked)).toBe(FIRST_SESSION_KEY);
    expect(sessionRootKey(forkC2, forked)).toBe("c1");

    // Rolled-off ancestor of A alongside a fresh fork B from `first`.
    const deepA = session({
      id: "a9",
      startedAt: at(50),
      endedAt: at(55),
      continuesId: "a8",
      spans: [{ from: EPOCH, until: at(10) }],
    });
    const forkB = session({
      id: "b1",
      startedAt: at(60),
      current: true,
      continuesId: null,
      spans: [{ from: EPOCH, until: at(10) }],
    });
    expect(sessionRootKey(deepA, [forkB, deepA])).toBe(FIRST_SESSION_KEY);
    expect(sessionRootKey(forkB, [forkB, deepA])).toBe("b1");

    // Pending local preview racing with the server's real continuation for the same head: no phantom third tab.
    const pending = reopenedLocally(forked, a2, at(50));
    const serverA3 = session({
      id: "a3",
      startedAt: at(51),
      current: false,
      continuesId: "a2",
      spans: pending.spans,
    });
    const raced = [pending, serverA3, ...forked.map((s) => ({ ...s, current: false }))];
    expect(sessionRootKey(pending, raced)).toBe(FIRST_SESSION_KEY);
    expect(sessionRootKey(serverA3, raced)).toBe(FIRST_SESSION_KEY);
    const tabs = resolveSessionTabs({ sessions: raced, storedKeys: [FIRST_SESSION_KEY, "c1"] });
    expect(tabs.openKeys).toEqual([FIRST_SESSION_KEY, "c1"]);
    expect(tabs.closed).toEqual([]);
  });
});

describe("withCurrent", () => {
  test("a conversation's first boundary waits for the list read again (it brings the first session)", () => {
    const n = session({ id: "n", current: true, messages: 0 });
    expect(withCurrent(n)([])).toEqual([]);
    expect(withCurrent(n)(undefined)).toBeUndefined();
  });
});

describe("opening and closing tabs", () => {
  test("open adds at the end once", () => {
    expect(openSessionTab(["a", "b"], "c")).toEqual(["a", "b", "c"]);
    expect(openSessionTab(["a", "b"], "a")).toEqual(["a", "b"]);
  });

  test("closing the tab in front brings its right neighbour, else its left, else none", () => {
    expect(closeSessionTab(["a", "b", "c"], "b", "b")).toEqual({ openKeys: ["a", "c"], next: "c" });
    expect(closeSessionTab(["a", "b", "c"], "c", "c")).toEqual({ openKeys: ["a", "b"], next: "b" });
    expect(closeSessionTab(["a"], "a", "a")).toEqual({ openKeys: [], next: null });
  });

  test("closing another tab keeps the one in front", () => {
    expect(closeSessionTab(["a", "b", "c"], "a", "c")).toEqual({ openKeys: ["b", "c"], next: "c" });
  });
});

describe("reopenedLocally: the tab gone to, shown before the server answers (addendum 2026-12-11)", () => {
  test("it carries what the server's reopening will carry, current from now, in the same tab", () => {
    const { first, b, c, list } = conversation();
    const now = at(40);
    const shownB = reopenedLocally(list, b, now);
    expect(shownB).toMatchObject({ current: true, pending: true, startedAt: now, endedAt: null, continuesId: "b" });
    // The session it reopens owns its own stretch: from its start to when the next one started.
    expect(shownB.spans).toEqual([{ from: at(10), until: at(20) }]);
    expect(sessionRootKey(shownB, [shownB, ...list])).toBe("b");
    // In front of the list, it is the tab in front, in its place, and the server's list hides the session it reopens.
    const tabs = resolveSessionTabs({ sessions: withCurrent(shownB)(list) ?? [], storedKeys: ["first", "b", "c"] });
    expect(tabs.currentRoot).toBe("b");
    expect(tabs.openKeys).toEqual(["first", "b", "c"]);

    // The first session from the beginning, its late runs with it.
    const late = reopenedLocally([{ ...b, heldRunIds: ["r1"] }, first], first, now);
    expect(late.spans).toEqual([{ from: EPOCH, until: at(10), late: ["r1"] }]);
    expect(sessionRootKey(late, [late, first])).toBe(FIRST_SESSION_KEY);
    expect(late.title).toBe("Relatório");

    // An empty "+" tab carries nothing.
    expect(reopenedLocally(list, { ...c, current: false, endedAt: at(40) }, at(41)).spans).toEqual([]);
  });

  test("a chain keeps what it carried, the latest stretches only", () => {
    const spans = Array.from({ length: 8 }, (_, i) => ({ from: at(i), until: at(i + 1) }));
    const long = session({ id: "x", startedAt: at(9), endedAt: at(12), spans, messages: 1 });
    const shown = reopenedLocally([long], long, at(13));
    expect(shown.spans).toHaveLength(8);
    expect(shown.spans.at(-1)).toEqual({ from: at(9), until: at(12) });
    expect(shown.spans[0]).toEqual(spans[1]);
  });
});

describe("latestOfTab", () => {
  test("a tab's latest session: the current one, else its newest head", () => {
    const { first, a1, c, list } = conversation();
    expect(latestOfTab(list, FIRST_SESSION_KEY)).toBe(a1);
    expect(latestOfTab(list, "c")).toBe(c);
    expect(latestOfTab(list, "nowhere")).toBeNull();
    expect(latestOfTab([first], FIRST_SESSION_KEY)).toBe(first);
  });
});
