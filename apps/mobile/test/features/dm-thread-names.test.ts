import { expect, test } from "bun:test";
import { threadHome } from "../../src/features/chats/logic";

// A thread or a mission in a DM says who it is with: the DM's channel has an internal name ("dm-…"), never shown.

const SLUG = "dm-67c42512899b51b44308";
const dms = [{ channelId: "c-1", with: { type: "agent" as const, id: "a-1", name: "Doug", handle: "doug" } }];

test("a DM's thread says who it is with, never the channel's internal name", () => {
  const thread = { channelId: "c-1", channelKind: "dm" as const, channelName: SLUG };
  expect(threadHome(thread, dms)).toEqual({ kind: "dm", name: "Doug" });
  // Before the DMs are known: nobody's name, and still not the channel's.
  expect(threadHome(thread, undefined)).toEqual({ kind: "dm", name: "" });
});

test("a channel's thread says its channel", () => {
  expect(threadHome({ channelId: "c-2", channelKind: "channel", channelName: "eng" }, dms)).toEqual({
    kind: "channel",
    channel: "eng",
  });
});

test("the phone's thread sheet and mission screen ask for the thread's home, not its channel's name", async () => {
  for (const file of ["chat/sheets.tsx", "missions/MissionScreen.tsx"]) {
    const source = await Bun.file(new URL(`../../src/features/${file}`, import.meta.url)).text();
    expect([file, source.includes("threadHome(")]).toEqual([file, true]);
    expect([file, /channel: thread(\.data)?\??\.channelName/.test(source)]).toEqual([file, false]);
  }
});
