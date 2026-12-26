import { expect, test } from "bun:test";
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
