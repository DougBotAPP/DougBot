import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import {
  AUDIT_QUERY_MAX,
  collectAudit,
  createChannel,
  createRole,
  csvCell,
  listAudit,
  postPersonMessage,
  recordToolCall,
  setMemberRoles,
} from "../src";
import { addMember, mentionContext, setupEach } from "./fixtures";

const setup = setupEach(afterEach);

test("7cd2118b02: a pending event follows its current request, independent of UUID case, and ignores malformed references", async () => {
  const f = await setup();
  const { db, org, agent, general, owner } = f;
  const msg = await postPersonMessage({ db, pubsub: f.pubsub }, owner.id, org.id, general.id, { body: "check" });
  const { runId } = await mentionContext(f, msg.id);
  const common = {
    orgId: org.id,
    agentId: agent.id,
    channelId: general.id,
    runId,
    expiresAt: new Date(Date.now() + 60000),
  };
  const requests = [
    { field: "approvalId", id: crypto.randomUUID(), tool: "ask" },
    { field: "secretRequestId", id: crypto.randomUUID(), tool: "request_secret" },
  ] as const;
  await db.insert(schema.approvals).values({
    ...common,
    id: requests[0].id,
    threadRootId: msg.id,
    toolUseId: "a",
    tool: "ask",
    scope: "test",
    params: {},
    actionHash: "sample",
    title: "Example",
  });
  await db.insert(schema.secretRequests).values({
    ...common,
    id: requests[1].id,
    toolUseId: "b",
    name: "EXAMPLE",
    purpose: "Example",
    publicKey: "sample",
    targetKind: "env",
    requestedForUserId: owner.id,
  });
  for (const { field, id, tool } of requests) {
    for (const ref of [id, id.toUpperCase(), "missing", "", crypto.randomUUID()]) {
      await db.insert(schema.auditLog).values({
        orgId: org.id,
        actorType: "agent",
        actorId: agent.id,
        action: "tool.call",
        targetType: "tool",
        targetId: tool,
        details: { [field]: ref },
        outcome: "pending",
      });
    }
  }
  const check = async (a: boolean, b: boolean) => {
    const { rows } = await listAudit(db, owner.id, org.id, { waiting: true });
    const expected = [...(a ? ["ask", "ask"] : []), ...(b ? ["request_secret", "request_secret"] : [])];
    expect(rows.map((r) => r.target.id).sort()).toEqual(expected);
    for (const r of rows) expect((r.approval ?? r.secret)?.status).toBe("pending");
  };
  await check(true, true);
  for (const status of ["approved", "refused", "canceled", "expired"] as const) {
    await db.update(schema.approvals).set({ status }).where(eq(schema.approvals.id, requests[0].id));
    await check(false, true);
  }
  for (const status of ["delivered", "declined", "canceled", "expired"] as const) {
    await db.update(schema.secretRequests).set({ status }).where(eq(schema.secretRequests.id, requests[1].id));
    await check(false, false);
    const { rows } = await listAudit(db, owner.id, org.id, { outcome: ["pending"] });
    expect(rows.filter((r) => r.secret?.status === status)).toHaveLength(2);
    expect(rows.filter((r) => r.approval?.status === "expired")).toHaveLength(2);
    expect(rows.filter((r) => !r.secret && !r.approval)).toHaveLength(6);
  }
}, 30000);

test("7f15f2c24a: export limits and truncation count only visible matches, even past an entire page of hidden titles", async () => {
  const f = await setup();
  const { db, org, agent, owner, general } = f;
  const role = await createRole(db, owner.id, org.id, { name: "Reader", permissions: ["view_audit"] });
  const reader = await addMember(db, org.id, "member", "auditor");
  await setMemberRoles(db, owner.id, org.id, reader.id, [role.id]);
  const privateRoom = await createChannel(db, owner.id, org.id, { name: "closed", visibility: "private" });
  const entries = Array.from({ length: 450 }, (_, i) => ({
    id: Bun.randomUUIDv7(),
    orgId: org.id,
    actorType: "agent",
    actorId: agent.id,
    action: "tool.call",
    targetType: "tool",
    targetId: "create_issue",
    channelId: i < 201 ? privateRoom.id : general.id,
    details: { title: `sample ${i}`, input: {} },
  }));
  await db.insert(schema.auditLog).values(entries);
  const wanted = entries
    .filter((e) => e.channelId === general.id)
    .map((e) => e.id)
    .sort()
    .reverse();
  const filter = { q: "sample", kind: "tool" } as const;
  for (const limit of [0, 1, 199, 200, 248, 249, 250, 450, 2000]) {
    const { rows, truncated } = await collectAudit(db, reader.id, org.id, filter, limit);
    expect(rows.map((r) => r.id)).toEqual(wanted.slice(0, limit));
    expect(truncated).toBe(limit < wanted.length);
  }
  const { result, queries } = await countQueries(() => collectAudit(db, owner.id, org.id, filter, 2000));
  expect(result.rows).toHaveLength(entries.length);
  expect(queries).toBeLessThanOrEqual(7);
  const page = await listAudit(db, owner.id, org.id, { ...filter, limit: 2000 });
  expect(page.rows).toHaveLength(200);
}, 30000);

