import { describe, expect, test } from "bun:test";
import type { RunUsage } from "../src/api/types";
import { groupRuns, RUN_USAGE_PERIODS, runsTotals, runUsageRange } from "../src/lib/run-usage";

const run = (
  id: string,
  over: Partial<RunUsage> & { tokens?: [number, number, number, number]; cost?: number | null } = {},
) => {
  const [i, o, r, w] = over.tokens ?? [100, 10, 1000, 50];
  return {
    runId: id,
    agentId: over.agentId ?? "a1",
    agentName: "Ana",
    agentHandle: "ana",
    status: "done",
    background: false,
    createdAt: over.createdAt ?? "2026-12-10T10:00:00.000Z",
    finishedAt: null,
    place: null,
    task: over.task ?? null,
    handoff: over.handoff ?? null,
    hidden: false,
    toolCalls: 0,
    usage: {
      tokens: i + o + r + w,
      inputTokens: i,
      outputTokens: o,
      cacheReadTokens: r,
      cacheWriteTokens: w,
      costUsd: over.cost === undefined ? 0.5 : over.cost,
      estimated: false,
      calls: 1,
      models: [],
    },
  } satisfies RunUsage;
};

describe("usage by run", () => {
  test("a period is from and to, last month whole", () => {
    const now = new Date("2026-12-11T15:00:00.000Z");
    expect(runUsageRange("lastMonth", now)).toEqual({
      from: "2026-11-01T00:00:00.000Z",
      to: "2026-12-01T00:00:00.000Z",
    });
    expect(runUsageRange("month", now).from).toBe("2026-12-01T00:00:00.000Z");
    expect(runUsageRange("last7", now).from).toBe("2026-12-04T15:00:00.000Z");
    const today = runUsageRange("today", now);
    expect(new Date(today.from).getTime()).toBeLessThanOrEqual(now.getTime());
    expect(now.getTime() - new Date(today.from).getTime()).toBeLessThan(24 * 3600_000);
    expect(RUN_USAGE_PERIODS.every((p) => runUsageRange(p, now).to <= now.toISOString())).toBe(true);
  });

  test("runs keep the four kinds apart, newest first", () => {
    const lines = groupRuns([run("r1"), run("r2", { createdAt: "2026-12-10T11:00:00.000Z" })], "run");
    expect(lines.map((l) => l.run?.runId)).toEqual(["r2", "r1"]);
    expect(lines[0]?.totals).toEqual({
      runs: 1,
      input: 100,
      output: 10,
      cacheRead: 1000,
      cacheWrite: 50,
      total: 1160,
      costUsd: 0.5,
      estimated: false,
    });
  });

  test("by task: the largest first, runs without a task last as one line", () => {
    const t1 = { id: "t1", number: 1, title: "Planilha" };
    const t2 = { id: "t2", number: 2, title: "Relatório" };
    const lines = groupRuns(
      [
        run("r1", { task: t1 }),
        run("r2", { task: t2, tokens: [5000, 10, 0, 0] }),
        run("r3"),
        run("r4", { task: t1, agentId: "a2" }),
        run("r5", { tokens: [9000, 0, 0, 0] }),
      ],
      "task",
    );
    expect(lines.map((l) => l.key)).toEqual(["task:t2", "task:t1", "task:none"]);
    expect(lines[1]?.totals.runs).toBe(2);
    expect(lines[1]?.agentIds).toEqual(["a1", "a2"]);
    expect(lines[1]?.run).toBeNull();
    expect(lines[1]?.runs.map((r) => r.runId)).toEqual(["r1", "r4"]);
    expect(lines[1]?.handoffCount).toBe(0);
  });

  test("by task: tracks constituent runs in chronological order and counts handoffs", () => {
    const t1 = { id: "t1", number: 7, title: "Campanha" };
    const lines = groupRuns(
      [
        run("r-hop", {
          task: t1,
          agentId: "a2",
          createdAt: "2026-12-10T10:15:00.000Z",
          handoff: { fromRunId: "r-root", fromAgentId: "a1", fromAgentName: "Ana", kind: "note" },
        }),
        run("r-root", { task: t1, agentId: "a1", createdAt: "2026-12-10T10:00:00.000Z" }),
      ],
      "task",
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]?.runs.map((r) => r.runId)).toEqual(["r-root", "r-hop"]);
    expect(lines[0]?.handoffCount).toBe(1);
  });

  test("a run without a price leaves the sum without one", () => {
    const lines = groupRuns([run("r1"), run("r2", { cost: null })], "agent");
    expect(lines).toHaveLength(1);
    expect(lines[0]?.totals.costUsd).toBeNull();
    expect(runsTotals([run("r1"), run("r2")]).costUsd).toBe(1);
    expect(runsTotals([]).runs).toBe(0);
  });
});
