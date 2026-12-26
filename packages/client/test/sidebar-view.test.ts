import { expect, test } from "bun:test";
import {
  dayOnePins,
  movePin,
  pinAt,
  pinKey,
  pinnedOrder,
  pinOfKey,
  pinsOf,
  placeAmong,
  repinAgent,
  SIDEBAR_PIN_LIMIT,
  SIDEBAR_VIEW_DEFAULT,
  sortAgents,
  splitPinned,
  togglePin,
  unpinAgents,
  unpinKey,
} from "../src/lib/sidebar-view";

const agent = (id: string, name: string, ownerUserId: string | null = null) => ({ id, name, ownerUserId });

test("day one pins my own agents, the most recently active first, then in the workspace's order, five at most", () => {
  const agents = [
    agent("a", "Ada", "me"),
    agent("b", "Bia", "me"),
    agent("c", "Caio", "other"),
    ...["d", "e", "f", "g"].map((id) => agent(id, id.toUpperCase(), "me")),
  ];
  expect(dayOnePins(agents, "me", new Map([["b", "2026-11-03T10:00:00Z"]]))).toEqual(["b", "a", "d", "e", "f"]);
  expect(dayOnePins(agents, "nobody")).toEqual([]);
  // A template team as it was made: its template's order, the one the onboarding and the team's hello show.
  const team = [agent("iara", "Iara", "me"), agent("otto", "Otto", "me"), agent("lia", "Lia", "me")];
  expect(dayOnePins(team, "me")).toEqual(["iara", "otto", "lia"]);
});

test("day one never pins an agent in a group: its group keeps it whatever its DM's activity", () => {
  const agents = [agent("a", "Ada", "me"), agent("b", "Bia", "me"), agent("c", "Caio", "me")];
  const groups = [
    { id: "g1", name: "Vendas", agentIds: ["a"] },
    { id: "g2", name: "Suporte", agentIds: ["b"] },
  ];
  const active = new Map([
    ["a", "2026-11-03T10:00:00Z"],
    ["b", "2026-11-03T11:00:00Z"],
  ]);
  expect(dayOnePins(agents, "me", active, groups)).toEqual(["c"]);
});

test("saved pins win over day one's; pinning puts it first, a sixth is refused, unpinning takes it off", () => {
  expect(pinsOf(SIDEBAR_VIEW_DEFAULT, ["a"])).toEqual({ agents: ["a"], channels: [], people: [] });
  const saved = { ...SIDEBAR_VIEW_DEFAULT, pins: { agents: [], channels: ["1", "2", "3", "4"], people: [] } };
  expect(pinsOf(saved, ["a"]).agents).toEqual([]);
  // First, where the person looks: at the end of the pinned rows, the row next to them hardly moved.
  const five = togglePin(saved.pins, "channels", "5");
  expect(five?.channels).toEqual(["5", "1", "2", "3", "4"]);
  expect(five && togglePin(five, "channels", "6")).toBeNull();
  expect(five && togglePin(five, "channels", "2")?.channels).toEqual(["5", "1", "3", "4"]);
});

test("a pin of something gone (a deleted agent, a channel I left) holds no place once its list is known", () => {
  const saved = { ...SIDEBAR_VIEW_DEFAULT, pins: { agents: ["a", "gone"], channels: ["x"], people: ["p"] } };
  expect(pinsOf(saved, [], { agents: ["a", "b"], people: ["q"] })).toEqual({
    agents: ["a"],
    channels: ["x"],
    people: [],
  });
  // A list still loading (missing, or empty) keeps its pins.
  expect(pinsOf(saved, [], { agents: [], channels: undefined })).toEqual(saved.pins);
});

test("a section's pinned rows lead it, in the pins' order; the rest keep theirs", () => {
  expect(splitPinned(["a", "b", "c", "d"], ["c", "z", "a"], (x) => x)).toEqual({ top: ["c", "a"], rest: ["b", "d"] });
  expect(splitPinned(["a", "b"], [], (x) => x)).toEqual({ top: [], rest: ["a", "b"] });
  expect(splitPinned([], ["a"], (x) => x)).toEqual({ top: [], rest: [] });
  // Duplicate item ids and duplicate pin ids keep exact parity with reference filter/flatMap.
  const dups = [
    { id: "x", n: 1 },
    { id: "y", n: 2 },
    { id: "x", n: 3 },
  ];
  expect(splitPinned(dups, ["x", "z"], (d) => d.id)).toEqual({
    top: [
      { id: "x", n: 1 },
      { id: "x", n: 3 },
    ],
    rest: [{ id: "y", n: 2 }],
  });
  // Larger list parity check.
  const many = Array.from({ length: 200 }, (_, i) => ({ id: `k-${i}` }));
  const pins = ["k-190", "k-missing", "k-5", "k-100", "k-0"];
  const expectedTop = pins.flatMap((id) => many.filter((item) => item.id === id));
  const expectedRest = many.filter((item) => !expectedTop.includes(item));
  expect(splitPinned(many, pins, (item) => item.id)).toEqual({ top: expectedTop, rest: expectedRest });
});

