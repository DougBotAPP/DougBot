import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { claimJobs, createIssue, enqueue, joinOrganization, recordAudit, setOrgLimits, verifyAuditChain } from "../src";
import { addUser, setupEach } from "./fixtures";

/**
 * What holds only if two connections really wait for each other: PGlite is one connection, so there every transaction
 * runs after the last and these would pass whatever the locks do. A real server only (`TEST_DATABASE_URL`).
 */
const server = process.env.TEST_DATABASE_URL;

const setup = setupEach(afterEach);

describe.skipIf(!server)("on a real server, at the same time", () => {
  test("workers claiming together never take the same job, and between them take every one", async () => {
    const f = await setup();
    await f.db.delete(schema.outbox);
    for (let i = 0; i < 40; i++) await enqueue(f.db, { orgId: f.org.id, kind: "message.posted", payload: { i } });
    const taken: string[] = [];
    const worker = async (workerId: string) => {
      for (;;) {
        const jobs = await claimJobs(f.db, { workerId, batchSize: 3 });
        taken.push(...jobs.map((j) => j.id));
        // Nothing left to claim, or the others hold the rest locked: look at what is still waiting.
        if (jobs.length === 0) {
          const waiting = await f.db.select().from(schema.outbox).where(eq(schema.outbox.status, "pending"));
          if (waiting.length === 0) return;
        }
      }
    };
    await Promise.all(["a", "b", "c", "d"].map(worker));
    expect(taken).toHaveLength(40);
    expect(new Set(taken).size).toBe(40);
  });

  test("the last seat goes to one person", async () => {
    const f = await setup();
    const people = [];
    for (let i = 0; i < 4; i++) people.push(await addUser(f.db, `nova${i}`));
    const members = () =>
      f.db
        .select({ userId: schema.organizationMembers.userId })
        .from(schema.organizationMembers)
        .where(eq(schema.organizationMembers.orgId, f.org.id));
    const before = (await members()).length;
    await setOrgLimits(f.db, f.org.id, {
      members: before + 1,
      membersMax: null,
      payerUserId: null,
      storageBytes: null,
      uploadBytesPerDay: null,
      platformUsdPerMonth: null,
      connectorUsdPerMonth: null,
    });
    const joined = await Promise.allSettled(
      people.map((p) => f.db.transaction((tx) => joinOrganization(tx, f.org.id, p.id, "member"))),
    );
    expect(joined.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of joined) if (r.status === "rejected") expect(r.reason).toMatchObject({ code: "org.members_full" });
    expect(await members()).toHaveLength(before + 1);
  });

  test("tasks made together get numbers of their own, with no gap", async () => {
    const f = await setup();
    const actor = { type: "person" as const, userId: f.owner.id };
    const made = await Promise.all(
      Array.from({ length: 12 }, (_, i) => createIssue({ db: f.db }, actor, f.org.id, { title: `Tarefa ${i}` })),
    );
    expect(made.map((t) => t.number).sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
  });

  test("an audit row waiting for another's transaction takes the place after it", async () => {
    const f = await setup();
    const change = (db: Parameters<typeof recordAudit>[0], action: string) =>
      recordAudit(db, {
        orgId: f.org.id,
        actor: { type: "person", id: f.owner.id },
        action,
        target: { type: "organization", id: f.org.id },
      });
    let waiting: Promise<void> | undefined;
    await f.db.transaction(async (tx) => {
      await change(tx, "test.first");
      // On another connection: it waits for the chain's lock until this transaction commits.
      waiting = change(f.db, "test.second");
      waiting.catch(() => {});
      await Bun.sleep(200);
    });
    await waiting;
    const rows = await f.db.select().from(schema.auditLog).where(eq(schema.auditLog.orgId, f.org.id));
    const seq = (action: string) => rows.find((r) => r.action === action)?.seq ?? 0;
    expect(seq("test.second")).toBe(seq("test.first") + 1);
    expect((await verifyAuditChain(f.db, f.org.id)).ok).toBe(true);
  });
});
