import { expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { guardLaunch, lockCooking } from "../../../packages/engine/src/development/teams";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp } from "./harness";

test("Cooking assignments, priority and capacity stay scoped to one owner and project", async () => {
  const t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  try {
    const owner = browser(t);
    const { user } = (await (await signUp(owner, "owner@example.com")).json()) as { user: { id: string } };
    const { orgId, agentId, channelId } = await seedOrg(owner);
    const outsider = browser(t);
    await signUp(outsider, "other@example.com");
    const foreign = await seedOrg(outsider);
    const admin = await joinByInvitation(t, owner, orgId, "admin@example.com", { role: "admin" });
    const url = `/api/app/organizations/${orgId}/missions/cooking`;
    const change = (json: Record<string, unknown>) => owner(url, { json });
    const read = async () =>
      (await (await owner(url)).json()) as { items: { missionId: string }[]; policies: { memberIds: string[] }[] };
    const groupId = crypto.randomUUID(),
      projectId = crypto.randomUUID(),
      next = crypto.randomUUID();
    await t.db.insert(schema.agentGroups).values({ id: groupId, orgId, name: "Dev" });
    await t.db.insert(schema.issueProjects).values([
      { id: projectId, orgId, name: "Mobile" },
      { id: next, orgId, name: "Server" },
    ]);
    const config = {
      action: "configure",
      projectId,
      groupIds: [groupId],
      agentIds: [],
      order: "manual",
      concurrency: 1,
    };
    expect((await change({ ...config, concurrency: 0 })).status).toBe(400);
    expect((await change({ ...config, agentIds: [foreign.agentId] })).status).toBe(404);
    expect((await change({ ...config, groupIds: [crypto.randomUUID()] })).status).toBe(404);
    expect((await change(config)).status).toBe(200);
    expect((await read()).policies[0]?.memberIds).not.toContain(agentId);
    const rows = await t.db
      .insert(schema.missions)
      .values(
        ["one", "two", "three"].map((title) => ({
          title,
          orgId,
          agentId,
          ownerId: user.id,
          channelId,
          goal: title,
          threadRootId: crypto.randomUUID(),
          mainSessionId: crypto.randomUUID(),
        })),
      )
      .returning();
    const [first, second, third] = rows;
    if (!first || !second || !third) throw new Error("Missing proposal");
    const add = { action: "add", projectId, missionId: first.id };
    expect((await change(add)).status).toBe(403);
    await t.db.update(schema.agents).set({ groupId }).where(eq(schema.agents.id, agentId));
    expect((await read()).policies[0]?.memberIds).toContain(agentId);
    expect((await change({ ...config, projectId: next, agentIds: [agentId], groupIds: [] })).status).toBe(200);
    expect((await read()).policies).toHaveLength(2);
    expect(await (await admin(url)).json()).toMatchObject({ policies: [] });
    expect((await change(add)).status).toBe(200);
    expect((await change({ ...add, missionId: second.id })).status).toBe(200);
    expect((await change({ ...add, missionId: third.id, projectId: next })).status).toBe(200);
    const move = { action: "move", missionId: second.id, projectId, direction: "up" };
    expect((await change(move)).status).toBe(200);
    expect((await read()).items.map((r) => r.missionId)).toEqual([second.id, first.id, third.id]);
    const check = (mission: (typeof rows)[number]) =>
      t.db.transaction((db) => guardLaunch(db, user.id, orgId, mission));
    await expect(check(first)).rejects.toThrow("first proposal");
    await check(second);
    expect((await change({ ...config, order: "fifo" })).status).toBe(200);
    expect((await change(move)).status).toBe(409);
    expect((await read()).items.map((r) => r.missionId)).toEqual([first.id, second.id, third.id]);
    await t.db.update(schema.missions).set({ status: "active" }).where(eq(schema.missions.id, first.id));
    await expect(check(second)).rejects.toThrow("capacity");
    await check(third);
    await t.db.update(schema.agents).set({ groupId: null }).where(eq(schema.agents.id, agentId));
    await expect(check(second)).rejects.toThrow("team");
    await check(third);
  } finally {
    await t.close();
  }
});

