import { afterEach, expect, test } from "bun:test";
import { countQueries, schema } from "@dougbot/db";
import { createIssue, createOrganization } from "../src";
import { enableCaches, markOrgResource } from "../src/cache";
import { hasOpenRequest } from "../src/open-requests";
import { hasRows } from "../src/org-rows";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  enableCaches(false);
  await f?.close();
});

test("cold context shares one statement per workspace, then only invalidated resources are read again", async () => {
  f = await setup();
  const { db, owner, org, agent, general } = f;
  const { organization: other } = await createOrganization(db, owner.id, { name: "Separate" });
  await db.insert(schema.notifications).values([
    { orgId: org.id, userId: owner.id, kind: "mention", groupKey: "ordinary" },
    { orgId: other.id, userId: owner.id, kind: "agent_question", groupKey: "waiting", waiting: true },
  ]);
  enableCaches();
  const checks = () =>
    Promise.all([
      hasOpenRequest(db, org.id, agent.id, general.id),
      hasRows(db, org.id, "secretRequests"),
      hasRows(db, org.id, "vaultItems"),
      hasRows(db, org.id, "issues"),
      hasRows(db, org.id, "agentWorks"),
      hasRows(db, org.id, "meetings"),
      hasRows(db, org.id, "toolResultSteps"),
      hasRows(db, org.id, "whatsappAccounts"),
      hasRows(db, org.id, "waitingNotifications"),
      hasRows(db, other.id, "waitingNotifications"),
    ]);
  const cold = await countQueries(checks);
  expect(cold.queries).toBe(2);
  expect(cold.result).toEqual([false, false, false, false, false, false, false, false, false, true]);
  expect(await countQueries(checks)).toEqual({ queries: 0, result: cold.result });

  await createIssue(f, { type: "person", userId: owner.id }, org.id, { title: "Review" });
  const updated = await countQueries(checks);
  expect(updated.queries).toBe(1);
  expect(updated.result).toEqual([false, false, false, true, false, false, false, false, false, true]);
}, 30000);

test("transaction reads bypass shared flags and rolled-back rows never reach another run", async () => {
  f = await setup();
  const { db, org, owner } = f;
  enableCaches();
  const waiting = () => hasRows(db, org.id, "waitingNotifications");
  expect(await waiting()).toBe(false);
  await expect(
    db.transaction(async (tx) => {
      await tx
        .insert(schema.notifications)
        .values({ orgId: org.id, userId: owner.id, kind: "agent_question", groupKey: "waiting", waiting: true });
      expect(await hasRows(tx, org.id, "waitingNotifications")).toBe(true);
      markOrgResource(org.id, "waitingNotifications");
      expect(await hasRows(tx, org.id, "waitingNotifications")).toBe(true);
      throw Error("rollback");
    }),
  ).rejects.toThrow("rollback");
  expect(await countQueries(waiting)).toEqual({ queries: 1, result: false });
}, 30000);

test("an invalidation during a shared read retires just that flag", async () => {
  f = await setup();
  const { db, org } = f;
  enableCaches();
  const both = () => Promise.all([hasRows(db, org.id, "agentWorks"), hasRows(db, org.id, "issues")]);
  const first = both();
  markOrgResource(org.id, "agentWorks");
  await first;
  expect(await countQueries(both)).toEqual({ queries: 1, result: [false, false] });
  expect(await countQueries(both)).toEqual({ queries: 0, result: [false, false] });
}, 30000);
