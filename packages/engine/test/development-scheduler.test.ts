import { describe, expect, test } from "bun:test";
import {
  type DevelopmentJob,
  type DevelopmentProject,
  type DevelopmentScheduleInput,
  scheduleDevelopment,
} from "../src/development/scheduler";

function project(projectId: string, capacity = 3, orgId = "org"): DevelopmentProject {
  return { orgId, projectId, capacity, repoIds: ["repo"] };
}

function job(projectId: string, missionId: string, overrides: Partial<DevelopmentJob> = {}): DevelopmentJob {
  return { orgId: "org", projectId, missionId, repoId: "repo", checkoutId: missionId, mode: "write", ...overrides };
}

function schedule(queued: DevelopmentJob[], overrides: Partial<DevelopmentScheduleInput> = {}) {
  return scheduleDevelopment({
    capacity: 4,
    projects: [project("a"), project("b"), project("c")],
    running: [],
    queued,
    ...overrides,
  });
}

describe("development admission", () => {
  test("one turn per project, oldest eligible job first, without mutating the input", () => {
    const a1 = job("a", "1"),
      a2 = job("a", "2"),
      b1 = job("b", "3"),
      b2 = job("b", "4"),
      c1 = job("c", "5");
    const queued = Object.freeze([a1, a2, b1, b2, c1]);
    const projects = Object.freeze([project("c"), project("b"), project("a")]);
    const input = { projects, queued, running: [], capacity: 4 };
    const result = scheduleDevelopment(input);
    expect(result.selected).toEqual([a1, b1, c1, a2]);
    expect(result.waiting).toEqual([{ job: b2, reason: "global_capacity" }]);
    expect(result.afterProject).toEqual({ orgId: "org", projectId: "a" });
    expect(scheduleDevelopment(input)).toEqual(result);
  });

  test("a single free slot rotates even with continuous arrivals and a removed cursor project", () => {
    const queued = [job("a", "1"), job("b", "2"), job("c", "3")];
    const first = schedule(queued, { capacity: 1 });
    const second = schedule(queued, { capacity: 1, afterProject: first.afterProject });
    const third = schedule(queued, {
      capacity: 1,
      afterProject: second.afterProject,
      projects: [project("c"), project("a")],
    });
    const fourth = schedule(queued, { capacity: 1, afterProject: third.afterProject });
    expect([first, second, third, fourth].flatMap((x) => x.selected.map((j) => j.projectId))).toEqual([
      "a",
      "b",
      "c",
      "a",
    ]);
  });

  test("running jobs count against both budgets and a paused project does not block others", () => {
    const one = job("a", "1"),
      two = job("b", "2"),
      three = job("c", "3"),
      four = job("c", "4");
    const result = schedule([one, two, three, four], {
      capacity: 2,
      running: [job("a", "0")],
      projects: [project("a", 1), project("b", 0), project("c")],
    });
    expect(result.selected).toEqual([three]);
    expect(result.waiting).toEqual([
      { job: one, reason: "project_capacity" },
      { job: two, reason: "project_capacity" },
      { job: four, reason: "global_capacity" },
    ]);
    const paused = schedule([one], { capacity: 0, afterProject: result.afterProject });
    expect(paused.afterProject).toEqual(result.afterProject);
    expect(paused.selected).toEqual([]);
  });

  test("a revoked project keeps its reservations until the executor confirms release", () => {
    const active = job("removed", "0");
    const blocked = job("b", "2", { checkoutId: "0" });
    const result = schedule([blocked, job("a", "1"), job("c", "3")], { running: [active], capacity: 2 });
    expect(result.selected).toEqual([job("a", "1")]);
    expect(schedule([blocked], { running: [active] }).waiting).toEqual([{ job: blocked, reason: "checkout_busy" }]);
  });

  test("a blocked writer drains readers without stalling unrelated work", () => {
    const reader = job("a", "read", { checkoutId: "shared", mode: "read" });
    const writer = job("a", "write", { checkoutId: "shared" });
    const late = job("a", "late", { checkoutId: "shared", mode: "read" });
    const independent = job("a", "free");
    const first = schedule([reader, writer, late, independent]);
    expect(first.selected).toEqual([reader, independent]);
    expect(first.waiting).toEqual([writer, late].map((job) => ({ job, reason: "checkout_busy" })));
    expect(schedule([writer, late], { running: [reader] }).selected).toEqual([]);
    expect(schedule([writer, late]).selected).toEqual([writer]);
    expect(schedule([late], { running: [writer] }).selected).toEqual([]);
  });

  test("readers share only within a project and repository, writes are exclusive across the pool", () => {
    const read = { mode: "read", checkoutId: "same" } as const;
    const active = job("a", "0", read);
    const another = job("a", "1", read);
    const projects = [{ ...project("a", 10), repoIds: ["repo", "other"] }, project("b"), project("a", 1, "other")];
    const result = schedule(
      [
        another,
        job("a", "2", { ...read, repoId: "other" }),
        job("b", "3", read),
        job("a", "4", { ...read, orgId: "other" }),
        job("b", "5", { checkoutId: "same" }),
      ],
      { projects, running: [active] },
    );
    expect(result.selected).toEqual([another]);
    expect(result.waiting.map((x) => x.reason)).toEqual(Array(4).fill("checkout_busy"));
    expect(
      schedule([job("a", "6", { checkoutId: "same" }), job("b", "7", { checkoutId: "same" })]).selected,
    ).toHaveLength(1);
  });

  test("project, organization and exact repository grants are all mandatory", () => {
    const projects = [project("a"), { ...project("b"), repoIds: [] }];
    const result = schedule(
      [
        job("a", "1", { orgId: "other" }),
        job("b", "2"),
        job("a", "3", { repoId: "Repo" }),
        job("c", "4"),
        job("a", "5", { mode: "other" as "read" }),
        job("a", "6", { checkoutId: " " }),
      ],
      { projects },
    );
    expect(result.selected).toEqual([]);
    expect(result.rejected.map((x) => x.reason)).toEqual([
      "project_denied",
      "repo_denied",
      "repo_denied",
      "project_denied",
      "invalid_job",
      "invalid_job",
    ]);
  });

  test("deduplicate within the tenant, including running missions and repeated queue references", () => {
    const a = job("a", "same");
    const other = job("a", "same", { orgId: "other", checkoutId: "different" });
    const result = schedule([a, job("b", "same"), other], {
      projects: [project("a"), project("b"), project("a", 1, "other")],
    });
    expect(result.selected).toEqual([a, other]);
    expect(result.rejected.map((r) => r.reason)).toEqual(["duplicate_mission"]);
    expect(schedule([a], { running: [a] }).selected).toEqual([]);
    const blocked = schedule([a, a], { capacity: 0 });
    expect(blocked.rejected).toHaveLength(1);
    expect(blocked.waiting).toHaveLength(1);
  });

  test("fail closed on invalid capacity, duplicated binding or inconsistent active locks", () => {
    for (const capacity of [-1, 0.5, Number.NaN, Infinity]) {
      expect(() => schedule([], { capacity })).toThrow();
      expect(() => schedule([], { projects: [project("a", capacity)] })).toThrow();
    }
    expect(() => schedule([], { projects: [project("a"), project("a")] })).toThrow();
    expect(() => schedule([], { running: [job("a", "0"), job("a", "1", { checkoutId: "0" })] })).toThrow();
  });
});

