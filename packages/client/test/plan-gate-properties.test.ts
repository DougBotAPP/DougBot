import { expect, test } from "bun:test";
import { array, bool, forAll, int, pick, tuple } from "@dougbot/ui/testing/property";
import type { TFunction } from "i18next";
import type { AiComputer } from "../src/api/types";
import { BILLING_HOLDS } from "../src/lib/billing";
import { setupView } from "../src/lib/computer";
import { machineForAgent } from "../src/lib/machines";
import {
  allAgents,
  CLOUD_INSTALL_WAIT_MS,
  gateLine,
  kindOf,
  PLAN_CHOICES,
  type PlanGate,
  planGate,
  planGateWithoutAgent,
  planProgress,
  unsupportedGate,
} from "../src/lib/no-ai";
import { isPlanId } from "../src/lib/plans";

// f12e81f9cd, 437cc9bac7, e7eb338223. Rank independently of the order in which the machines API answers.
test("every plan picks the first usable computer, or explains the highest priority fallback", () => {
  forAll(
    tuple(
      pick(PLAN_CHOICES),
      array(tuple(bool, bool, bool, bool, bool, bool, pick(["none", "expired", "paused", "running"])), {
        min: 0,
        max: 64,
      }),
    ),
    ([choice, rows]) => {
      const kind = kindOf(choice);
      const computers: AiComputer[] = rows.map(([online, canAdd, mine, keys, installed, paused], i) => ({
        name: "computer",
        machineId: String(i),
        online,
        canAdd,
        mine,
        keys,
        paused,
        brains: { claude_code: installed, codex: installed, [kind]: installed },
        off: { [kind]: "tool_off" },
      }));
      const machines = rows
        .map((row, i) => ({
          id: String(i),
          pairedBy: i % 9 === 0 ? null : { id: "other", name: "Bia" },
          paused:
            row[6] === "none"
              ? undefined
              : row[6] === "running"
                ? null
                : { until: row[6] === "expired" ? new Date(100).toISOString() : null },
        }))
        .reverse();
      function rank(i: number) {
        const row = rows[i];
        if (!row) throw Error();
        const [online, add, mine, keys, installed, paused, live] = row;
        if (!add) return mine || i % 9 === 0 ? 4 : 5;
        if (!online) return 3;
        if (live === "paused" || (live === "none" && paused)) return 2;
        return installed && (keys || !isPlanId(choice)) ? 0 : 1;
      }
      const i = rows.map((_, i) => i).sort((a, b) => rank(a) - rank(b))[0];
      const result = planGateWithoutAgent({ choice, edition: "selfhost", setup: null, computers, machines, now: 100 });
      if (i === undefined) {
        expect(result).toEqual({ gate: { state: "missing" } });
        return;
      }
      const c = computers[i];
      if (!c) throw Error();
      expect(result.computer).toBe(c);
      const r = rank(i);
      if (r === 1) expect(result.gate).toEqual({ state: "unsupported", reason: c.brains[kind] ? "keys" : "tool_off" });
      else if (r === 4 && c.online) expect(result.gate).toEqual({ state: "unsupported", reason: "runner_old" });
      else expect(result.gate.state).toBe(r === 0 ? "ready" : r === 2 ? "paused" : r === 5 ? "locked" : "offline");
    },
  );
});

test("6e9ff325f8: billing holds precede setup and account reads unless the edition is known to be self-hosted", () => {
  for (const choice of PLAN_CHOICES)
    for (const reason of BILLING_HOLDS)
      for (const edition of ["cloud", null, "selfhost"] as const) {
        const input = { choice, edition, setup: null, standing: { state: "hold" as const, reason } };
        const expected: PlanGate = edition === "selfhost" ? { state: "loading" } : { state: "billing", hold: reason };
        expect(planGate({ ...input, brain: undefined, computer: undefined })).toEqual(expected);
        expect(planGateWithoutAgent({ ...input, computers: undefined }).gate).toEqual(expected);
      }
});

test("an install is overdue at the exact deadline regardless of the clock origin", () => {
  forAll(tuple(pick([0, -1, 1, 1234567]), int(-1, 1)), ([since, offset]) => {
    const setup = setupView({
      mode: "external",
      state: "ready",
      machineId: "m",
      since: new Date(since).toISOString(),
      step: null,
      reason: null,
      requestedAt: null,
      expectedReadyAt: null,
      secondsLeft: null,
      secondsWaited: null,
      notifyByEmail: false,
      specs: null,
    });
    const now = since + CLOUD_INSTALL_WAIT_MS + offset;
    expect(unsupportedGate("not_installed", "cloud", setup, now)).toEqual({
      state: "unsupported",
      reason: "not_installed",
      ...(offset >= 0 ? { overdue: true } : {}),
    });
    expect(unsupportedGate("tool_off", "cloud", setup, now)).toEqual({ state: "unsupported", reason: "tool_off" });
  });
});

