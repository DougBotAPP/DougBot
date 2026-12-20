import { expect, test } from "bun:test";
import type { Mission, MissionEligibleAgent } from "@dougbot/client";
import {
  blockedReason,
  boundFolder,
  crewPayload,
  projectAgents,
  reviewedPlan,
  roles,
  setRouting,
  showEditor,
  toggleCrew,
} from "../../src/features/issues/cooking";

const machine = { id: "box", online: true, executors: ["agent"] };
const agent = {
  agentId: "dev",
  eligible: true,
  machine,
  executors: ["agent"],
  projectFolders: ["a", "b"],
} as unknown as MissionEligibleAgent;
const proposal = {
  role: "owner",
  canAct: true,
  status: "proposed",
  repoDir: "a",
  machine,
  agentId: "dev",
  executor: "agent",
  commandApproval: "always",
  plan: { total: 1, items: [{ status: "pending" }] },
} as unknown as Mission;

test("a developer can serve multiple allowed projects without gaining access to others", () => {
  const team = [agent, { ...agent, eligible: false }, { ...agent, machine: null }];
  for (const folder of ["a", "b"]) expect(projectAgents(team, folder)).toEqual([agent]);
  expect(projectAgents(team, "c")).toEqual([]);
});
test("review requires the assigned developer, exact folder and machine", () => {
  expect(reviewedPlan(proposal, "a", agent)).toBe(true);
  expect(reviewedPlan(proposal, "b", agent)).toBe(false);
  expect(reviewedPlan(proposal, "a", undefined)).toBe(false);
  expect(reviewedPlan(proposal, "a", { ...agent, agentId: "other" })).toBe(false);
  expect(reviewedPlan({ ...proposal, machine: { ...machine, online: false } } as unknown as Mission, "a", agent)).toBe(
    false,
  );
});
test("empty or incomplete plans cannot start", () => {
  for (const total of [0, 2])
    expect(reviewedPlan({ ...proposal, plan: { ...proposal.plan, total } }, "a", agent)).toBe(false);
});

test("the project ID overrides a display name when a folder was linked", () => {
  const project = { id: "p", name: "Shop" };
  expect(
    boundFolder(project, [
      { projectId: "x", folderId: "wrong" },
      { projectId: "p", folderId: "dev-shop" },
    ]),
  ).toBe("dev-shop");
  expect(boundFolder(project, [])).toBe("shop");
  expect(boundFolder({ ...project, name: `box-${"a".repeat(32)}` }, [])).toBe("");
  expect(boundFolder(undefined)).toBe("");
});

test("a blocked first developer cannot prevent server-admitted proposals by another developer", () => {
  expect(blockedReason(true, "agent", 0, 0, 2)).toBe("agent");
  expect(blockedReason(true, undefined, 1, 0, 2)).toBeUndefined();
  expect(blockedReason(true, "team", 0, 0)).toBe("team");
  expect(blockedReason(false, undefined, 1, 0, 2)).toBe("order");
  expect(blockedReason(false, undefined, 0, 2, 2)).toBe("capacity");
});

test("a mission crew accepts all unique specialists and can return to lead only", () => {
  const crew = toggleCrew(toggleCrew(toggleCrew([], "qa"), "review"), "frontend");
  expect(toggleCrew(crew, "backend")).toEqual([...crew, "backend"]);
  expect(roles.reduce(toggleCrew, [] as typeof crew)).toEqual(roles);
  const settings = [{ specialty: "qa", delivery: "code", direction: "Prove it", effort: "high", model: "m" } as const];
  expect(crewPayload(true, roles, false, settings)).toEqual({ crew: roles, crewSettings: settings });
  expect(crewPayload(true, "auto", false, settings)).toEqual({ autoCrew: true, crewSettings: settings });
  expect(crewPayload(true, ["tests"], false, settings)).toEqual({ crew: ["tests"] });
  expect(crewPayload(true, roles, true, settings)).toEqual({});
  expect(toggleCrew(crew, "qa")).toEqual(["review", "frontend"]);
  expect(crewPayload(false, crew)).toEqual({});
  expect(crewPayload(true, [])).toEqual({});
  expect(crewPayload(true, crew)).toEqual({ crew });
  expect(crewPayload(true, "auto")).toEqual({ autoCrew: true });
  expect(crewPayload(true, "auto", true)).toEqual({});
  expect(crewPayload(true, crew, true)).toEqual({});
  expect(crewPayload(false, "auto")).toEqual({});
});

test("specialist routes independently consent to Jev and clear conflicts in the queue payload", () => {
  const initial = { specialty: "qa" as const, model: "gpt-6.3-astra", effort: "high" as const };
  const effort = setRouting(initial, "effort", true);
  expect(effort.jev).toBe("effort");
  expect(effort.model).toBe(initial.model);
  expect(effort.effort).toBeUndefined();
  const both = setRouting(effort, "model", true);
  expect(JSON.parse(JSON.stringify(crewPayload(true, "auto", false, [both])))).toEqual({
    autoCrew: true,
    crewSettings: [{ specialty: "qa", jev: "both" }],
  });
  const model = setRouting(both, "effort", false);
  expect(model.jev).toBe("model");
  expect(setRouting(model, "model", false).jev).toBeUndefined();
  expect(crewPayload(true, ["tests"], false, [model])).toEqual({ crew: ["tests"] });
});

test("switching to a busy project prioritizes missions unless composing", () => {
  expect(showEditor(false, "", false, 2)).toBe(false);
  expect(showEditor(true, "", false, 2)).toBe(true);
  expect(showEditor(false, "Draft", false, 2)).toBe(true);
  expect(showEditor(false, "", false, 0)).toBe(true);
  expect(showEditor(false, "", true, 2)).toBe(true);
});