test("a group's order: the workspace's, mine first or working first, each keeping the rest in place", () => {
  const list = [agent("a", "Ada"), agent("b", "Bia", "me"), agent("c", "Caio"), agent("d", "Dario", "me")];
  const ids = (xs: { id: string }[]) => xs.map((x) => x.id);
  expect(ids(sortAgents(list, "arranged", "me"))).toEqual(["a", "b", "c", "d"]);
  expect(ids(sortAgents(list, "mine", "me"))).toEqual(["b", "d", "a", "c"]);
  expect(ids(sortAgents(list, "working", "me", new Set(["c"])))).toEqual(["c", "a", "b", "d"]);
});

test("latest message first (the default, doug-0014): never talked to after, in the workspace's order", () => {
  const list = [agent("a", "Ada"), agent("b", "Bia", "me"), agent("c", "Caio"), agent("d", "Dario", "me")];
  const ids = (xs: { id: string }[]) => xs.map((x) => x.id);
  const last = new Map([
    ["c", "2026-11-16T10:00:00Z"],
    ["b", "2026-11-16T09:00:00Z"],
  ]);
  expect(SIDEBAR_VIEW_DEFAULT.agentSort).toBe("recent");
  expect(ids(sortAgents(list, "recent", "me", new Set(), last))).toEqual(["c", "b", "a", "d"]);
  // Mine first, each part by its latest message.
  expect(ids(sortAgents(list, "mine", "me", new Set(), last))).toEqual(["b", "d", "c", "a"]);
});

test("an agent put in a group by hand leaves the pins (it lands where it was dropped); Desfazer pins it back in its place", () => {
  const view = { ...SIDEBAR_VIEW_DEFAULT, pins: { agents: ["a", "b", "c"], channels: ["x"], people: [] } };
  expect(unpinAgents(view, ["b"])).toEqual({ ...view, pins: { agents: ["a", "c"], channels: ["x"], people: [] } });
  // Nothing pinned to take off, or day one (no saved pins): nothing to save.
  expect(unpinAgents(view, ["z"])).toBeNull();
  expect(unpinAgents(SIDEBAR_VIEW_DEFAULT, ["a"])).toBeNull();
  const off = unpinAgents(view, ["b"]) ?? view;
  expect(repinAgent(off, "b", 1).pins?.agents).toEqual(["a", "b", "c"]);
  // Already pinned again, or five pinned meanwhile: as it is.
  expect(repinAgent(view, "b", 0)).toBe(view);
  const full = { ...view, pins: { ...view.pins, agents: ["a", "c", "d", "e", "f"] } };
  expect(repinAgent(full, "b", 1)).toBe(full);
});

/* The pinned faces, moved by hand (docs/adr/doug-0045-simple-mode.md, addendum 2026-12-08). */
const PINS = { agents: ["a1", "a2"], channels: ["c1"], people: ["u1"] };

test("a conversation's key names its pins list and its id, and nothing else does", () => {
  expect(pinKey("agents", "a1")).toBe("a:a1");
  expect(pinKey("people", "u1")).toBe("p:u1");
  expect(pinKey("channels", "c1")).toBe("c:c1");
  expect(pinOfKey("p:u-1")).toEqual({ kind: "people", id: "u-1" });
  for (const junk of ["", "a", "a:", "x:a1", "ab:a1", "a1"]) expect(pinOfKey(junk)).toBeNull();
});

