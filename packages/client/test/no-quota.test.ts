import { describe, expect, test } from "bun:test";
import type { Agent, AgentSetupResult, AgentStatus, AiAccounts, AiLimit, PlanUsage } from "../src/api/types";
import {
  movers,
  quotaPreview,
  quotaSelection,
  quotaTargets,
  stuckAgents,
  targetHelps,
  toggleQuotaAgent,
} from "../src/lib/no-quota";

const NOW = Date.parse("2026-11-28T12:00:00Z");
const LATER = "2026-11-28T18:00:00.000Z";
const ME = "u-me";

const agent = (id: string, over: Partial<Agent> = {}): Agent =>
  ({
    id,
    name: id,
    handle: id,
    model: "auto",
    ownerUserId: ME,
    canManage: true,
    builtin: null,
    brain: { kind: "claude_code", model: "Sonnet", computer: "Mac", account: "Claude Max" },
    ...over,
  }) as unknown as Agent;

const status = (agentId: string, kind: string | null, presence: AgentStatus["presence"] = "out"): AgentStatus => ({
  agentId,
  presence,
  status: kind
    ? { by: "auto", text: null, kind: kind as never, subject: null, emoji: null, until: LATER }
    : { by: "self", text: "De férias", kind: null, subject: null, emoji: null, until: null },
  activeAt: null,
});

const usage = (used: number): PlanUsage => ({
  windows: [{ kind: "five_hour", usedPercent: used, resetsAt: LATER }],
  source: "probe",
  at: new Date(NOW).toISOString(),
});

describe("stuckAgents", () => {
  test("lists out of office and waiting agents, plan or budget, with when they come back", () => {
    const list = stuckAgents(
      [agent("ana"), agent("bia", { brain: { kind: "model", model: null } }), agent("caio"), agent("duda")],
      [status("ana", "out_of_plan"), status("bia", "out_of_budget"), status("caio", "task", "busy")],
      [],
      ME,
      NOW,
    );
    expect(list.map((s) => [s.agent.id, s.reason, s.account?.title ?? null, s.until])).toEqual([
      ["ana", "plan", "Claude Max", LATER],
      ["bia", "budget", null, LATER],
    ]);
  });

  test("an agent stopped on an account at its limit is listed by that account, even at work", () => {
    const limit = {
      id: "e1",
      accountId: "acc",
      machineId: "m1",
      kind: "claude_code",
      provider: null,
      label: "Claude",
      plan: "max",
      until: LATER,
      since: new Date(NOW).toISOString(),
      mine: true,
      agents: [{ id: "ana", name: "ana" }],
      backup: null,
    } satisfies AiLimit;
    const [s] = stuckAgents([agent("ana")], [status("ana", "task", "busy")], [limit], ME, NOW);
    expect(s?.account).toEqual({ mark: "claude_code", title: "Claude Max" });
    expect(s?.until).toBe(LATER);
  });

  test("out with its own words: the brain says which limit", () => {
    const list = stuckAgents(
      [agent("ana"), agent("bia", { brain: { kind: "model", model: null } })],
      [status("ana", null), status("bia", null)],
      [],
      ME,
      NOW,
    );
    expect(list.map((s) => [s.agent.id, s.reason])).toEqual([
      ["ana", "plan"],
      ["bia", "budget"],
    ]);
  });

  test("86d4265ed3 limits the list to agents the viewer can change and always excludes the right hand", () => {
    const agents = [
      agent("managed", { ownerUserId: "u-other" }),
      agent("doug", { builtin: "right_hand" }),
      agent("mine", { canManage: false }),
      agent("edit", { canManage: false, canEdit: true, ownerUserId: "u-other" }),
    ];
    for (const kind of ["out_of_plan", "out_of_budget", "waiting_plan", "waiting_budget"]) {
      const statuses = agents.map((a) => status(a.id, kind, kind.startsWith("out_") ? "out" : "busy")).reverse();
      const listed = (viewer: string | null) => stuckAgents(agents, statuses, [], viewer, NOW).map((s) => s.agent.id);
      expect(listed(ME)).toEqual(["managed", "mine"]);
      expect(listed(null)).toEqual(["managed"]);
    }
  });

  test("a passed reset reads as not known", () => {
    const past = { ...status("ana", "out_of_plan") };
    if (past.status) past.status.until = "2026-11-28T11:00:00.000Z";
    expect(stuckAgents([agent("ana")], [past], [], ME, NOW)[0]?.until).toBeNull();
  });
});