test("private planning boards reject lost updates, inaccessible links and writes to archived projects", async () => {
  const t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  try {
    const owner = browser(t);
    const { user } = (await (await signUp(owner, "owner@example.com")).json()) as { user: { id: string } };
    const { orgId, agentId, channelId } = await seedOrg(owner);
    const other = await joinByInvitation(t, owner, orgId, "admin@example.com", { role: "admin" });
    const projectId = crypto.randomUUID(),
      another = crypto.randomUUID();
    await t.db.insert(schema.issueProjects).values([
      { orgId, id: projectId, name: "One" },
      { orgId, id: another, name: "Two" },
    ]);
    const base = `/api/app/organizations/${orgId}/missions/cooking/boards/`;
    const url = base + projectId;
    const initial = { revision: 0, projectId, cards: [] };
    expect((await browser(t)(url)).status).toBe(401);
    expect(await (await owner(url)).json()).toEqual(initial);
    const card = { id: crypto.randomUUID(), title: "Estimate", notes: "private\nnotes", kind: "note", stage: "ideas" };
    const save = (revision: number, cards: Record<string, unknown>[]) =>
      owner(url, { method: "PUT", json: { revision, cards } });
    expect((await save(0, [card, card])).status).toBe(400);
    expect((await save(0, [{ ...card, title: "  " }])).status).toBe(400);
    expect((await save(0, [{ ...card, notes: "x".repeat(8001) }])).status).toBe(400);
    expect((await save(0, [{ ...card, missionId: crypto.randomUUID() }])).status).toBe(404);
    const writes = await Promise.all([save(0, [card]), save(0, [card])]);
    expect(writes.map((w) => w.status).sort()).toEqual([200, 409]);
    expect(await (await owner(url)).json()).toEqual({ projectId, revision: 1, cards: [card] });
    expect(await (await other(url)).json()).toEqual(initial);
    expect(await (await owner(base + another)).json()).toEqual({ ...initial, projectId: another });
    expect((await t.db.select().from(schema.missions)).length).toBe(0);
    const missionId = crypto.randomUUID();
    await t.db.insert(schema.missions).values({
      id: missionId,
      orgId,
      agentId,
      channelId,
      ownerId: user.id,
      threadRootId: crypto.randomUUID(),
      mainSessionId: crypto.randomUUID(),
      title: "Check",
      goal: "Check",
    });
    await t.db.insert(schema.cookingQueue).values({ orgId, userId: user.id, projectId, missionId });
    const linked = { ...card, missionId };
    expect((await save(1, [linked])).status).toBe(200);
    expect((await save(1, [])).status).toBe(409);
    expect((await other(url, { method: "PUT", json: { revision: 0, cards: [linked] } })).status).toBe(404);
    expect((await owner(base + another, { method: "PUT", json: { revision: 0, cards: [linked] } })).status).toBe(404);
    await t.db
      .update(schema.issueProjects)
      .set({ archivedAt: new Date() })
      .where(eq(schema.issueProjects.id, projectId));
    expect((await owner(url)).status).toBe(404);
    expect((await save(2, [])).status).toBe(404);
  } finally {
    await t.close();
  }
});

test("an archived channel neither blocks the first visible proposal nor frees reserved capacity", async () => {
  const t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  try {
    const owner = browser(t);
    const { user } = (await (await signUp(owner, "owner@example.com")).json()) as { user: { id: string } };
    const { orgId, agentId, channelId } = await seedOrg(owner);
    const projectId = crypto.randomUUID(),
      archived = crypto.randomUUID();
    await t.db.insert(schema.issueProjects).values({ orgId, id: projectId, name: "Two channels" });
    await t.db
      .insert(schema.channels)
      .values({ orgId, id: archived, name: "past", visibility: "private", archivedAt: new Date() });
    const rows = await t.db
      .insert(schema.missions)
      .values(
        [archived, channelId, archived, channelId].map((id, i) => ({
          orgId,
          agentId,
          channelId: id,
          ownerId: user.id,
          threadRootId: crypto.randomUUID(),
          mainSessionId: crypto.randomUUID(),
          goal: "Test",
          title: String(i),
        })),
      )
      .returning();
    const [hidden, first, gap, last] = rows;
    if (!hidden || !first || !gap || !last) throw new Error("Missing proposals");
    for (const row of rows)
      await t.db.insert(schema.cookingQueue).values({ orgId, userId: user.id, projectId, missionId: row.id });
    const url = `/api/app/organizations/${orgId}/missions/cooking`;
    const change = (json: Record<string, unknown>) => owner(url, { json });
    const config = { action: "configure", agentIds: [agentId], groupIds: [], projectId, order: "fifo", concurrency: 1 };
    expect((await change(config)).status).toBe(200);
    const check = (m: (typeof rows)[number], actor = user.id) =>
      t.db.transaction((db) => guardLaunch(db, user.id, orgId, m, actor));
    await check(first);
    await expect(check(last)).rejects.toThrow("first proposal");
    expect((await change({ ...config, order: "manual" })).status).toBe(200);
    const move = { action: "move", direction: "up", projectId, missionId: last.id };
    expect((await change({ ...move, missionId: gap.id })).status).toBe(404);
    const response = await change(move);
    expect(response.status).toBe(200);
    const view = (await response.json()) as { items: { missionId: string }[] };
    expect(view.items.map((r) => r.missionId)).toEqual([last.id, first.id]);
    await check(last);
    await t.db.update(schema.missions).set({ status: "active" }).where(eq(schema.missions.id, hidden.id));
    await expect(check(last)).rejects.toThrow("capacity");
    await t.db.update(schema.missions).set({ status: "paused" }).where(eq(schema.missions.id, first.id));
    await check({ ...first, status: "paused" });
    await expect(check({ ...first, status: "paused" }, "other")).rejects.toThrow();
  } finally {
    await t.close();
  }
});

