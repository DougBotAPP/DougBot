import { afterEach, expect, test } from "bun:test";
import { countQueries, type Executor, eq, schema } from "@dougbot/db";
import { enableCaches, grantScopes } from "../src";
import { approvalsLevelOf, effectiveApprovalsLevel } from "../src/tools/run-policy";
import { freshGrantedKeys, grantKey } from "../src/tools/scopes";
import { type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  enableCaches(false);
  await f?.close();
  f = undefined;
});

test("aba0091e63: simultaneous calls share the current settings only until their read starts", async () => {
  f = await setup();
  const { db, agent, org, general } = f;
  const input = { orgId: org.id, agentId: agent.id, channelId: general.id };
  const read = (executor: Executor, index: number) =>
    index % 2 ? approvalsLevelOf(executor, org.id, agent.id) : effectiveApprovalsLevel(executor, input, null);
  for (const caches of [false, true]) {
    enableCaches(caches);
    for (const n of [1, 2, 6, 12]) {
      for (const approvalsLevel of ["never", "always", "risky"] as const) {
        await db.update(schema.agents).set({ approvalsLevel }).where(eq(schema.agents.id, agent.id));
        const { queries, result } = await countQueries(() =>
          Promise.all(Array.from({ length: n }, (_, i) => read(db, i))),
        );
        expect(result).toEqual(Array(n).fill(approvalsLevel));
        expect(queries).toBe(1);
      }
    }
    const distinct = await countQueries(async () => {
      const first = read(db, 0);
      await Promise.resolve();
      return Promise.all([first, read(db, 1)]);
    });
    expect(distinct.queries).toBe(2);
    await db.transaction(async (tx) => {
      const { queries } = await countQueries(() => Promise.all([read(tx, 0), read(tx, 1)]));
      expect(queries).toBe(2);
    });
  }
});

test("40c5616251: every CLI access and session transition applies to the next mixed batch", async () => {
  f = await setup();
  const { db, org, agent, general } = f;
  enableCaches(true);
  for (const approvalsLevel of ["never", "risky", "always"] as const) {
    for (const cliAccess of ["ask", "workspace", "full"] as const) {
      for (const cliSession of [false, true, false]) {
        await db
          .update(schema.agents)
          .set({ approvalsLevel, cliSession, cliAccess })
          .where(eq(schema.agents.id, agent.id));
        const { result, queries } = await countQueries(() =>
          Promise.all([
            approvalsLevelOf(db, org.id, agent.id),
            effectiveApprovalsLevel(db, { orgId: org.id, agentId: agent.id, channelId: general.id }, null),
          ]),
        );
        const levels = {
          ask: "always",
          workspace: approvalsLevel === "always" ? "always" : "risky",
          full: approvalsLevel,
        } as const;
        const expected = cliSession ? levels[cliAccess] : approvalsLevel;
        expect(result).toEqual([expected, expected]);
        expect(queries).toBe(1);
      }
    }
  }
});

test("e2197b2f49: sibling calls keep independent scope sets and see denials on the very next group", async () => {
  f = await setup();
  const { db, agent, org } = f;
  const key = grantKey(null, "deny:web_fetch");
  const read = (orgId = org.id) => freshGrantedKeys(db, orgId, agent.id);
  for (const denied of [false, true]) {
    if (denied) await grantScopes(db, org.id, agent.id, [{ connectionId: null, scope: "deny:web_fetch" }]);
    for (const caches of [false, true]) {
      enableCaches(caches);
      const single = await countQueries(() => read());
      expect(single.result.has(key)).toBe(denied);
      for (const n of [2, 3, 6, 12]) {
        const { queries, result } = await countQueries(() => Promise.all(Array.from({ length: n }, () => read())));
        expect(queries).toBeLessThanOrEqual(single.queries);
        expect(new Set(result).size).toBe(n);
        for (const keys of result) {
          expect(keys).toEqual(single.result);
          keys.clear();
        }
      }
    }
  }
  const [ours, other] = await Promise.all([read(), read(crypto.randomUUID())]);
  expect(ours.has(key)).toBe(true);
  expect(other.size).toBe(0);
});
