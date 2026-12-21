import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import type { DirectMessage, DmTabSummary } from "../src/api/types";
import { dmOfChannel, frontOf, frontRow, latestTab, unreadChannelsOf, unreadOf, withTabRead } from "../src/lib/dm-tabs";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 21, 10, minute)).toISOString();
const talk = (channelId: string, minute: number | null, unread = 0): DmTabSummary => ({
  channelId,
  lastMessage: minute === null ? null : { id: channelId, body: "Oi", createdAt: at(minute), authorType: "agent" },
  unread,
});
const dm = (own: DmTabSummary, ...tabs: DmTabSummary[]): DirectMessage => ({
  ...own,
  with: { type: "agent", id: "ada", name: "Ada", handle: "ada" },
  tabs,
});

test("a DM's row opens the conversation said to last, an unread one first", () => {
  expect(frontOf(dm(talk("main", 1))).channelId).toBe("main");
  expect(frontOf(dm(talk("main", 1), talk("tab", 5))).channelId).toBe("tab");
  expect(frontOf(dm(talk("main", 9), talk("tab", 5))).channelId).toBe("main");
  expect(frontOf(dm(talk("main", 9), talk("tab", 5, 2))).channelId).toBe("tab");
  // A tab just opened, with nothing said, never takes the row; an older server sends no tabs at all.
  expect(frontOf(dm(talk("main", null), talk("tab", null))).channelId).toBe("main");
  const { tabs: _, ...older } = dm(talk("main", 1));
  expect(frontOf(older).channelId).toBe("main");
  expect(unreadOf(older)).toBe(0);
});

test("a list's row says the conversation in front and counts them all", () => {
  const row = frontRow(dm(talk("main", 1, 1), talk("tab", 5, 2)));
  expect([row.channelId, row.base, row.unread, row.lastMessage?.createdAt]).toEqual(["tab", "main", 3, at(5)]);
  expect(unreadChannelsOf(dm(talk("main", 1, 1), talk("tab", 5, 2), talk("read", 6)))).toEqual(["main", "tab"]);
  expect(unreadChannelsOf(undefined)).toEqual([]);
});

test("a tab's channel finds its DM, and reading it clears it alone", () => {
  const dms = [dm(talk("main", 1, 3), talk("tab", 5, 2))];
  expect(dmOfChannel(dms, "tab")?.channelId).toBe("main");
  expect(dmOfChannel(dms, "elsewhere")).toBeUndefined();
  expect(unreadOf(dms[0] as DirectMessage)).toBe(5);
  const read = withTabRead(dms, "tab");
  expect([read[0]?.unread, read[0]?.tabs?.[0]?.unread]).toEqual([3, 0]);
  expect(withTabRead(read, "tab")).toBe(read);
  expect(withTabRead(dms, "main")[0]?.unread).toBe(0);
});

test("a new window opens on the tab said to last; an older server doesn't say", () => {
  const tab = (id: string, lastAt?: string | null) => ({
    id,
    startedAt: at(0),
    name: null,
    title: null,
    used: true,
    lastAt,
  });
  expect(latestTab([tab("a", at(3)), tab("b", at(7)), tab("c", null)])?.id).toBe("b");
  expect(latestTab([tab("a"), tab("b")])).toBeUndefined();
});

/** A tab is a channel of its own: a DM looked up by its own channel alone misses it, and the tab reads as "not found". */
test("the apps ask whose DM a channel is with `dmOfChannel`, which counts the tabs", () => {
  const repo = join(import.meta.dir, "..", "..", "..");
  const alone = /\bdms(?:\.data)?\??\.(?:find|some)\(\s*\(?(\w+)\)? => \1\.channelId ===/;
  const wrong = ["apps/web/src", "apps/mobile/src", "packages/client/src"].flatMap((dir) =>
    [...new Glob("**/*.{ts,tsx}").scanSync(join(repo, dir))]
      .map((file) => join(dir, file))
      .filter((file) => file !== "packages/client/src/lib/dm-tabs.ts")
      .filter((file) => alone.test(readFileSync(join(repo, file), "utf8"))),
  );
  expect(wrong).toEqual([]);
  expect(alone.test("dms.data?.find((d) => d.channelId === id)")).toBe(true);
});
