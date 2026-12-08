import { afterEach, expect, test } from "bun:test";
import { listAudit, recordAudit, verifyAuditChain } from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(() => f?.close());

// docs/adr/doug-0152-auditable-ai-governance.md: `z.uuid()` takes capitals from a route's path; the `uuid` columns give
// them back lower-case, so a row hashed as given would never verify.
test("an org, run or channel id in capitals is hashed as stored: the trail still verifies", async () => {
  f = await setup();
  const before = (await verifyAuditChain(f.db, f.org.id)).headSeq;
  await recordAudit(f.db, {
    orgId: f.org.id,
    actor: { type: "person", id: f.owner.id },
    action: "test.one",
    target: { type: "organization", id: f.org.id },
  });
  expect((await verifyAuditChain(f.db, f.org.id)).ok).toBe(true);
  // What GET /organizations/{ORGID}/audit?before=… does with the path's id: a page past the first writes audit.read.
  const upper = f.org.id.toUpperCase();
  const first = await listAudit(f.db, f.owner.id, upper, {});
  await listAudit(f.db, f.owner.id, upper, { before: first.rows[0]!.id });
  await recordAudit(f.db, {
    orgId: upper,
    actor: { type: "agent", id: f.agent.id },
    action: "test.two",
    target: { type: "organization", id: f.org.id },
    runId: crypto.randomUUID().toUpperCase(),
    channelId: crypto.randomUUID().toUpperCase(),
  });
  const v = await verifyAuditChain(f.db, upper);
  expect(v.firstBreak).toBeUndefined();
  expect(v.ok).toBe(true);
  expect(v.headSeq).toBe(before + 3);
});

test("writers with differently-cased ids share one chain: no fork, no unique violation", async () => {
  f = await setup();
  const before = (await verifyAuditChain(f.db, f.org.id)).headSeq;
  const write = (orgId: string, i: number) =>
    recordAudit(f.db, {
      orgId,
      actor: { type: "system", id: null },
      action: `test.${i}`,
      target: { type: "organization", id: f.org.id },
    });
  await Promise.all(Array.from({ length: 8 }, (_, i) => write(i % 2 ? f.org.id.toUpperCase() : f.org.id, i)));
  const v = await verifyAuditChain(f.db, f.org.id);
  expect(v.ok).toBe(true);
  expect(v.headSeq).toBe(before + 8);
});
