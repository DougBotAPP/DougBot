import { expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import { createOrganization, RIGHT_HAND, withListingMemo } from "../src";
import { toolMachineId } from "../src/right-hand-seats";
import { setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";

test("4f349aa22b, c299e99ea1: only one home lookup per workspace and listing across pairing changes", async () => {
  const f = await setup();
  try {
    const { db, owner } = f;
    const other = await createOrganization(db, owner.id, { name: "Other" });
    const [a, b] = [f.org, other.organization].map((org) => ({ orgId: org.id, builtin: RIGHT_HAND, machineId: null }));
    if (!a || !b) throw Error("missing org");
    const pair = async (orgId: string, kind: "host" | "managed") => {
      const { machineId: id } = await pairMachine(f, owner.id, orgId, { name: kind });
      await db.update(schema.machines).set({ kind }).where(eq(schema.machines.id, id));
      return id;
    };
    const host = await pair(a.orgId, "host");
    const managed = await pair(a.orgId, "managed");
    const otherHost = await pair(b.orgId, "host");
    const remove = (id: string) =>
      db.update(schema.machines).set({ deletedAt: new Date() }).where(eq(schema.machines.id, id));
    for (const expected of [managed, host, null]) {
      for (const n of [1, 2, 8, 32]) {
        const { queries, result } = await countQueries(() =>
          withListingMemo(async () => {
            const results = await Promise.all(
              Array.from({ length: n }, () => Promise.all([toolMachineId(db, a), toolMachineId(db, b)])),
            );
            results.push(await withListingMemo(() => Promise.all([toolMachineId(db, a), toolMachineId(db, b)])));
            expect(await toolMachineId(db, { ...a, builtin: null })).toBeNull();
            expect(await toolMachineId(db, { ...a, machineId: host })).toBe(host);
            return results;
          }),
        );
        expect(queries).toBe(2);
        for (const pair of result) expect(pair).toEqual([expected, otherHost]);
      }
      expect(await countQueries(() => Promise.all([toolMachineId(db, a), toolMachineId(db, a)]))).toEqual({
        queries: 2,
        result: [expected, expected],
      });
      if (expected) await remove(expected);
    }
  } finally {
    await f.close();
  }
});
