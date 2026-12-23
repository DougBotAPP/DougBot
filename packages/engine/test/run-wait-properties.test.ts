import { expect, test } from "bun:test";
import { eq, rowsOf, schema, sql } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import { outageIn, outageQuotaIn, quotaWaitOf } from "../src/agent-work";
import { consultationWait } from "../src/consultations";
import { wakeParkedOnAiChange, wakeParkedOnMessage } from "../src/outage-wake";
import {
  type AgentRun,
  computerWaitOf,
  computerWaitSql,
  outageParkedOf,
  outageParkedSql,
  outageQuotaSql,
  usageWaitOf,
  usageWaitSql,
} from "../src/runs";
import { setup } from "./fixtures";

// b3d668510b. Missing keys and JSON null both represent an absent marker.
test("every wait agrees across the run, receipt, task list and hand-off, including after a retry", async () => {
  const cases: Pick<AgentRun, "status" | "waitingMachineId" | "transcript">[] = [];
  const quota = { until: new Date().toISOString() };
  const brain = [
    undefined,
    null,
    false,
    "",
    { code: "busy" },
    { code: "work_queue" },
    { code: "plan_limit" },
    { code: "budget" },
    ...[undefined, "plan", "budget", "unknown"].map((source) => ({ code: "usage_pause", source })),
  ];
  for (const status of schema.agentRunStatusEnum.enumValues)
    for (const waitingMachineId of [null, crypto.randomUUID()])
      for (const outage of [undefined, null, false, 0, "", [], "unknown", true, {}, { quota }])
        for (const waitingForBrain of brain)
          cases.push({ status, waitingMachineId, transcript: { outage, waitingForBrain } });
  const values = cases.map(({ status, waitingMachineId, transcript }, i) => ({
    i,
    status,
    waiting_machine_id: waitingMachineId,
    transcript,
  }));
  const { db, close } = await createTestDatabase();
  try {
    const rows = rowsOf<{
      i: number;
      parked: boolean;
      alias: boolean;
      quota: unknown;
      aliased_quota: unknown;
      computer: string | null;
      usage: string | null;
    }>(
      await db.execute(sql`with cases as (
        select * from jsonb_to_recordset(${JSON.stringify(values)}::jsonb)
          as v(i int, status text, waiting_machine_id uuid, transcript jsonb)
      ) select i, ${outageParkedSql} as parked, ${outageIn("r")} as alias,
          ${outageQuotaSql} as quota, ${outageQuotaIn("r")} as aliased_quota,
          ${computerWaitSql} as computer, ${usageWaitSql} as usage
        from cases agent_runs join cases r using (i) order by i`),
    );
    expect(rows).toHaveLength(cases.length);
    for (const row of rows) {
      const run = cases[row.i];
      if (!run) throw new Error("Missing wait case");
      const parked = outageParkedOf(run);
      const line =
        run.status === "waiting_input" &&
        !run.waitingMachineId &&
        (run.transcript?.waitingForBrain as { code?: string } | null)?.code === "work_queue";
      const computer = line ? "line" : computerWaitOf(run);
      const pending = parked ? ((run.transcript?.outage as { quota?: typeof quota } | null)?.quota ?? null) : null;
      expect({ ...row, quota: quotaWaitOf(row.quota), aliased_quota: quotaWaitOf(row.aliased_quota) }).toEqual({
        i: row.i,
        parked,
        alias: parked,
        computer,
        usage: usageWaitOf(run),
        quota: pending,
        aliased_quota: pending,
      });
      if (run.status === "waiting_input")
        expect(consultationWait({ ...run, outage: parked })).toBe(
          run.waitingMachineId ? "computer" : parked ? "outage" : "input",
        );
    }
  } finally {
    await close();
  }
});

// 648b8a1685, f24c0421b3: switching AI may wake a provider wait only.
// A stale outage marker can outlive the transition to a computer or plan wait.
test("changing AI queues exactly the provider waits and preserves every other wait", async () => {
  const f = await setup();
  const { agentRuns, outbox } = schema;
  try {
    const rows: (typeof agentRuns.$inferInsert)[] = [];
    const eligible = new Set<string>();
    for (const waitingMachineId of [null, crypto.randomUUID()])
      for (const marker of [
        undefined,
        null,
        false,
        0,
        "",
        [],
        {},
        { waitId: "" },
        { waitId: 1 },
        { since: Date.now(), n: 1 },
      ])
        for (const waitingForBrain of [undefined, null, { code: "busy" }, { code: "plan_limit" }]) {
          const id = crypto.randomUUID();
          const outage = marker && typeof marker === "object" && "since" in marker ? { ...marker, waitId: id } : marker;
          if (!waitingMachineId && !waitingForBrain && outage && typeof outage === "object" && "since" in outage)
            eligible.add(id);
          rows.push({
            id,
            orgId: f.org.id,
            agentId: f.agent.id,
            channelId: f.general.id,
            triggerMessageId: crypto.randomUUID(),
            threadRootId: crypto.randomUUID(),
            trigger: "mention",
            status: "waiting_input",
            waitingMachineId,
            hop: 1,
            transcript: { outage, waitingForBrain, failedTries: 3 },
          });
        }
    const before = await f.db.insert(agentRuns).values(rows).returning();
    expect(await wakeParkedOnAiChange(f.db, f.org.id, [])).toEqual([]);
    const ids = await wakeParkedOnAiChange(f.db, f.org.id, [f.agent.id]);
    expect(ids.sort()).toEqual([...eligible].sort());
    const after = new Map((await f.db.select().from(agentRuns)).map((r) => [r.id, r]));
    for (const row of before) {
      const current = after.get(row.id);
      if (eligible.has(row.id)) expect(current?.transcript?.failedTries).toBeUndefined();
      else expect(current).toEqual(row);
    }
    const jobs = await f.db.select().from(outbox).where(eq(outbox.kind, "agent_run.execute"));
    expect(jobs.map((j) => j.payload).sort((a, b) => String(a.runId).localeCompare(String(b.runId)))).toEqual(
      [...eligible].sort().map((id) => ({ runId: id, wait: id })),
    );
    for (const row of before) {
      expect(await wakeParkedOnMessage(f.db, row, row.triggerMessageId)).toBe(eligible.has(row.id));
    }
    const retried = await f.db.select().from(outbox).where(eq(outbox.kind, "agent_run.execute"));
    expect(retried).toHaveLength(2 * eligible.size);
  } finally {
    await f.close();
  }
});
