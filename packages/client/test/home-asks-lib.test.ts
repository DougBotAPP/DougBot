import { expect, test } from "bun:test";
import { array, bool, forAll, int, pick, record } from "@dougbot/ui/testing/property";
import type { DirectMessage } from "../src/api/types";
import { askStandsFor, homeUnread } from "../src/lib/home";

test("an ask stands for its conversation's unread row at the top level, in a thread only when its message is the latest", () => {
  const dm = { channelId: "d1", lastMessageId: "m9" };
  expect(askStandsFor({ kind: "approval", source: { channelId: "d1", dmId: "d1", messageId: "m1" } }, dm)).toBe(true);
  expect(askStandsFor({ kind: "approval", source: { channelId: "d2", messageId: "m1" } }, dm)).toBe(false);
  // Asked in a thread: the conversation's other unread words keep their row.
  expect(askStandsFor({ kind: "approval", source: { channelId: "d1", threadId: "t", messageId: "m1" } }, dm)).toBe(
    false,
  );
  expect(askStandsFor({ kind: "approval", source: { channelId: "d1", threadId: "t", messageId: "m9" } }, dm)).toBe(
    true,
  );
  expect(askStandsFor({ kind: "approval", source: { channelId: "d1", threadId: "t" } }, { channelId: "d1" })).toBe(
    false,
  );
});

test("a routine's alert stands only for the message it opens", () => {
  const channel = { channelId: "c1", lastMessageId: "m9" };
  const alert = (source: object) => askStandsFor({ kind: "routine_alert", source }, channel);
  expect(alert({ channelId: "c1", messageId: "m9" })).toBe(true);
  expect(alert({ channelId: "c1", messageId: "m1" })).toBe(false);
  expect(alert({ routineId: "r1" })).toBe(false);
});

test("the most recent matching ask owns the tab's badge once, leaving the DM's other unread words reachable", () => {
  const dm: DirectMessage = {
    channelId: "main",
    with: { type: "agent", id: "ada", name: "Ada", handle: "ada" },
    lastMessage: null,
    unread: 2,
    tabs: [
      {
        channelId: "tab",
        lastMessage: { id: "m2", body: "Qual versão?", createdAt: "2026-12-25T10:00:00Z", authorType: "agent" },
        unread: 4,
      },
    ],
  };
  const asks = [
    { id: "a1", kind: "approval", source: { dmId: "tab", messageId: "m1" } },
    { id: "a2", kind: "agent_question", source: { dmId: "tab", messageId: "m2" } },
  ] as const;
  const unread = homeUnread(asks, [dm], []);
  expect([...unread.unreadByAsk]).toEqual([["a2", 4]]);
  expect(unread.unreadDms).toMatchObject([{ channelId: "main", unread: 2 }]);
  expect(unread.dmChannels.has("tab")).toBe(true);
  expect(homeUnread([], [dm], []).unreadDms).toMatchObject([{ channelId: "tab", unread: 6 }]);
});

test("a9be2672f1, 0dff49590d: each tab's unread count goes once to an exact ask, a top-level fallback or its DM", () => {
  const gen = record({
    id: pick(["main", "tab", "unknown"]),
    thread: bool,
    kind: pick(["approval", "agent_question", "routine_alert"] as const),
    messageId: pick(["old", "new", undefined]),
    dm: bool,
  });
  forAll(record({ asks: array(gen), a: int(0, 100), b: int(0, 100) }), ({ asks, a, b }) => {
    const rows = asks.map((ask, i) => ({
      kind: ask.kind,
      id: String(i),
      source: {
        channelId: ask.dm ? "other" : ask.id,
        dmId: ask.dm ? ask.id : undefined,
        threadId: ask.thread ? "t" : undefined,
        messageId: ask.messageId,
      },
    }));
    const lastMessage = { id: "new", createdAt: "2026-01-01T00:00:00Z", authorType: "agent" as const, body: "ok" };
    const dm: DirectMessage = {
      channelId: "main",
      with: { type: "agent", id: "a", name: "Ada", handle: "ada" },
      lastMessage,
      unread: a,
      tabs: [{ channelId: "tab", unread: b, lastMessage }],
    };
    const result = homeUnread(rows, [dm], []);
    const expected = new Map<string, number>();
    for (const [id, count] of [
      ["main", a],
      ["tab", b],
    ] as const) {
      if (!count) continue;
      const exact = asks.findIndex((q) => q.id === id && q.messageId === "new");
      const selected =
        exact >= 0 ? exact : asks.findIndex((q) => q.id === id && !q.thread && q.kind !== "routine_alert");
      if (selected >= 0) expected.set(String(selected), count);
    }
    expect(result.unreadByAsk).toEqual(expected);
    const given = [...expected.values()].reduce((x, y) => x + y, 0);
    expect((result.unreadDms[0]?.unread ?? 0) + given).toBe(a + b);
    expect(result.count).toBe(Number(given < a + b));
    expect(dm.unread).toBe(a);
  });
});