// 1ce58ad880, 06841966a9, feeb98292a. A missing kind keeps the workspace's edition until the server identifies the computer.
test("every plan distinguishes an unreported program, a disabled one and an installation in progress", () => {
  const t = ((s: string) => s) as TFunction;
  for (const choice of PLAN_CHOICES)
    for (const edition of ["cloud", "selfhost"] as const)
      for (const machineKind of [undefined, "connected", "host", "managed"] as const) {
        const managed = edition === "cloud" && (machineKind === undefined || machineKind === "managed");
        const kind = kindOf(choice);
        const computer: AiComputer = {
          name: "Mac",
          machineId: "m",
          online: true,
          canAdd: true,
          mine: true,
          keys: true,
          brains: { codex: false, claude_code: false },
        };
        const args = { edition, kind, computer: "Mac", machine: { kind: machineKind } };
        const { gate } = planGateWithoutAgent({ choice, edition: "selfhost", setup: null, computers: [computer] });
        expect(gate).toEqual({ state: "unsupported", reason: "not_reported" });
        expect(gateLine(t, { ...args, gate })).toEqual({ text: "brain.reasons.not_reported", rechecks: true });
        const line = (reason: "tool_off" | "not_installed") =>
          gateLine(t, { ...args, gate: { state: "unsupported", reason } });
        expect(line("tool_off")).toEqual({
          text: managed ? "aiAccounts.connect.needsCloud.toolOff" : "brain.reasons.tool_offOne",
          rechecks: false,
        });
        expect(line("not_installed")).toEqual({
          text: managed ? "aiAccounts.connect.needsCloud.installing" : "brain.reasons.not_installed",
          rechecks: managed,
        });
      }
});

test("late matches take linear machine reads, keep the first duplicate and follow a replaced list", () => {
  for (const n of [24, 50, 500]) {
    let reads = 0;
    const computers: AiComputer[] = Array.from({ length: n }, (_, i) => ({
      machineId: String(i),
      name: "Mac",
      online: true,
      canAdd: true,
      mine: true,
      keys: true,
      brains: { codex: true, claude_code: true },
    }));
    const machines = computers
      .map(({ machineId }) => ({
        get id() {
          reads++;
          return machineId;
        },
        pairedBy: null,
        paused: machineId === String(n - 1) ? null : { until: null },
      }))
      .reverse();
    const input = { choice: "chatgpt" as const, edition: "selfhost" as const, setup: null, computers };
    const duplicate = { id: "0", pairedBy: null, paused: null };
    const list = [...machines, duplicate];
    expect(planGateWithoutAgent({ ...input, machines: list }).computer).toBe(computers[n - 1]);
    expect(reads).toBeLessThanOrEqual(3 * n);
    expect(planGateWithoutAgent({ ...input, machines: [duplicate, ...list] }).computer).toBe(computers[0]);
  }
});

test("the first machine wins for each agent across repeated probes and reordered snapshots", () => {
  const id = pick(["a", "b", "constructor", "__proto__", "missing", ""]);
  forAll(array(array(id, { max: 12 }), { max: 20 }), (groups) => {
    const machines = groups.map((ids, i) => ({ id: String(i), agents: ids.map((id) => ({ id })) }));
    for (const rows of [machines, machines.toReversed(), machines])
      for (const id of ["missing", "b", "", "a", "__proto__", "constructor", "absent"]) {
        expect(machineForAgent(rows, id)).toBe(rows.find((m) => m.agents.some((a) => a.id === id)));
      }
  });
});

test("a team target selection reads each placement at most twice, preserving team order", () => {
  for (const n of [2, 48, 500]) {
    let reads = 0;
    const agents = Array.from({ length: n }, (_, i) => ({ id: String(i) }));
    const machines = [
      {
        id: "server",
        agents: agents.toReversed().map((a) => ({
          get id() {
            reads++;
            return a.id;
          },
        })),
      },
    ];
    const set = allAgents({
      choice: "claude",
      agents,
      aiOf: () => null,
      machineOf: (id) => machineForAgent(machines, id)?.id,
    });
    expect(set).toEqual(agents);
    expect(reads).toBeLessThanOrEqual(2 * n);
  }
});

test("team progress partitions pending, assigned and skipped members and never finishes an empty round", () => {
  forAll(
    tuple(array(tuple(bool, bool, bool), { max: 75 }), bool, bool, bool),
    ([flags, everyone, again, allowSkipAll]) => {
      const agents = flags.map(([done], i) => ({
        id: i === 0 ? "constructor" : i === 1 ? "__proto__" : String(i),
        done,
      }));
      const ids = agents.map((a) => a.id);
      const assigned = ids.filter((_, i) => flags[i]?.[1]);
      const skipped = ids.filter((_, i) => flags[i]?.[2]);
      const result = planProgress(agents, new Set(assigned), new Set(skipped), everyone, again, allowSkipAll);
      const todo = agents.filter((a) => !everyone || !a.done || again || assigned.includes(a.id)).map((a) => a.id);
      const pending = todo.filter((id) => !assigned.includes(id) && !skipped.includes(id));
      expect(result.completed).toEqual(assigned);
      expect(result.todo.map((a) => a.id)).toEqual(todo);
      expect(result.turnAt).toBe(pending.length ? todo.indexOf(pending[0] ?? "") + 1 : 0);
      expect(result.allDone).toBe(todo.length > 0 && pending.length === 0 && (allowSkipAll || assigned.length > 0));
      expect(result.maySkip).toBe(allowSkipAll || assigned.length > 0 || pending.length > 1);
      expect(agents.filter(result.done)).toEqual(agents.filter((a) => (a.done && !again) || assigned.includes(a.id)));
    },
  );
});
