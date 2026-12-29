import { expect, test } from "bun:test";
import { array, exhaust, forAll, int, pick, product, record, string } from "@dougbot/ui/testing/property";
import { standingActive } from "../src/lib/billing";
import { teamThinks } from "../src/lib/no-ai";
import { firstJob, firstRunFlow, firstRunScreen, onboardingStepOf, railState, stepIndex } from "../src/lib/onboarding";
import { beatRow, firstRunBeats } from "../src/lib/setup-checklist";

const flags = [false, true];
const names = ["workspace", "agents", "plan", "ai", "team", "done"] as const;
const legacy = new Map<string, (typeof names)[number]>([
  ["context", "workspace"],
  ["import", "workspace"],
  ["brand", "agents"],
  ["computer", "plan"],
]);

test("old and arbitrary server names always resolve to a valid step and its index", () => {
  function check(raw: string) {
    const name = legacy.get(raw) ?? names.find((id) => id === raw) ?? "done";
    expect(onboardingStepOf(raw)).toBe(name);
    expect(names[stepIndex(raw)]).toBe(name);
  }
  for (const raw of [...names, ...legacy.keys(), ...Object.getOwnPropertyNames(Object.prototype)]) check(raw);
  forAll(string(), check);
});

test("435235e750, 4fa3083c20, be4cece9c1: resume at the first unanswered step, with only the initial payment holding setup", () => {
  const states = product(
    [null, "org"],
    [" \n", "company"],
    flags,
    [0, 3],
    flags,
    ["active", "hold", "suspended"] as const,
    [null, "payment", "unpaid", "ended", "trust"],
    [null, ...names] as const,
    flags,
    [undefined, false, true],
  );
  exhaust(states, ([orgId, context, personal, team, billing, state, reason, passed, localOnly, thinks]) => {
    const standing = { state, reason };
    expect(standingActive(standing)).toBe(state === "active");
    const funnel = passed === null ? null : { thinks, passed, localOnly };
    const input = { orgId, personal, team, context, billingUrl: billing ? "url" : null, standing, funnel };
    const rail = railState({ ...input, picked: null });
    const waiting = orgId === null ? billing : state === "hold" && reason === "payment";
    const solo = team === 0 && (passed === "agents" || passed === "plan");
    const people = !!funnel && !personal && !localOnly && !solo;
    const aiDone = thinks || passed === "ai" || passed === "team" || passed === "done";
    const invited = passed === "team" || passed === "done";
    const pending = {
      name: !orgId || (!personal && !context.trim()),
      team: !team && (!passed || passed === "workspace"),
      plan: waiting,
      ai: !!funnel && !aiDone,
      people: people && !invited,
    };
    const next =
      orgId && !funnel && personal
        ? "open"
        : ((["name", "team", "plan", "ai", "people"] as const).find((k) => pending[k]) ?? "open");
    expect(rail.at).toBe(next);
    expect(rail.waitsForPlan).toBe(waiting);
    expect(rail.steps.includes("people")).toBe(people);
    expect(rail.steps.includes("team")).toBe(!solo);
    expect(rail.steps.includes("plan")).toBe(waiting || passed === "plan" || (billing && (passed === "ai" || invited)));
    expect(rail.reached).toBe(rail.at === "open" ? rail.steps.length : rail.steps.indexOf(rail.at));
    expect(rail.steps[rail.index]).toBe(rail.step);
    expect(rail.index).toBeGreaterThanOrEqual(0);
    if (rail.at !== "open") expect(rail.step).toBe(rail.at);
  });
});

test("going back only selects an answered screen and never changes progress", () => {
  exhaust(
    product(names, [0, 2], flags, flags, ["name", "team", "plan", "ai", "people"] as const),
    ([passed, team, personal, thinks, picked]) => {
      const data = {
        orgId: "org",
        standing: undefined,
        billingUrl: "url",
        context: "company",
        team,
        personal,
        funnel: { thinks, passed },
      };
      const base = railState({ ...data, picked: null });
      const back = railState({ ...data, picked });
      const index = base.steps.slice(0, base.reached).indexOf(picked);
      expect(back).toEqual({ ...base, ...(index < 0 ? {} : { index, step: picked }) });
      const screens = firstRunFlow(base.steps, personal);
      expect(base.steps.slice(1).map((s) => firstRunScreen(s, true, false))).toEqual(screens.slice(personal ? 1 : 2));
      expect(screens.includes("company")).toBe(!personal);
    },
  );
});

test("the first routine and AI status win, even with repeated ids, partial reads and new query results", () => {
  const id = pick(["a", "b", "constructor", "__proto__", "x"]);
  const row = record({ agentId: id, name: string(), state: pick(["ready", "waiting", "no_ai"] as const) });
  forAll(record({ rows: array(row, { max: 70 }), ids: array(id) }), ({ rows, ids }) => {
    for (const agents of [rows, rows.toReversed()]) {
      const matches = ids.map((id) => agents.find((a) => a.agentId === id));
      const expected = matches.includes(undefined)
        ? undefined
        : matches.length > 0 && matches.every((m) => m?.state !== "no_ai");
      expect(teamThinks(ids, { agents, any: agents.some((a) => a.state !== "no_ai") })).toBe(expected);
      expect(ids.map((id) => firstJob({ id, role: "fallback" }, agents))).toEqual(
        matches.map((m) => m?.name ?? "fallback"),
      );
    }
  });
});

test("865b07a0ae: inviting and joining have distinct messages on the same row", () => {
  forAll(record({ members: int(1, 100), invited: int(0, 100) }), (counts) => {
    const beats = firstRunBeats(["plan", "people"], counts);
    expect(beats.map(beatRow)).toEqual(["people"]);
    expect(beats).toEqual([counts.members === 1 && counts.invited > 0 ? "invited" : "people"]);
  });
});
