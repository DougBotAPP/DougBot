import { expect, test } from "bun:test";
import type { DirectMessage } from "../src/api/types";
import { clientRooms } from "../src/lib/client-rooms";
import { clientRoomOf as roomFor } from "../src/lib/decisions";
import { frontOf, latestTab } from "../src/lib/dm-tabs";
import { byLatest } from "../src/lib/lab-list";
import { clientRoomOf, groupsAreClients } from "../src/lib/portal";
import { EMPTY_DM_SHOWN_MS, recentConversations, recentDms } from "../src/lib/recent";
import { dayOnePins, sortAgents, splitPinned } from "../src/lib/sidebar-view";

const prefix = "2026-03-24T11:00:00";
function dm(id: string, createdAt: string, unread = 0): DirectMessage {
  return {
    channelId: id,
    with: { type: "agent", id, name: id, handle: id },
    unread,
    lastMessage: { id, createdAt, body: "ok", authorType: "agent" },
  };
}

test("8e3cc8cf82, d2763a94a5: only a visible empty DM younger than one day stays, independently of messages in other DMs", () => {
  const now = Date.parse(`${prefix}Z`);
  for (const delta of [-1000, -1, 0, 1, 1000])
    for (const hidden of [true, false]) {
      const openedAt = new Date(now - EMPTY_DM_SHOWN_MS - delta).toISOString();
      const empty = { ...dm("a", openedAt), lastMessage: null, openedAt };
      const active = dm("b", openedAt);
      expect(recentDms([empty, active], new Set(hidden ? ["a"] : []), now)).toEqual(
        !hidden && delta < 0 ? [empty, active] : [active],
      );
    }
});

test("afb5fd2aa7: DM rows, tabs and prefetch agree on the newest eligible message down to one microsecond", () => {
  for (const fraction of ["", ".0", ".000", ".00000", ".001", ".123"]) {
    const x = `${prefix + fraction}Z`,
      y = `${prefix}.${fraction.slice(1).padEnd(5, "0")}1Z`;
    for (const own of [0, 1])
      for (const unread of [0, 2]) {
        const first = dm("old", x, own),
          second = dm("new", y, unread);
        const both = { ...first, tabs: [second] };
        const expected = own && !unread ? "old" : "new";
        expect(frontOf(both).channelId).toBe(expected);
        expect(recentConversations([], [both], 1)).toEqual([expected]);
        expect(recentConversations([], [first, second], 1)).toEqual([expected]);
        expect(recentDms([first, second])[0]).toBe(second);
        const tabs = [x, y].map((lastAt, i) => ({
          id: String(i),
          lastAt,
          startedAt: x,
          title: null,
          name: null,
          used: true,
        }));
        expect(latestTab(tabs)).toBe(tabs[1]);
      }
  }
});

test("agent sorts, conversation lists and first-day pins agree for equal and mixed precision activity", () => {
  const roster = ["Z", ".000000Z", ".000001Z", ".010Z", ".010001Z", ".100Z"].map((end, i) => ({
    id: String(i),
    name: String(i),
    ownerUserId: "me",
    at: prefix + end,
    key: `a:${i}` as const,
  }));
  const times = new Map(roster.map((a) => [a.id, a.at]));
  const order = ["5", "4", "3", "2", "0", "1"];
  expect(sortAgents(roster, "recent", "me", new Set(), times).map((a) => a.id)).toEqual(order);
  expect(dayOnePins(roster, "me", times)).toEqual(order.slice(0, 5));
  expect(byLatest(roster).map((a) => a.id)).toEqual(order);
});

test("f14b6245ea: a repeated pin places every matching row exactly once, in first-pin order", () => {
  const rows = ["a", "c", "a", "b", "d"].map((id, i) => ({ id, i }));
  for (const first of ["a", "b", "c", "gone"])
    for (const second of ["c", "d", "a", "gone"]) {
      const pins = [first, second, second, first];
      const { top, rest } = splitPinned(rows, pins, (r) => r.id);
      expect(top).toEqual([...new Set(pins)].flatMap((id) => rows.filter((r) => r.id === id)));
      expect(rest).toEqual(rows.filter((r) => !pins.includes(r.id)));
    }
});

test("a disabled portal or personal workspace cannot classify groups from a cached overview", () => {
  for (const failed of [false, true])
    for (const team of [false, true])
      for (const portalOn of [false, true]) {
        const rooms = [{ name: "cafe-aurora" }];
        expect(groupsAreClients(rooms, { team, portalOn, clients: [{ client: "aurora" }], failed })).toBe(
          team && portalOn,
        );
        expect(groupsAreClients(rooms, { team, portalOn, clients: undefined, failed })).toBe(
          team && portalOn && !failed,
        );
      }
});

test("client keys and display names agree in both directions without crossing field boundaries or losing first choice", () => {
  const names = [
    "",
    "AG",
    "ÁG!",
    "Olá",
    "Cafe\u0301",
    "Café Aurora",
    "aURora",
    "東京",
    "a-1.2",
    "XXX",
    "afe",
    "afo",
    "foo",
  ];
  const plain = (s: string) =>
    s
      .normalize("NFD")
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "");
  const clients = names.map((client, i) => ({ client, name: names[(i + 3) % names.length] ?? "" }));
  for (const name of names)
    for (const displayName of names) {
      const channel = { name, displayName, id: "one" };
      for (const list of [clients, [...clients].reverse(), ...clients.map((c) => [c])]) {
        const matches = list.filter((c) =>
          [c.client, c.name].some(
            (v) => plain(v).length >= 3 && [name, displayName].some((s) => plain(s).includes(plain(v))),
          ),
        );
        expect(clientRoomOf(channel, list)).toBe(matches[0] ?? null);
        expect(groupsAreClients([channel], { team: true, portalOn: true, clients: list, failed: false })).toBe(
          matches.length > 0,
        );
        if (list.length === 1 && list[0])
          expect(roomFor([channel, { ...channel, id: "two" }], list[0])).toBe(matches.length ? channel : null);
      }
    }
});

test("client classification reads each client name once, even when every channel misses", () => {
  let reads = 0;
  const clients = Array.from({ length: 250 }, (_, i) => ({
    client: `firm${i}`,
    get name() {
      reads++;
      return `Café ${i}`;
    },
  }));
  const rooms = Array.from({ length: 200 }, (_, i) => ({ name: `team-${i}` }));
  expect(groupsAreClients(rooms, { team: true, portalOn: true, clients, failed: false })).toBe(false);
  expect(reads).toBeLessThanOrEqual(clients.length);
});

test("the first hit ends a classification, and both keys remain available for the next row", () => {
  const counts = Array(40).fill(0);
  const clients = counts.map((_, i) => ({
    client: `studio${i}`,
    get name() {
      counts[i]++;
      return `Café ${i}`;
    },
  }));
  const channels = [
    { name: "Studio 0" },
    { name: "Café 0" },
    { name: "Operations" },
    { name: "Café 33" },
    { name: "Studio 12" },
  ];
  const at = { team: true, portalOn: true, failed: false, clients };
  expect(groupsAreClients(channels, at)).toBe(true);
  expect(counts.reduce((x, y) => x + y, 0)).toBe(1);
  counts.fill(0);
  const { split } = clientRooms(channels, at);
  const [rooms, groups] = split(channels);
  expect(groups.map((c) => c.name)).toEqual(["Operations"]);
  expect(rooms).toEqual(channels.filter((c) => c.name !== "Operations"));
  expect(counts).toEqual(Array(40).fill(1));
});