test("the strip's order: what was given a place keeps it, what has none stands before, in the kinds' order", () => {
  // No order saved: agents, people, groups, each as its list has them (the strip as it was before one could be given).
  expect(pinnedOrder(PINS)).toEqual(["a:a1", "a:a2", "p:u1", "c:c1"]);
  expect(pinnedOrder({ agents: [], channels: [], people: [] }, ["a:a1"])).toEqual([]);
  // A saved order is the strip's; a key of nothing pinned, or one said twice, holds no place.
  const order = ["c:c1", "a:a2", "c:gone", "c:c1", "p:u1", "a:a1"];
  expect(pinnedOrder(PINS, order)).toEqual(["c:c1", "a:a2", "p:u1", "a:a1"]);
  // A pin made where no order is known (an older phone, "Fixar no topo") comes first, where the person looks.
  const more = { ...PINS, agents: ["a3", "a1", "a2"], people: ["u2", "u1"] };
  expect(pinnedOrder(more, order)).toEqual(["a:a3", "p:u2", "c:c1", "a:a2", "p:u1", "a:a1"]);
});

test("a pinned face moved by hand goes where it was put, whatever its kind, and each list follows the strip", () => {
  // The group before the agents: the lists hold the same pins, the order says where each stands.
  expect(movePin(PINS, [], "c:c1", 0)).toEqual({ pins: PINS, pinOrder: ["c:c1", "a:a1", "a:a2", "p:u1"] });
  // An agent past another: the agents' own list turns with the strip, so every reader of it agrees.
  expect(movePin(PINS, [], "a:a1", 1)).toEqual({
    pins: { ...PINS, agents: ["a2", "a1"] },
    pinOrder: ["a:a2", "a:a1", "p:u1", "c:c1"],
  });
  // To the end, and no further.
  expect(movePin(PINS, [], "a:a1", 3)?.pinOrder).toEqual(["a:a2", "p:u1", "c:c1", "a:a1"]);
  expect(movePin(PINS, [], "a:a1", 99)?.pinOrder).toEqual(["a:a2", "p:u1", "c:c1", "a:a1"]);
  expect(movePin(PINS, [], "c:c1", -4)?.pinOrder).toEqual(["c:c1", "a:a1", "a:a2", "p:u1"]);
  // From an order already given.
  expect(movePin(PINS, ["c:c1", "a:a2", "p:u1", "a:a1"], "p:u1", 0)?.pinOrder).toEqual([
    "p:u1",
    "c:c1",
    "a:a2",
    "a:a1",
  ]);
  // Where it is already, not pinned, or no conversation at all: nothing to save.
  expect(movePin(PINS, [], "a:a1", 0)).toBeNull();
  expect(movePin(PINS, [], "a:zz", 0)).toBeNull();
  expect(movePin(PINS, [], "junk", 0)).toBeNull();
  expect(movePin({ agents: [], channels: [], people: [] }, [], "a:a1", 0)).toBeNull();
});

test("every move of every pin keeps the same pins, each once, with the moved one where it was put", () => {
  const keys = pinnedOrder(PINS);
  for (const key of keys)
    for (let to = 0; to < keys.length; to++) {
      const moved = movePin(PINS, [], key, to);
      if (keys.indexOf(key) === to) {
        expect(moved).toBeNull();
        continue;
      }
      if (!moved) throw new Error(`${key} to ${to} wasn't moved`);
      expect(moved.pinOrder[to]).toBe(key);
      expect([...moved.pinOrder].sort()).toEqual([...keys].sort());
      expect(moved.pinOrder.filter((k) => k !== key)).toEqual(keys.filter((k) => k !== key));
      // The strip read back from what is saved is the strip that was made.
      expect(pinnedOrder(moved.pins, moved.pinOrder)).toEqual(moved.pinOrder);
      expect(pinnedOrder(moved.pins)).toHaveLength(keys.length);
    }
});

test("a conversation pinned at a place of the strip stands there; a full list refuses it", () => {
  expect(pinAt(PINS, [], "a:a3", 2)).toEqual({
    pins: { ...PINS, agents: ["a1", "a2", "a3"] },
    pinOrder: ["a:a1", "a:a2", "a:a3", "p:u1", "c:c1"],
  });
  expect((pinAt(PINS, [], "p:u2", 0) as { pinOrder: string[] }).pinOrder).toEqual([
    "p:u2",
    "a:a1",
    "a:a2",
    "p:u1",
    "c:c1",
  ]);
  // At the end, and no further.
  expect((pinAt(PINS, [], "c:c2", 99) as { pinOrder: string[] }).pinOrder).toEqual([
    "a:a1",
    "a:a2",
    "p:u1",
    "c:c1",
    "c:c2",
  ]);
  // The first pin of all.
  expect(pinAt({ agents: [], channels: [], people: [] }, [], "c:c1", 0)).toEqual({
    pins: { agents: [], channels: ["c1"], people: [] },
    pinOrder: ["c:c1"],
  });
  // Its list holds the limit: refused, whatever room the other lists have.
  const full = { ...PINS, agents: Array.from({ length: SIDEBAR_PIN_LIMIT }, (_, i) => `a${i}`) };
  expect(pinAt(full, [], "a:new", 0)).toBe("full");
  expect(pinAt(full, [], "p:u2", 0)).not.toBe("full");
  // Already pinned: moved there (nothing to save when it is there already). No conversation: nothing.
  expect((pinAt(PINS, [], "c:c1", 0) as { pinOrder: string[] }).pinOrder).toEqual(["c:c1", "a:a1", "a:a2", "p:u1"]);
  expect(pinAt(PINS, [], "a:a1", 0)).toBeNull();
  expect(pinAt(PINS, [], "junk", 0)).toBeNull();
});

