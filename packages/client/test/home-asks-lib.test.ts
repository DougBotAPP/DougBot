import { expect, test } from "bun:test";
import { askStandsFor } from "../src/lib/home";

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
