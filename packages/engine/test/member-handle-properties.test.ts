import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import {
  agentsByHandle,
  archiveAgent,
  createAgent,
  currentHandles,
  getAgentCached,
  oldHandlesByAgent,
  unarchiveAgent,
  updateAgent,
} from "../src/agents";
import { enableCaches } from "../src/cache";
import { assignHandle, listMembers, memberProfile, PERSON_HANDLE_PATTERN, updateMyProfile } from "../src/organizations";
import { loadTeam, noAgentText } from "../src/team";
import { addMember, setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const { organizationMembers, users, agents } = schema;

test("82a4e39903 member handles fill the first gaps around people, agent names and former names", async () => {
  const { db, org, agent } = await setup();
  const orgId = org.id;
  const [other] = await db.insert(schema.organizations).values({ name: "Other" }).returning();
  if (!other) throw new Error("Missing test workspace");
  await db
    .update(agents)
    .set({ previousHandles: ["dev-2", "dev-4", "dev-10", "joao", "joao-2"] })
    .where(eq(agents.id, agent.id));
  const pending = await addMember(db, orgId, "member", "departing");
  await db.update(users).set({ deletionDueAt: new Date() }).where(eq(users.id, pending.id));
  await db.update(organizationMembers).set({ handle: "dev-6" }).where(eq(organizationMembers.userId, pending.id));
  const bases = ["dev", "joao", "person", "ana", "x".repeat(24)];
  const names = ["Dév", "João Souza", "東京", "Ana", "x".repeat(40)];
  const rows = Array.from({ length: 160 }, (_, i) => ({
    id: `test-,"${i}\\{}`,
    name: names[i % 5] as string,
    email: `a@${i}.example`,
  }));
  const first = rows[0];
  if (!first) throw new Error("Missing first member");
  await db.insert(users).values(rows);
  await db.insert(organizationMembers).values(
    rows.map(({ id }, i) => ({
      orgId,
      userId: id,
      role: "member" as const,
      handle: i === 1 ? "" : null,
      createdAt: new Date(Date.now() + 1000 + i),
    })),
  );
  await db.insert(organizationMembers).values({ orgId: other.id, role: "member", userId: first.id, handle: "dev-3" });
  const taken = new Set(["ana", "dev", "dev-2", "dev-4", "dev-6", "dev-10", "joao", "joao-2"]);
  const { result, queries } = await countQueries(() => listMembers(db, orgId));
  const byId = new Map(result.map((r) => [r.userId, r.handle]));
  expect(byId.has(pending.id)).toBe(false);
  for (const [i, row] of rows.entries()) {
    const base = bases[i % 5];
    if (!base) throw new Error("Missing base");
    const candidates = [base, ...Array.from({ length: rows.length }, (_, n) => `${base}-${n + 2}`)];
    const expected = candidates.find((h) => !taken.has(h));
    if (!expected) throw new Error("No free handle");
    expect(byId.get(row.id)).toBe(expected);
    expect(expected).toMatch(PERSON_HANDLE_PATTERN);
    taken.add(expected);
  }
  expect(queries).toBeLessThanOrEqual(7);
  const again = await countQueries(() => listMembers(db, orgId));
  expect(again.result).toEqual(result);
  expect(again.queries).toBe(1);
  expect(await assignHandle(db, other.id, first.id)).toBe("dev-3");
}, 30000);

test("simultaneous assignments of the same base each commit exactly one unique handle", async () => {
  const { db, org } = await setup();
  const people = await Promise.all(Array.from({ length: 8 }, (_, i) => addMember(db, org.id, "member", `Bia ${i}`)));
  const assigned = await Promise.all(people.map((p) => assignHandle(db, org.id, p.id)));
  expect(assigned.slice().sort()).toEqual(["bia", "bia-2", "bia-3", "bia-4", "bia-5", "bia-6", "bia-7", "bia-8"]);
  const stored = new Map((await listMembers(db, org.id)).map((r) => [r.userId, r.handle]));
  expect(people.map((p) => stored.get(p.id) ?? null)).toEqual(assigned);
});

test("ADR 0008 agent creation and rename both refuse a person's handle and suggest the first free suffix", async () => {
  const { db, org, owner, agent } = await setup();
  for (const handle of ["ana", "manual_2", "a".repeat(32)]) {
    await updateMyProfile(db, owner.id, org.id, { handle });
    const conflict = { code: "agent.handle_taken", params: { handle, suggestion: `${handle.slice(0, 30)}-2` } };
    await expect(updateAgent(db, owner.id, org.id, agent.id, { handle })).rejects.toMatchObject(conflict);
    await expect(
      createAgent(db, owner.id, org.id, { name: "Bot", handle }, { model: "claude-sonnet-5-5" }),
    ).rejects.toMatchObject(conflict);
  }
});

test("a profile save returns the exact directory row including a first handle and the organization time zone", async () => {
  const { db, org } = await setup();
  const peer = await addMember(db, org.id, "member", "Bia");
  const user = await addMember(db, org.id, "member", "Bia Lima");
  await db
    .update(organizationMembers)
    .set({ createdAt: new Date(1) })
    .where(eq(organizationMembers.userId, peer.id));
  await db
    .insert(schema.organizationSettings)
    .values({ orgId: org.id, timezone: "Europe/Lisbon" })
    .onConflictDoUpdate({ target: schema.organizationSettings.orgId, set: { timezone: "Europe/Lisbon" } });
  for (const change of [{}, { timezone: "UTC" }, { handle: "@New-Bia" }, { timezone: null }]) {
    const me = await updateMyProfile(db, user.id, org.id, change);
    const members = await listMembers(db, org.id);
    expect(members.find((r) => r.userId === user.id)).toEqual(me);
    expect(members.find((r) => r.userId === peer.id)?.handle).toBe("bia");
    if (change.timezone === null) expect(me.timezone).toBe("Europe/Lisbon");
  }
});

test("prepared profile reads bind the current workspace and person and still fill other missing handles", async () => {
  const { db, org, owner } = await setup();
  const [other] = await db.insert(schema.organizations).values({ name: "Other" }).returning();
  if (!other) throw new Error("Missing test workspace");
  await db
    .insert(organizationMembers)
    .values({ orgId: other.id, userId: owner.id, role: "member", handle: "elsewhere" });
  const peer = await addMember(db, org.id, "member", "Another");
  await db.update(users).set({ image: "/api/app/avatars/test" }).where(eq(users.id, peer.id));
  const me = await memberProfile(db, org.id, owner.id);
  const [row] = await db.select().from(organizationMembers).where(eq(organizationMembers.userId, peer.id));
  expect(row?.handle).toBe("another");
  expect(me?.handle).toBe("ana");
  for (const id of [other.id, org.id, other.id, org.id]) {
    const members = await listMembers(db, id);
    for (const userId of [peer.id, owner.id, "not-here"]) {
      const current = await memberProfile(db, id, userId);
      expect(current).toEqual(members.find((r) => r.userId === userId));
      if (current) {
        expect(current.avatarUrl).toBe(userId === peer.id ? "/api/app/avatars/test" : null);
        expect(current.handle).toBe(id === other.id ? "elsewhere" : userId === peer.id ? "another" : "ana");
        expect(current).not.toHaveProperty("deletionDueAt");
        expect(current).not.toHaveProperty("needsHandles");
      }
    }
  }
  await db.update(users).set({ deletionDueAt: new Date() }).where(eq(users.id, peer.id));
  expect(await memberProfile(db, org.id, peer.id)).toBeUndefined();
});

test("a person and an agent racing to claim a free handle cannot both win", async () => {
  const { db, org, owner, agent } = await setup();
  for (const handle of ["shared", "shared-2", "shared_3"]) {
    const attempts = await Promise.allSettled([
      updateMyProfile(db, owner.id, org.id, { handle }),
      updateAgent(db, owner.id, org.id, agent.id, { handle }),
    ]);
    expect(attempts.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = attempts.find((r) => r.status === "rejected");
    expect(["handle.taken_by_agent", "agent.handle_taken"]).toContain(rejected?.reason.code);
    const people = await listMembers(db, org.id);
    const bots = await db.select().from(agents).where(eq(agents.orgId, org.id));
    expect([...people, ...bots].filter((r) => r.handle === handle)).toHaveLength(1);
  }
});

test("a transaction sees its own handle changes without publishing rolled-back aliases", async () => {
  const { db, org, agent } = await setup();
  enableCaches();
  try {
    for (const warm of [false, true]) {
      const alias = warm ? "warm" : "cold";
      if (warm) expect(await currentHandles(db, org.id, [alias])).toEqual([alias]);
      await expect(
        db.transaction(async (tx) => {
          await tx
            .update(agents)
            .set({ previousHandles: [alias], handle: "changed" })
            .where(eq(agents.id, agent.id));
          expect(await currentHandles(tx, org.id, [alias])).toEqual(["changed"]);
          expect((await getAgentCached(tx, org.id, agent.id))?.handle).toBe("changed");
          throw new Error("cancel changes");
        }),
      ).rejects.toThrow("cancel changes");
      expect(await currentHandles(db, org.id, [alias])).toEqual([alias]);
      expect((await getAgentCached(db, org.id, agent.id))?.handle).toBe("dev");
    }
  } finally {
    enableCaches(false);
  }
});

test("active and archived team lookups never publish or hide a rolled-back change", async () => {
  const { db, org, agent, general } = await setup();
  const context = {
    db,
    orgId: org.id,
    agentId: agent.id,
    channelId: general.id,
    runId: "",
    triggerMessageId: crypto.randomUUID(),
    threadRootId: crypto.randomUUID(),
  };
  enableCaches();
  try {
    for (const warm of [false, true]) {
      if (warm) {
        expect((await loadTeam(db, org.id)).map((a) => a.handle)).toContain("dev");
        expect(await noAgentText(context, ["dev"])).not.toContain("is archived");
      }
      await expect(
        db.transaction(async (tx) => {
          await tx.update(agents).set({ archivedAt: new Date() }).where(eq(agents.id, agent.id));
          expect((await loadTeam(tx, org.id)).map((a) => a.handle)).not.toContain("dev");
          expect(await noAgentText({ ...context, db: tx }, ["dev"])).toContain("is archived");
          throw new Error("cancel archive");
        }),
      ).rejects.toThrow("cancel archive");
      expect((await loadTeam(db, org.id)).map((a) => a.handle)).toContain("dev");
      expect(await noAgentText(context, ["dev"])).not.toContain("is archived");
    }
  } finally {
    enableCaches(false);
  }
});

test("restoring an archived agent cannot take a handle claimed by a person in the meantime", async () => {
  const { db, org, agent, owner, general } = await setup();
  const context = {
    db,
    orgId: org.id,
    agentId: agent.id,
    channelId: general.id,
    runId: "",
    triggerMessageId: crypto.randomUUID(),
    threadRootId: crypto.randomUUID(),
  };
  for (const warm of [false, true]) {
    enableCaches(warm);
    try {
      await archiveAgent(db, owner.id, org.id, agent.id);
      expect(await noAgentText(context, ["dev"])).toContain("is archived");
      await updateMyProfile(db, owner.id, org.id, { handle: "dev" });
      expect(await noAgentText(context, ["dev"])).not.toContain("is archived");
      await expect(unarchiveAgent(db, owner.id, org.id, agent.id)).rejects.toMatchObject({
        code: "agent.handle_taken",
        params: { handle: "dev", suggestion: "dev-2" },
      });
      expect((await loadTeam(db, org.id)).map((a) => a.handle)).not.toContain("dev");
      await updateMyProfile(db, owner.id, org.id, { handle: "ana" });
      expect(await noAgentText(context, ["dev"])).toContain("is archived");
      await unarchiveAgent(db, owner.id, org.id, agent.id);
      expect((await loadTeam(db, org.id)).map((a) => a.handle)).toContain("dev");
    } finally {
      enableCaches(false);
    }
  }
});

test("c23f54b7f3 e8dd115582 tools find each renamed or imported agent by its written handle", async () => {
  const { db, org, owner } = await setup();
  const bots = await db
    .insert(agents)
    .values(
      Array.from({ length: 36 }, (_, i) => ({
        orgId: org.id,
        model: "claude-sonnet-5-5",
        name: `Bot ${i}`,
        handle: `now-${i}`,
        previousHandles: [`then-${i}`, `before-${i}`],
      })),
    )
    .returning();
  const key = (i: number) => `agent-${String(i).padStart(8, "0")}-c8d5-423f-ae59-25c1d0a1b2c3`;
  await db.insert(schema.importItems).values(
    bots.map((bot, i) => ({
      orgId: org.id,
      sourceApp: "openbotrun",
      sourceRef: "fixture",
      kind: "agent" as const,
      key: key(i),
      targetId: bot.id,
      hash: "test",
      createdByUserId: owner.id,
    })),
  );
  const old = await oldHandlesByAgent(db, org.id);
  for (const count of [1, 31, 32, 36]) {
    const subset = bots.slice(0, count);
    const names = subset.flatMap((bot, i) => [
      `@${key(i).slice(0, 32)}`,
      ...bot.previousHandles,
      bot.handle,
      `@${bot.handle.toUpperCase()}`,
    ]);
    const found = await agentsByHandle(db, org.id, [...names, "absent", ...names.slice().reverse(), "absent"]);
    expect(found.missing).toEqual(["absent"]);
    expect(found.rowOf("absent")).toBeUndefined();
    for (const [i, bot] of subset.entries()) {
      expect(old.get(bot.id)?.sort()).toEqual([...bot.previousHandles].sort());
      for (const written of [key(i).slice(0, 32), bot.handle, ...bot.previousHandles]) {
        expect(found.rowOf(`@${written.toUpperCase()}`)?.id).toBe(bot.id);
      }
    }
  }
});
