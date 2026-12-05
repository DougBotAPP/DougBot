import { expect, test } from "bun:test";
import { askStandsFor } from "../src/lib/home";

test("an ask stands for its conversation's unread row at the top level, in a thread only when its message is the latest", () => {
  const dm = { channelId: "d1", lastMessageId: "m9" };
  expect(askStandsFor({ source: { channelId: "d1", dmId: "d1", messageId: "m1" } }, dm)).toBe(true);
  expect(askStandsFor({ source: { channelId: "d2", messageId: "m1" } }, dm)).toBe(false);
  // Asked in a thread: the conversation's other unread words keep their row.
  expect(askStandsFor({ source: { channelId: "d1", threadId: "t", messageId: "m1" } }, dm)).toBe(false);
  expect(askStandsFor({ source: { channelId: "d1", threadId: "t", messageId: "m9" } }, dm)).toBe(true);
  expect(askStandsFor({ source: { channelId: "d1", threadId: "t" } }, { channelId: "d1" })).toBe(false);
});