test("per-agent project reservations serialize launches, skip saturated heads and keep sessions separate", async () => {
  const t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  try {
    const owner = browser(t);
    const { user } = (await (await signUp(owner, "parallel@example.com")).json()) as { user: { id: string } };
    const { orgId, agentId, channelId } = await seedOrg(owner);
    const second = crypto.randomUUID();
    await t.db
      .insert(schema.agents)
      .values({ id: second, name: "Dev", handle: "devparallel", model: "test", orgId, ownerUserId: user.id });
    const admin = await joinByInvitation(t, owner, orgId, "parallel-admin@example.com", { role: "admin" });
    const url = `/api/app/organizations/${orgId}/missions/cooking`;
    const change = (json: Record<string, unknown>) => owner(url, { json });
    const limit = { action: "agentLimit", agentId, maxProjects: 1 };
    expect((await change({ ...limit, maxProjects: 0 })).status).toBe(400);
    expect((await change({ ...limit, maxProjects: 17 })).status).toBe(400);
    expect((await change({ ...limit, agentId: crypto.randomUUID() })).status).toBe(404);
    expect((await change(limit)).status).toBe(200);
    expect(await (await admin(url)).json()).toMatchObject({ agentLimits: [] });
    const a = crypto.randomUUID(),
      b = crypto.randomUUID();
    await t.db.insert(schema.issueProjects).values([
      { orgId, id: a, name: "App" },
      { orgId, id: b, name: "API" },
    ]);
    const seed = async (projectId: string, id = agentId) => {
      const [m] = await t.db
        .insert(schema.missions)
        .values({
          orgId,
          agentId: id,
          channelId,
          ownerId: user.id,
          goal: "Inspect",
          title: "Inspect",
          mainSessionId: crypto.randomUUID(),
          threadRootId: crypto.randomUUID(),
        })
        .returning();
      if (!m) throw new Error("Missing mission");
      expect((await change({ action: "add", projectId, missionId: m.id })).status).toBe(200);
      return m;
    };
    const first = await seed(a),
      other = await seed(b);
    const start = (m: typeof first) =>
      t.db.transaction(async (db) => {
        await lockCooking(db, user.id, orgId);
        await guardLaunch(db, user.id, orgId, m);
        await db.update(schema.missions).set({ status: "active" }).where(eq(schema.missions.id, m.id));
      });
    const attempts = await Promise.allSettled([start(first), start(other)]);
    expect(attempts.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const [live, waiting, occupied, pending] =
      attempts[0]?.status === "fulfilled" ? ([first, other, a, b] as const) : ([other, first, b, a] as const);
    const same = await seed(occupied);
    await start(same);
    expect(same.mainSessionId).not.toBe(live.mainSessionId);
    expect(same.threadRootId).not.toBe(live.threadRootId);
    await t.db.update(schema.missions).set({ status: "paused" }).where(eq(schema.missions.id, live.id));
    await t.db.update(schema.missions).set({ status: "awaiting_close" }).where(eq(schema.missions.id, same.id));
    await expect(start(waiting)).rejects.toThrow("project capacity");
    const next = await seed(pending, second);
    const config = {
      action: "configure",
      projectId: pending,
      agentIds: [],
      groupIds: [],
      order: "fifo",
      concurrency: 2,
    };
    const result = (await (await change(config)).json()) as { items: { missionId: string; blockedBy?: string }[] };
    expect(result).toMatchObject({ agentLimits: [{ agentId, maxProjects: 1, activeProjects: 1 }] });
    expect(result.items.find((r) => r.missionId === waiting.id)?.blockedBy).toBe("agent");
    expect(result.items.find((r) => r.missionId === next.id)?.blockedBy).toBeUndefined();
    await start(next);
    expect((await change({ ...limit, maxProjects: 2 })).status).toBe(200);
    await start(waiting);
    expect(await (await owner(url)).json()).toMatchObject({
      agentLimits: [{ agentId, maxProjects: 2, activeProjects: 2 }],
    });
  } finally {
    await t.close();
  }
});
