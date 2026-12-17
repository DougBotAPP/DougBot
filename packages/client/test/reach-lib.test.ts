import { describe, expect, test } from "bun:test";
import { reachByAccess, reachHandoffs, reachKey, reachOf, reachOpens } from "../src/lib/reach";

describe("reachOf", () => {
  test("keeps well formed entries only", () => {
    const entries = reachOf({
      reach: [{ agentId: "a", handle: "ivo", reason: "not_in_channel", consultationId: "c" }, { agentId: 1 }, null],
    });
    expect(entries.map((e) => e.handle)).toEqual(["ivo"]);
    expect(reachOf({})).toEqual([]);
  });

  test("old messages: a routine that only looked kept the agent out by its access", () => {
    const base = { agentId: "a", handle: "gil", reason: "routine_creator_reach" as const };
    expect(reachByAccess({ ...base, routine: { id: "r", name: "R", creatorUserId: "u", access: "read" } })).toBe(true);
    expect(reachByAccess({ ...base, routine: { id: "r", name: "R", creatorUserId: "u", access: "act" } })).toBe(false);
  });
});

describe("reachKey", () => {
  test("says which line each entry is", () => {
    const base = { agentId: "a", handle: "ivo", reason: "not_in_channel" as const };
    expect(reachKey({ ...base, consultationId: "c" })).toBe("reach.handed");
    expect(reachKey({ ...base, private: true })).toBe("reach.private");
    expect(reachKey({ ...base, noAi: true })).toBe("reach.noAi");
    expect(reachKey({ ...base, reason: "routine_creator_reach", routinePost: true })).toBe("reach.routinePost");
    expect(reachKey({ ...base, reason: "audience" })).toBe("reach.blocked");
  });
});

describe("reachOpens", () => {
  test("a hand-off opens beside the conversation; a private consultation for someone outside the audience doesn't", () => {
    const base = { agentId: "a", handle: "ivo", consultationId: "c" };
    expect(reachOpens({ ...base, reason: "not_in_channel" })).toBe(true);
    expect(reachOpens({ ...base, reason: "audience" })).toBe(false);
    expect(reachOpens({ agentId: "a", handle: "ivo", reason: "not_in_channel" })).toBe(false);
  });
});

test("reachHandoffs: the hand-offs by direct message its reach lines show, not a private consult or a blocked one", () => {
  const meta = {
    reach: [
      { agentId: "a", handle: "a", reason: "not_in_channel", consultationId: "c1" },
      { agentId: "b", handle: "b", reason: "audience", consultationId: "c2" },
      { agentId: "c", handle: "c", reason: "audience" },
    ],
  };
  expect([...reachHandoffs(meta)]).toEqual(["c1"]);
  expect(reachHandoffs(undefined).size).toBe(0);
});
