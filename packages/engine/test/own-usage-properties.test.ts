import { expect, test } from "bun:test";
import { ACCOUNT_KINDS, type OwnPlanUsage, type PlanUsage } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import { storeOwnUsage } from "../src/machine-accounts";
import { setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";

const reading = (at: string, usedPercent: number): PlanUsage => ({
  at,
  source: "turn",
  windows: [{ kind: "five_hour", usedPercent, resetsAt: "2030-01-01T15:00:00Z" }],
});

test("1346479d80 c9c925ded5 each provider keeps its first reading at the greatest valid instant", async () => {
  const f = await setup();
  try {
    const { machineId } = await pairMachine(f, f.owner.id, f.org.id);
    const store = (updates: OwnPlanUsage) => storeOwnUsage(f, f.org.id, machineId, updates);
    const expected: OwnPlanUsage = {};
    const check = async () => {
      const [row] = await f.db.select().from(schema.machines).where(eq(schema.machines.id, machineId));
      expect(row?.executors.ownUsage ?? {}).toEqual(expected);
    };
    for (const kind of ACCOUNT_KINDS) {
      const first = reading("2030-01-01T10:00:00Z", 99);
      const reset = reading("2030-01-01T10:00:00.001Z", 0);
      for (const next of [
        reading("invalid", 35),
        first,
        reading("2030-01-01T11:00:00+01:00", 37),
        reading("2030-01-01T11:59:59+02:00", 68),
        reset,
        first,
        reading("", 51),
      ]) {
        await store({ [kind]: next });
        if (next === first && !expected[kind]) expected[kind] = first;
        if (next === reset) expected[kind] = reset;
        await check();
      }
    }
    const updates = ACCOUNT_KINDS.flatMap((kind, i) => {
      const latest = reading("2030-01-01T10:00:01.001Z", i);
      const stale = reading("2030-01-01T10:00:01Z", 80);
      expected[kind] = latest;
      return (i % 2 ? [latest, stale] : [stale, latest]).map((value) => ({ [kind]: value }));
    });
    await Promise.all(updates.map(store));
    await check();
  } finally {
    await f.close();
  }
}, 30000);
