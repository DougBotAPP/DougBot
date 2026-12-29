import { describe, expect, test } from "bun:test";
import type { MachineAccount } from "../src/api/types";
import {
  canAssignAccount,
  ceilingReservedPercent,
  chainRuleKindOf,
  escalationLadderSteps,
  partitionAccountSlots,
} from "../src/lib/ai-cockpit";

function acct(id: string, over: Partial<MachineAccount> = {}): MachineAccount {
  return {
    id,
    kind: "claude_code",
    label: id,
    email: null,
    plan: "max",
    status: "active",
    ownerId: "u1",
    ownerName: "Ana",
    mine: true,
    usedBy: [],
    usage: null,
    provider: null,
    keyHint: null,
    useOrder: null,
    standInEffort: null,
    standInModel: null,
    accountRole: "queue",
    policy: null,
    ...over,
  };
}

describe("ai-cockpit helpers", () => {
  test("assignment never moves a private login or bypasses its owner, status, or chat policy", () => {
    expect(canAssignAccount(acct("free"))).toBe(true);
    expect(canAssignAccount(acct("occupied", { usedBy: ["Ada"] }))).toBe(false);
    expect(canAssignAccount(acct("occupied", { usedByIds: ["ada"] }))).toBe(false);
    const shared = acct("shared", { shared: true, usedBy: ["Ada"] });
    expect(canAssignAccount(shared)).toBe(true);
    expect(canAssignAccount({ ...shared, mine: false })).toBe(false);
    expect(canAssignAccount({ ...shared, status: "signed_out" })).toBe(false);
    expect(canAssignAccount({ ...shared, accountRole: "paused" })).toBe(false);
    expect(canAssignAccount({ ...shared, policy: { allowedOrigins: ["routine", "handoff"] } })).toBe(false);
    expect(canAssignAccount({ ...shared, policy: { allowedOrigins: [] } })).toBe(false);
    expect(canAssignAccount({ ...shared, policy: { allowedOrigins: ["chat"] } })).toBe(true);
  });

  test("partitionAccountSlots separates numbered queue slots, unplaced queue, isolated, and paused", () => {
    const p = partitionAccountSlots([
      acct("r2", { useOrder: 3, accountRole: "queue" }),
      acct("iso", { useOrder: 2, accountRole: "isolated" }),
      acct("r1", { useOrder: 2, accountRole: "queue" }),
      acct("paused", { useOrder: 4, accountRole: "paused" }),
      acct("titular", { useOrder: 1, accountRole: "queue" }),
      acct("unplaced", { useOrder: null, accountRole: "queue" }),
    ]);

    expect(p.queue.map((s) => [s.account.id, s.queueSlot, s.reserveIndex])).toEqual([
      ["titular", 1, null],
      ["r1", 2, 1],
      ["r2", 3, 2],
    ]);
    expect(p.unplacedQueue.map((s) => s.account.id)).toEqual(["unplaced"]);
    expect(p.isolated.map((s) => s.account.id)).toEqual(["iso"]);
    expect(p.paused.map((s) => s.account.id)).toEqual(["paused"]);
  });

  test("escalationLadderSteps classifies active, ceiling, limited, and signed_out slots", () => {
    const now = Date.parse("2026-12-11T12:00:00Z");
    const window = (usedPercent: number) => ({
      source: "probe" as const,
      at: new Date(now).toISOString(),
      limited: false,
      windows: [{ kind: "five_hour" as const, usedPercent, resetsAt: new Date(now + 3600_000).toISOString() }],
    });
    const partitioned = partitionAccountSlots([
      acct("a", { useOrder: 1, policy: { maxWindowPercent: 70 }, usage: window(74) }),
      acct("b", { useOrder: 2, usage: window(91) }),
      acct("c", { useOrder: 3, status: "signed_out" }),
      acct("d", {
        useOrder: 4,
        usage: { source: "probe", at: new Date(now).toISOString(), limited: true, windows: [] },
      }),
      acct("e", { useOrder: 5, policy: { maxWindowPercent: 80 }, usage: window(35) }),
    ]);

    expect(
      escalationLadderSteps(partitioned.queue, now).map((s) => [
        s.account.id,
        s.state,
        s.ceilingPercent,
        s.usedPercent,
      ]),
    ).toEqual([
      ["a", "ceiling", 70, 74],
      ["b", "near", null, 91],
      ["c", "signed_out", null, null],
      ["d", "limited", null, null],
      ["e", "active", 80, 35],
    ]);
  });

  test("a chat-only reserve is next for chat alone; the next account that takes handoffs is named for them", () => {
    const { queue } = partitionAccountSlots([
      acct("chat", { useOrder: 1, policy: { allowedOrigins: ["chat"] } }),
      acct("all", { useOrder: 2 }),
      acct("last", { useOrder: 3 }),
    ]);
    expect(escalationLadderSteps(queue).map((s) => s.nextFor)).toEqual([["chat"], ["routine", "handoff"], []]);
  });

  test("a filtered reserve keeps its position and uses only its selected Antigravity quota", () => {
    const now = Date.parse("2026-12-11T12:00:00Z");
    const a = acct("a", {
      kind: "antigravity",
      useOrder: 4,
      standInModel: "claude-sonnet-4-5",
      usage: {
        source: "probe",
        at: new Date(now).toISOString(),
        limited: true,
        windows: [
          { kind: "seven_day", usedPercent: 100 },
          { kind: "other", label: "Claude and GPT models · 7d", usedPercent: 20 },
        ],
      },
    });
    const [step] = escalationLadderSteps(partitionAccountSlots([a]).queue, now);
    expect(step).toMatchObject({ queueSlot: 4, reserveIndex: 3, state: "active", usedPercent: 20 });
  });

  test("ceilingReservedPercent and chainRuleKindOf return expected values", () => {
    expect(ceilingReservedPercent(70)).toBe(30);
    expect(ceilingReservedPercent(100)).toBe(0);
    expect(ceilingReservedPercent(null)).toBe(0);
    expect(ceilingReservedPercent(10)).toBe(90);

    expect(chainRuleKindOf({ brain: "model", accountPinned: false, brainChain: null })).toBe("api");
    expect(chainRuleKindOf({ brain: "claude_code", accountPinned: true, brainChain: null })).toBe("pinned");
    expect(
      chainRuleKindOf({
        brain: "claude_code",
        accountPinned: false,
        brainChain: { mode: "custom", steps: [{ accountId: "00000000-0000-4000-8000-000000000001" }] },
      }),
    ).toBe("custom");
    expect(
      chainRuleKindOf({
        brain: "claude_code",
        accountPinned: false,
        brainChain: { mode: "queue", followPrimary: true },
      }),
    ).toBe("follow_primary");
    expect(
      chainRuleKindOf({
        brain: "claude_code",
        accountPinned: false,
        brainChain: { mode: "queue", followPrimary: false },
      }),
    ).toBe("account_queue");
  });
});
