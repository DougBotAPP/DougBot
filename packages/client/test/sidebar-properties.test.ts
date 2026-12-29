import { expect, test } from "bun:test";
import type { DirectMessage, SidebarView } from "../src/api/types";
import { dmLookup, dmOfChannel, frontOf } from "../src/lib/dm-tabs";
import { addFolder, renameFolder } from "../src/lib/lab-list";
import { knownToolOrder, moveShownTool, sameOrder, sidebarItemOrder } from "../src/lib/sidebar-items";
import { pinnedOrder, SIDEBAR_VIEW_DEFAULT, sidebarPins } from "../src/lib/sidebar-view";

const agents = Array.from({ length: 48 }, (_, i) => ({
  id: String(i),
  name: `Agent ${i}`,
  ownerUserId: i % 7 === 1 ? "other" : "me",
  builtin: i === 0 ? ("right_hand" as const) : null,
  canTalk: i % 11 !== 1,
}));
const message = (time: number) => ({
  id: "m",
  body: "",
  authorType: "agent",
  createdAt: new Date(1_700_000_000_000 + time * 1000).toISOString(),
});
function rows(n: number, seed: number): DirectMessage[] {
  return agents.slice(0, n).map(({ id, name }, i) => ({
    channelId: id,
    with: { type: "agent", id, name, handle: null },
    lastMessage: message((i + seed) % 13),
    unread: 0,
    tabs: [{ channelId: `tab-${id}`, unread: seed % 2, lastMessage: message((i * seed) % 15) }],
  }));
}

// afb5fd2aa7, d233d0619f, 865b07a0ae. The pinned names follow the visible DM's front tab.
// Several candidates tie, the right hand has its own row, and a group keeps its agents.
test("default pins match stable ordering across the whole directory and tab activity", () => {
  for (let n = 0; n <= agents.length; n++)
    for (let seed = 0; seed < 6; seed++) {
      const dms = rows(n, seed);
      const roster = agents.slice(0, n);
      const grouped = roster.filter((_, i) => i % 5 === seed).map((a) => a.id);
      const groups = [{ id: "g", name: "Team", agentIds: grouped }];
      const view = { ...SIDEBAR_VIEW_DEFAULT };
      const subject = sidebarPins({
        view,
        setView: () => {},
        agents: roster,
        dms,
        groups,
        me: "me",
        people: [],
        channels: [],
        full: () => {},
      });
      const times = dms.map((dm) => {
        const candidates = [dm, ...(dm.tabs ?? [])];
        const unread = candidates.filter((t) => t.unread > 0);
        const sorted = (unread.length ? unread : candidates).sort((a, b) =>
          (b.lastMessage?.createdAt ?? "").localeCompare(a.lastMessage?.createdAt ?? ""),
        );
        expect(frontOf(dm)).toBe(sorted[0] ?? dm);
        return sorted[0]?.lastMessage?.createdAt ?? "";
      });
      const expected = roster
        .filter((a) => a.canTalk && !a.builtin && a.ownerUserId === "me" && !grouped.includes(a.id))
        .sort((a, b) => (times[Number(b.id)] ?? "").localeCompare(times[Number(a.id)] ?? ""))
        .slice(0, 5)
        .map((a) => a.id);
      expect(subject.chosen).toBeFalse();
      expect(subject.pins.agents).toEqual(expected);
    }
});

// 72ef1da20a, f14b6245ea. Repeated actions can arrive before another render.
test("pins change on the latest saved view without rereading default activity or dropping another edit", () => {
  const fail = () => {
    throw new Error("read the default ranking after pins were chosen");
  };
  for (const kind of ["agents", "channels", "people"] as const) {
    const ids = ["1", "2", "3", "4", "5", "6"];
    let view: SidebarView = { ...SIDEBAR_VIEW_DEFAULT, pins: { agents: [], channels: [], people: [] } };
    const full: string[] = [];
    const controls = () =>
      sidebarPins({
        view,
        agents,
        people: ids,
        channels: ids,
        me: "me",
        dms: new Proxy([], { get: fail }),
        groups: new Proxy([], { get: fail }),
        full: (k) => full.push(k),
        setView: (f) => {
          view = f(view);
        },
      });
    const old = controls();
    expect(old.chosen).toBeTrue();
    for (const id of ids.slice(0, 5)) {
      view = { ...view, chatWidth: 312 };
      old.toggle(kind, id);
      expect(view.chatWidth).toBe(312);
      expect(controls().pins[kind][0]).toBe(id);
    }
    const five = controls();
    five.toggle(kind, "6");
    expect(full).toEqual([kind]);
    expect(view.pins).toEqual(five.pins);
    for (const key of five.order) {
      for (let i = 0; i < 5; i++) {
        controls().move(key, i);
        expect(controls().order[i]).toBe(key);
        expect(new Set(controls().order)).toEqual(new Set(five.order));
      }
      controls().unpin(key);
      expect(controls().order).not.toContain(key);
      controls().pinAt(key, 0);
      expect(pinnedOrder(controls().pins, view.pinOrder)[0]).toBe(key);
    }
    const key = five.order[0] ?? "";
    five.unpin(key);
    five.toggle(kind, "6");
    expect(controls().isPinned(kind, "6")).toBeTrue();
    expect(full).toEqual([kind]);
    five.toggle(kind, "6");
    five.pinAt(key, 0);
    expect(controls().order[0]).toBe(key);
    old.toggle(kind, "6");
    expect(full).toEqual([kind, kind]);
    expect(controls().isPinned(kind, "6")).toBeFalse();
    old.move(key, 4);
    expect(controls().order[4]).toBe(key);
    old.unpin(key);
    expect(controls().order).not.toContain(key);
  }
});

// f5be39309a. A result may reference any channel, even the base of another row in an overlapping response.
test("indexed channel resolution uses the first matching DM and never crosses snapshots", () => {
  for (const seed of [0, 1, 2, 3]) {
    const list = rows(40, seed);
    const overlap = list.map((d, i) => ({ ...d, channelId: i % 2 ? `tab-${i - 1}` : d.channelId }));
    for (const dms of [list, overlap, overlap.toReversed(), [], undefined]) {
      const get = dmLookup(dms);
      for (const i of ["gone", ...list.map((d) => d.channelId)])
        for (const id of [i, `tab-${i}`]) expect(get(id)).toBe(dmOfChannel(dms, id));
    }
  }
});

// ae234601f3. An open client can see a different tool set than the current order.
test("only shown tools can move, and a delimiter inside an unknown id never merges adjacent slots", () => {
  for (const personal of [true, false]) {
    const order = [...sidebarItemOrder(personal)];
    expect(knownToolOrder(order, personal)).toEqual(order);
    expect(sameOrder(order, [order.join()])).toBeFalse();
    for (const [i, item] of order.entries()) {
      const shown = order.filter((x) => x !== item);
      for (const by of [-1, 1] as const) expect(moveShownTool(order, shown, item, by)).toEqual(order);
      if (i > 0)
        expect(
          sameOrder(order, [...order.slice(0, i - 1), order.slice(i - 1, i + 1).join(), ...order.slice(i + 1)]),
        ).toBeFalse();
    }
  }
});
test("adding and renaming a category agree on the UTF-16 wire limit", () => {
  for (let n = 0; n < 45; n++) {
    const title = `${"a".repeat(n)}🍋`;
    const created = addFolder([], title, "id") ?? [];
    expect(created[0]?.name).toBe(n === 39 ? "a".repeat(n) : title.slice(0, 40));
    expect(renameFolder(created, "id", title)).toEqual(created);
  }
});