describe("quotaTargets", () => {
  const account = (id: string, used: number | null, over: Partial<AiAccounts["accounts"][number]> = {}) =>
    ({
      id,
      kind: "claude_code",
      label: "Claude",
      email: null,
      plan: "pro",
      status: "active",
      ownerId: ME,
      ownerName: "Gabi Souza",
      mine: true,
      usedBy: [],
      usage: used === null ? null : usage(used),
      provider: null,
      keyHint: null,
      machineId: "m1",
      computer: "Mac",
      ...over,
    }) as AiAccounts["accounts"][number];
  const ai: Pick<AiAccounts, "accounts" | "computers"> = {
    accounts: [
      account("full", 100),
      account("busy", 60),
      account("free", 10),
      account("out", 0, { status: "signed_out" }),
      account("theirs", 20, {
        mine: false,
        ownerId: "u-other",
        serves: "everyone",
        ownerName: "Rui Lima",
        machineId: "m2",
        computer: "PC",
      }),
    ],
    computers: [
      {
        machineId: "m1",
        name: "Mac",
        online: true,
        mine: true,
        canAdd: true,
        keys: true,
        brains: { claude_code: true, codex: true },
        own: { codex: { plan: "plus", usage: usage(30) } },
      },
    ],
  };
  const own = (kind: string, plan: string | null) => `${kind}:${plan}`;

  test("places with room, plans before the key, the emptiest first", () => {
    const list = quotaTargets(ai, true, own, [], NOW);
    expect(list.map((x) => x.key)).toEqual(["free", "theirs", "m1:codex", "busy", "key"]);
    expect(list.find((x) => x.key === "theirs")?.owner).toBe("Rui");
    expect(list.find((x) => x.key === "free")?.setup).toEqual({
      brain: "claude_code",
      machineId: "m1",
      account: "free",
      model: null,
    });
    expect(list.at(-1)?.setup).toEqual({ brain: "model", model: "auto" });
  });

  test("the computer the stuck agents think on comes first", () => {
    const stuck = stuckAgents(
      [agent("ana", { brain: { kind: "claude_code", model: null, computer: "PC" } })],
      [status("ana", "out_of_plan")],
      [],
      ME,
      NOW,
    );
    expect(quotaTargets(ai, false, own, stuck, NOW)[0]?.key).toBe("theirs");
  });

  test("no key, no key place", () => {
    expect(quotaTargets(ai, false, own, [], NOW).some((x) => x.kind === "key")).toBe(false);
  });

  test("a key doesn't lift a spent budget", () => {
    expect(targetHelps({ kind: "key" }, { reason: "budget" })).toBe(false);
    expect(targetHelps({ kind: "account" }, { reason: "budget" })).toBe(true);
    expect(targetHelps({ kind: "key" }, { reason: "plan" })).toBe(true);
  });

  test("614a25775d only plan windows and explicit refusals limit account and computer targets", () => {
    for (const used of [0, 20, 99, 100]) {
      for (const limited of [false, true]) {
        const reading = { ...usage(used), limited };
        reading.windows.unshift({ kind: "other", label: "Claude and GPT models · 7d", usedPercent: 100 });
        const accounts = [account("other", 30), account("plan", null, { usage: reading })];
        const computers = ai.computers.map((c) => ({ ...c, own: { codex: { usage: reading } } }));
        const keys = quotaTargets({ accounts, computers }, false, own, [], NOW).map((p) => p.key);
        const available = limited || used === 100 ? [] : ["plan", "m1:codex"];
        expect(keys).toEqual(used < 30 ? [...available, "other"] : ["other", ...available]);
      }
    }
  });

  test("86d4265ed3 155eef9396 selection follows directory order and the switch follows the server's full approvals", () => {
    const ids = ["ana", "bia", "caio", "duda"];
    const agents = ids.map((id) => agent(id));
    const statuses = ids.map((id) => status(id, id === "bia" ? "waiting_budget" : "waiting_plan"));
    const stuck = stuckAgents(agents, statuses, [], ME, NOW);
    const targets = quotaTargets(ai, true, own, stuck, NOW);
    const preview: AgentSetupResult[] = [
      { agentId: "gone", status: "applied" },
      { agentId: "duda", status: "applied", keeps: { account: null } },
      { agentId: "caio", status: "applied" },
      { agentId: "bia", status: "applied" },
      { agentId: "ana", status: "applied" },
    ];
    for (let mask = 0; mask < 1 << ids.length; mask++) {
      const excluded = ids.filter((_, i) => mask & (1 << i));
      const off = new Set(excluded);
      for (const id of ids) {
        const tapped = toggleQuotaAgent(off, id);
        expect(tapped.has(id)).toBe(!off.has(id));
        expect(toggleQuotaAgent(off, id, off.has(id))).toEqual(tapped);
        expect(toggleQuotaAgent(tapped, id)).toEqual(off);
        expect(toggleQuotaAgent(tapped, id, off.has(id))).toEqual(tapped);
      }
      expect(off).toEqual(new Set(excluded));
      for (const key of [null, "gone", "theirs", "m1:codex", "key"]) {
        const { target, asked } = quotaSelection(targets, key, stuck, off);
        expect(target?.key).toBe(key === "gone" || key === null ? "free" : key);
        const eligible = ids.filter((id) => !excluded.includes(id) && (key !== "key" || id !== "bia"));
        expect(asked).toEqual(eligible);
        expect(quotaPreview(asked, preview).go).toEqual(eligible.filter((id) => id !== "duda").reverse());
      }
      expect(quotaSelection([], "gone", stuck, off).asked).toEqual([]);
    }
  });
});

describe("movers", () => {
  test("only those that take the place whole", () => {
    const results: AgentSetupResult[] = [
      { agentId: "a", status: "applied" },
      { agentId: "b", status: "applied", keeps: { account: "Claude do Rui" } },
      { agentId: "c", status: "skipped", reason: "other_computer" },
      { agentId: "d", status: "same" },
    ];
    expect(movers(results)).toEqual(["a"]);
  });
});
