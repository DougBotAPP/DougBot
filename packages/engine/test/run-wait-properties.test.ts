import { expect, test } from "bun:test";
import { rowsOf, schema, sql } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import { outageIn, outageQuotaIn, quotaWaitOf } from "../src/agent-work";
import { consultationWait } from "../src/consultations";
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

// b3d668510b. Missing keys and JSON null both represent an absent marker.
test("every wait agrees across the run, receipt, task list and hand-off, including after a retry", async () => {
  const cases: Pick<AgentRun, "status" | "waitingMachineId" | "transcript">[] = [];
  const quota = { until: new Date().toISOString() };
  const brain = [
    undefined,
    null,
    { code: "busy" },
    { code: "work_queue" },
    { code: "plan_limit" },
    { code: "budget" },
    ...[undefined, "plan", "budget", "unknown"].map((source) => ({ code: "usage_pause", source })),
  ];
  for (const status of schema.agentRunStatusEnum.enumValues)
    for (const waitingMachineId of [null, crypto.randomUUID()])
      for (const outage of [undefined, null, {}, { quota }])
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