test("6874d0ffe6: audit search clips at whole Unicode characters", async () => {
  const f = await setup();
  for (const suffix of ["📝", "🙂", "𝄞"]) {
    const prefix = "x".repeat(AUDIT_QUERY_MAX - 1);
    await f.db.insert(schema.auditLog).values({
      orgId: f.org.id,
      actorType: "system",
      action: "test",
      targetType: "sample",
      targetId: prefix + suffix,
    });
    const { rows } = await listAudit(f.db, f.owner.id, f.org.id, { q: prefix + suffix });
    expect(rows.some((r) => r.target.id === prefix + suffix)).toBe(true);
  }
});

test("0ff18212b9: tool audit removes the requested name only from strings and preserves JSON structure", async () => {
  const f = await setup();
  for (const tool of ["request_secret", "vault_make_password"])
    for (const name of ["EXAMPLE", "true", "null", "A1"]) {
      await recordToolCall(f.db, {
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        runId: null,
        authority: null,
        kind: "elsewhere",
        outcome: "done",
        tool,
        title: `Choose ${name}`,
        reason: `For ${name}`,
        input: { name, fields: [true, null, { note: `For ${name}` }] },
      });
      const { rows } = await listAudit(f.db, f.owner.id, f.org.id, { kind: "tool", limit: 1 });
      expect(rows[0]?.details).toMatchObject({
        title: "Choose the secret",
        reason: "For the secret",
        input: { fields: [true, null, { note: "For the secret" }] },
      });
      expect(rows[0]?.details.input).not.toHaveProperty("name");
    }
});

test("audit CSV quotes punctuation and protects formula prefixes even after spaces", () => {
  for (const prefix of ["", " ", "   "])
    for (const sign of ["=", "+", "-", "@", "\t", "\r"]) {
      const value = `${prefix + sign}A,"B"`;
      expect(csvCell(value)).toBe(`"'${value.replaceAll('"', '""')}"`);
    }
});

test("dates that do not exist never move the audit window into another month", async () => {
  const f = await setup();
  const { org, owner, db } = f;
  const days = ["2024-02-28", "2024-02-29", "2024-03-01", "2024-03-02"];
  await db.insert(schema.auditLog).values(
    days.map((day) => ({
      orgId: org.id,
      actorType: "system",
      targetType: "example",
      action: "date.sample",
      targetId: day,
      createdAt: new Date(`${day}T23:59:59.999Z`),
    })),
  );
  for (const day of ["2024-02-30", "2024-02-31", "2023-02-29", "2024-04-31", ...days]) {
    const { rows } = await listAudit(db, owner.id, org.id, { q: "date.sample", from: day, to: day });
    expect(rows.map((r) => r.target.id).sort()).toEqual(days.includes(day) ? [day] : days);
  }
});

test("export batches cross the cap without gaps, including an exact final page and a partial continuation", async () => {
  const f = await setup();
  const { org, owner, db } = f;
  const entries = Array.from({ length: 2100 }, (_, i) => ({
    id: Bun.randomUUIDv7(),
    orgId: org.id,
    actorType: "system",
    action: "example.event",
    targetType: "example",
    targetId: String(i),
  }));
  await db.insert(schema.auditLog).values(entries);
  const wanted = entries
    .map((e) => e.id)
    .sort()
    .reverse();
  for (const limit of [1999, 2000, 2001, 2099, 2100, 2101]) {
    const { rows, truncated } = await collectAudit(db, owner.id, org.id, { q: "example.event" }, limit);
    expect(rows.map((r) => r.id)).toEqual(wanted.slice(0, limit));
    expect(truncated).toBe(limit < entries.length);
  }
}, 30000);