test("six lanes in two tenants finish 600 admissions under contention", () => {
  const projects = ["red", "blue"].flatMap((org) => [1, 2, 3].map((n) => project(String(n), n, org)));
  const work = projects.flatMap((p) =>
    Array.from({ length: 100 }, (_, i) =>
      job(p.projectId, `${p.projectId}-${i}`, {
        orgId: p.orgId,
        checkoutId: `${p.orgId}/${p.projectId}/${i % 3}`,
        mode: i % 2 === 0 ? "write" : "read",
      }),
    ),
  );
  let queued = work.slice(),
    running: DevelopmentJob[] = [];
  const seen = new Set<string>();
  let cursor: DevelopmentScheduleInput["afterProject"] = null;
  for (let tick = 0; queued.length && tick < 1000; tick++) {
    const plan = schedule(queued, { capacity: 5, projects, running, afterProject: cursor });
    expect(plan.rejected).toHaveLength(0);
    cursor = plan.afterProject;
    queued = plan.waiting.map((w) => w.job);
    for (const j of plan.selected) {
      const key = JSON.stringify([j.orgId, j.missionId]);
      expect(seen.has(key)).toBe(false);
      seen.add(key);
      for (const old of running)
        if (old.checkoutId === j.checkoutId) expect([old.mode, j.mode]).toEqual(["read", "read"]);
      running.push(j);
    }
    expect(running.length).toBeLessThanOrEqual(5);
    for (const p of projects)
      expect(running.filter((j) => j.orgId === p.orgId && j.projectId === p.projectId).length).toBeLessThanOrEqual(
        p.capacity,
      );
    running.splice(0, 1 + (tick % 3));
  }
  expect(seen.size).toBe(work.length);
});

test("rotation never lets a newer reader extend an older writer's wait across projects", () => {
  const active = job("b", "active", { checkoutId: "x", mode: "read" });
  const writer = job("a", "writer", { checkoutId: "x" });
  const late = job("b", "late", { checkoutId: "x", mode: "read" });
  const other = job("a", "other");
  const turn = { afterProject: project("a"), running: [active] };
  const first = schedule([writer, late, other], turn);
  const full = { ...turn, running: [active, other], projects: [project("a", 1), project("b")] };
  expect(schedule([writer, late], full).selected).toEqual([]);
  expect(first.selected).toEqual([other]);
  expect(schedule([writer, late], { afterProject: first.afterProject }).selected).toEqual([writer]);
  expect(schedule([writer, late], { ...turn, projects: [project("a", 0), project("b")] }).selected).toEqual([late]);
});
