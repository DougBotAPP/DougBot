import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { LATER_REASONS, proposalsWaitingFor, SERVER_REASONS, WAITING_GROUP } from "@dougbot/engine";
import { browser, seedOrg, serverEach, signUp } from "./harness";

const server = serverEach(afterEach);
const { contextProposals, notifications } = schema;
async function setup() {
  const t = await server();
  const owner = browser(t);
  await signUp(owner, "reviewer@example.com");
  const { orgId, agentId } = await seedOrg(owner);
  const [member] = await t.db
    .select()
    .from(schema.organizationMembers)
    .where(eq(schema.organizationMembers.orgId, orgId));
  if (!member) throw new Error("no workspace owner");
  const userId = member.userId;
  await t.db
    .insert(notifications)
    .values({ orgId, userId, kind: "proposal_waiting", waiting: true, groupKey: WAITING_GROUP });
  const read = async (query = "") => {
    const res = await owner(`/api/app/organizations/${orgId}/proposals${query}`);
    expect(res.status).toBe(200);
    return (
      (await res.json()) as { proposals: { id: string; why: string; whyCode: string | null; canDecide: boolean }[] }
    ).proposals;
  };
  const open = async () =>
    (await t.db.select().from(notifications).where(eq(notifications.groupKey, WAITING_GROUP))).some((n) => !n.doneAt);
  const proposal = {
    orgId,
    agentId,
    target: "agent_settings" as const,
    requestedByUserId: userId,
    baseHash: "old",
    proposedText: "",
    diff: "",
    settings: [],
    rationale: "choice",
  };
  return { db: t.db, userId, orgId, proposal, read, open };
}

test("8ab165ea15, 49e3692855: reading any subset of proposal IDs cannot settle the whole inbox", async () => {
  const { db, proposal, read, open } = await setup();
  const [item] = await db.insert(contextProposals).values(proposal).returning();
  if (!item) throw new Error("no proposal");
  for (const status of ["", "&status=pending"])
    for (const ids of [item.id, `bad,${item.id},${item.id}`, crypto.randomUUID(), "bad", ",", ""]) {
      const rows = await read(`?ids=${ids}${status}`);
      expect(rows.map((r) => r.id)).toEqual(ids.includes(item.id) ? [item.id] : []);
      expect(await open(), ids).toBe(true);
    }
});

test("49e3692855: user reasons are literal even when their names are inherited object properties", async () => {
  const { db, proposal, read } = await setup();
  const reasons = [...Object.getOwnPropertyNames(Object.prototype), ...Object.keys(SERVER_REASONS), "Olá", ""];
  const items = await db
    .insert(contextProposals)
    .values(reasons.map((rationale) => ({ ...proposal, rationale })))
    .returning();
  const rows = await read();
  expect(rows).toHaveLength(items.length);
  for (const { id, rationale } of items) {
    const code = Object.hasOwn(SERVER_REASONS, rationale) ? SERVER_REASONS[rationale] : null;
    expect(
      rows.find((r) => r.id === id),
      rationale,
    ).toMatchObject({ whyCode: code, why: code && !LATER_REASONS.has(code) ? "" : rationale });
  }
});

test("the 200-row display cap never erases a decision behind stale proposals, including timestamp ties", async () => {
  const { db, userId, orgId, proposal, read, open } = await setup();
  const insert = async (n: number, stale: boolean, day: number) => {
    const createdAt = new Date(Date.UTC(2026, 1, day));
    for (let i = 0; i < n; i += 100)
      await db.insert(contextProposals).values(
        Array.from({ length: Math.min(100, n - i) }, () => ({
          ...proposal,
          createdAt,
          ...(stale ? { target: "agent_instructions" as const, settings: null } : {}),
        })),
      );
  };
  await insert(201, false, 1);
  expect(await proposalsWaitingFor(db, userId, orgId)).toBe(201);
  await insert(200, true, 2);
  for (const q of ["", "?status=pending"]) {
    const rows = await read(q);
    expect(rows).toHaveLength(200);
    expect(rows.some((r) => r.canDecide)).toBe(false);
    expect(await open()).toBe(true);
  }
  expect(await proposalsWaitingFor(db, userId, orgId)).toBe(201);
  await db.update(contextProposals).set({ status: "accepted" }).where(eq(contextProposals.target, "agent_settings"));
  expect(await proposalsWaitingFor(db, userId, orgId)).toBe(0);
  await read();
  expect(await open()).toBe(false);
}, 30000);