test("a conversation taken off the strip leaves the others where they are", () => {
  expect(unpinKey(PINS, ["c:c1", "a:a2", "p:u1", "a:a1"], "a:a2")).toEqual({
    pins: { ...PINS, agents: ["a1"] },
    pinOrder: ["c:c1", "p:u1", "a:a1"],
  });
  // A strip nobody arranged stays one: no order is made up for it.
  expect(unpinKey(PINS, [], "p:u1")).toEqual({ pins: { ...PINS, people: [] }, pinOrder: [] });
  expect(unpinKey(PINS, [], "p:nobody")).toBeNull();
  expect(unpinKey(PINS, [], "junk")).toBeNull();
});

test("Desfazer in a strip the person arranged puts the agent back beside the one it stood next to", () => {
  const view = {
    ...SIDEBAR_VIEW_DEFAULT,
    pins: { agents: ["a", "c"], channels: ["x"], people: [] },
    pinOrder: ["c:x", "a:a", "a:c"],
  };
  // Between the two it was between.
  expect(repinAgent(view, "b", 1).pinOrder).toEqual(["c:x", "a:a", "a:b", "a:c"]);
  // The last of the agents: after the one before it.
  expect(repinAgent(view, "d", 2).pinOrder).toEqual(["c:x", "a:a", "a:c", "a:d"]);
  // The place it still holds (the server has not answered the move yet) is its place.
  const held = { ...view, pinOrder: ["a:b", "c:x", "a:a", "a:c"] };
  expect(repinAgent(held, "b", 1).pinOrder).toEqual(["a:b", "c:x", "a:a", "a:c"]);
  // No order given, or none of its neighbours placed: it stands with the pins that have no place.
  expect(repinAgent({ ...view, pinOrder: [] }, "b", 1).pinOrder).toEqual([]);
  expect(repinAgent({ ...view, pinOrder: ["c:x"] }, "b", 1).pinOrder).toEqual(["c:x"]);
});

test("a place among the faces shown is a place among every pin: one with no face keeps its own", () => {
  // `p:u9` is pinned and has no conversation to show: the strip shows three faces of the four pins.
  const order = ["a:a1", "p:u9", "a:a2", "c:c1"];
  const shown = ["a:a1", "a:a2", "c:c1"];
  const moved = (key: string, to: number) => {
    const rest = order.filter((k) => k !== key);
    const at = placeAmong(order, shown, key, to);
    return [...rest.slice(0, at), key, ...rest.slice(at)];
  };
  // Before the face that then follows it.
  expect(moved("c:c1", 1)).toEqual(["a:a1", "p:u9", "c:c1", "a:a2"]);
  expect(moved("c:c1", 0)).toEqual(["c:c1", "a:a1", "p:u9", "a:a2"]);
  // Past the last face shown: right after it.
  expect(moved("a:a1", 2)).toEqual(["p:u9", "a:a2", "c:c1", "a:a1"]);
  expect(moved("a:a1", 99)).toEqual(["p:u9", "a:a2", "c:c1", "a:a1"]);
  // A conversation not pinned yet, coming in among the faces.
  expect(moved("a:new", 1)).toEqual(["a:a1", "p:u9", "a:new", "a:a2", "c:c1"]);
  expect(moved("a:new", 3)).toEqual(["a:a1", "p:u9", "a:a2", "c:c1", "a:new"]);
  // No face shown at all: the end. Every pin shown: the place itself, whatever is moved.
  expect(placeAmong(order, [], "a:new", 0)).toBe(4);
  for (const key of order) for (let to = 0; to < order.length; to++) expect(placeAmong(order, order, key, to)).toBe(to);
});
