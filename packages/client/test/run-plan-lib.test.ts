import { expect, test } from "bun:test";
import type { ActiveRun, RunPlanItem } from "../src/api/types";
import { planNext, planPosition } from "../src/lib/run-plan";
import { applyChannelEvent, emptyStreams, reconcileRuns } from "../src/realtime/streams";

/**
 * A run's plan in the apps (docs/adr/doug-0055-redesign-vidro.md): `agent.plan` replaces the run's plan whole, a
 * reload brings it back, the pane draws the steps still to come and the working line says where the run is.
 */

type Ev = Parameters<typeof applyChannelEvent>[1];
const base = { channelId: "c1", threadId: "m1", runId: "r1", agentId: "doug" };
const running = { type: "agent.run", ...base, status: "running" } as Ev;
const plan = (...states: RunPlanItem["state"][]): RunPlanItem[] =>
  states.map((state, i) => ({ text: `Passo ${i + 1}`, state }));
const planned = (p: RunPlanItem[]) => ({ type: "agent.plan", ...base, plan: p }) as Ev;

test("agent.plan replaces the run's plan whole; a run not here, or ended, takes none", () => {
  let s = applyChannelEvent(emptyStreams, running);
  s = applyChannelEvent(s, planned(plan("now", "next", "next", "next")));
  s = applyChannelEvent(s, planned(plan("done", "done", "now", "next")));
  expect(s.runs.r1?.plan?.map((p) => p.state)).toEqual(["done", "done", "now", "next"]);
  // A plan for a run this device doesn't hold makes no row.
  expect(applyChannelEvent(emptyStreams, planned(plan("now", "next"))).runs.r1).toBeUndefined();
  const ended = applyChannelEvent(s, { type: "agent.run", ...base, status: "done" } as Ev);
  const after = applyChannelEvent(ended, planned(plan("done", "done", "done", "now")));
  expect(after.runs.r1?.plan?.map((p) => p.state)).not.toEqual(["done", "done", "done", "now"]);
});

test("a reload brings the plan back, and never drops the live one for an older read with none", () => {
  const active = (over: Partial<ActiveRun> = {}): ActiveRun => ({ ...base, status: "running", ...over });
  const fresh = reconcileRuns(emptyStreams, "c1", [active({ plan: plan("done", "done", "now", "next") })]);
  expect(fresh.runs.r1?.plan).toHaveLength(4);
  let s = applyChannelEvent(applyChannelEvent(emptyStreams, running), planned(plan("done", "now")));
  s = reconcileRuns(s, "c1", [active()]);
  expect(s.runs.r1?.plan?.map((p) => p.state)).toEqual(["done", "now"]);
  // A row with no plan yet takes the server's.
  const bare = reconcileRuns(applyChannelEvent(emptyStreams, running), "c1", [active({ plan: plan("now", "next") })]);
  expect(bare.runs.r1?.plan).toHaveLength(2);
});

test("the steps still to come, and where the run is: 3 of 4 on the third step", () => {
  expect(planNext(plan("done", "done", "now", "next")).map((p) => p.text)).toEqual(["Passo 4"]);
  expect(planNext(undefined)).toEqual([]);
  expect(planPosition(plan("done", "done", "now", "next"))).toEqual({ at: 3, of: 4 });
  // Between steps (none under way) it counts the ones done; before any, the first.
  expect(planPosition(plan("done", "done", "next", "next"))).toEqual({ at: 2, of: 4 });
  expect(planPosition(plan("next", "next"))).toEqual({ at: 1, of: 2 });
  expect(planPosition(plan("done", "done"))).toEqual({ at: 2, of: 2 });
  // A single step, or none, has nothing to count.
  expect(planPosition(plan("now"))).toBeNull();
  expect(planPosition(undefined)).toBeNull();
});
