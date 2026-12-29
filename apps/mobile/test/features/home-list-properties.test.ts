import { expect, test } from "bun:test";
import type { Channel, DirectMessage } from "@dougbot/client";
import {
  appBadgeCount,
  buildConversations,
  homeLayout,
  rowBadge,
  rowPlace,
  unreadConversationCount,
} from "../../src/features/chats/logic";

const at = "2026-03-24T11:00:00";
const channel = (id: string, categoryId: string | null, createdAt = `${at}Z`): Channel => ({
  id,
  name: id,
  categoryId,
  isMember: true,
  visibility: "public",
  topic: "",
  createdAt,
  lastMessage: { id: `m-${id}`, authorType: "person", authorId: "a", authorName: "a", preview: "Hello", createdAt },
});

test("56857b8b0c, 35129cfe43: channel marks prefer mentions and hidden agents contribute no rows or counts", () => {
  for (const muted of [false, true])
    for (const mentionCount of [0, 1, 17])
      for (const unreadCount of [0, 3])
        for (const hidden of [false, true]) {
          const channels = [{ ...channel("one", null), muted, mentionCount, unreadCount }];
          const dms: DirectMessage[] = [
            {
              channelId: "dm",
              with: { type: "agent", id: "a", name: "a", handle: "a" },
              unread: 2,
              lastMessage: null,
              tabs: [{ channelId: "tab", unread: 4, lastMessage: null }],
            },
          ];
          const input = { channels, dms, hiddenAgents: new Set(hidden ? ["a"] : []) };
          const rows = buildConversations({ ...input, threads: [] });
          expect(rows.length).toBe(hidden ? 1 : 2);
          const c = rows.find((r) => r.kind === "channel");
          if (!c) throw Error("missing channel");
          expect(rowBadge(c)).toEqual({ count: mentionCount || (muted ? 0 : unreadCount), mention: mentionCount > 0 });
          expect(appBadgeCount(input)).toBe(mentionCount + (hidden ? 0 : 6));
          expect(unreadConversationCount(input)).toBe(Number(!muted && unreadCount > 0) + Number(!hidden));
        }
});

test("5492494574: a DM mission never uses an internal channel name when its audience or its agent disappears", () => {
  for (const person of ["", "  ", "Lu"])
    for (const agent of ["", "Ana"]) {
      const place = rowPlace(
        {
          channelKind: "dm",
          channelName: "dm-secret",
          dmWith: { type: "person", id: "u", name: person, handle: null },
          mission: { id: "m", agentId: "a", status: "active", planDone: 0, planTotal: 1, waitingYou: 0 },
        },
        (who) => (who.id === "a" ? agent : ""),
      );
      const name = person.trim() || agent;
      expect(place).toEqual(name ? { kind: "with", name } : null);
    }
});

test("home sections preserve the latest order with mixed precision and a stale category", () => {
  for (const id of [null, "gone", "team"]) {
    const channels = [".000Z", ".000001Z", ".111Z", ".111999Z"].map((f, i) => channel(String(i), id, at + f));
    const rows = buildConversations({ channels, dms: [], threads: [] });
    expect(homeLayout(rows, [{ id: "team", name: "Team" }])[0]?.rows.map((r) => r.channelId)).toEqual([
      "3",
      "2",
      "1",
      "0",
    ]);
  }
});

test("pins, categories and the loose list partition the home even when a pin repeats", () => {
  const categories = [
    { id: "red", name: "Red" },
    { id: "blue", name: "Blue" },
  ];
  const ids = ["a", "b", "c", "d"];
  for (let layout = 0; layout < 256; layout++) {
    const channels = ids.map((id, i) => ({
      ...channel(id, [null, "red", "blue", "missing"][(layout >> (2 * i)) & 3] ?? null),
      unreadCount: i,
    }));
    const rows = buildConversations({ channels, dms: [], threads: [] });
    for (const order of [["c", "a"], ["b", "gone", "b"], []]) {
      const blocks = homeLayout(rows, categories, 5, [], { agents: [], channels: order, people: [] });
      expect(blocks.flatMap((b) => b.rows.map((r) => r.channelId)).sort()).toEqual(ids);
      expect(blocks.flatMap((b) => b.unread.map((r) => r.channelId)).sort()).toEqual(ids.slice(1));
      const top = [...new Set(order)].filter((id) => ids.includes(id));
      expect(blocks[0]?.rows.slice(0, top.length).map((r) => r.channelId)).toEqual(top);
      for (const b of blocks)
        for (const r of b.rows) {
          const category = channels.find((c) => c.id === r.channelId)?.categoryId;
          expect(b.categoryId).toBe(
            !top.includes(r.channelId) && categories.some((c) => c.id === category) ? category : undefined,
          );
        }
    }
  }
});

import { chatList, pinsApart } from "@dougbot/client/lib/lab-list";
import { labHome, labIndex, labRows, pinnedKeys } from "../../src/features/chats/lab-list";

test("a category resolves names only for its own rows and keeps first occurrences in source order on ties", () => {
  const source = buildConversations({
    channels: Array.from({ length: 32 }, (_, i) => channel(String(i), null)),
    dms: [],
    threads: [],
  });
  const pins = { agents: [], people: [], channels: ["3", "2", "3"] };
  const selected = pinnedKeys(pins);
  for (const rows of [source, source.toReversed()]) {
    const input = rows.concat(rows.map((r) => ({ ...r, unread: 99 })));
    const indexed = labIndex(input);
    for (const items of [[], ["c:1"], ["c:3", "c:2", "c:1", "c:0", "c:1", "c:gone"]]) {
      const folders = [{ id: "f", name: "Team", items }];
      for (const folder of ["f", "missing"])
        for (const label of ["Alex", "Alexandra"]) {
          const expected = pinsApart(
            chatList(
              labRows(input, () => label),
              selected,
              folders,
              folder,
            ),
            selected,
          );
          let calls = 0;
          const actual = labHome(
            input,
            pins,
            folders,
            undefined,
            () => {
              calls++;
              return label;
            },
            folder,
          );
          expect(actual).toEqual(expected);
          expect(labHome(indexed, pins, folders, undefined, () => label, folder)).toEqual(expected);
          expect(calls).toBe(expected.pinned.length + expected.rest.length);
        }
    }
  }
});
