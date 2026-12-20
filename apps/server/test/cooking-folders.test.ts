import { expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp } from "./harness";

test("folder choices are owner-only, checked against the catalog and frozen while queued", async () => {
  const t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  const previous = process.env.DOUG_COOKING_TARGET;
  try {
    const owner = browser(t);
    const { user } = (await (await signUp(owner, "owner@example.com")).json()) as { user: { id: string } };
    const { orgId, agentId, channelId } = await seedOrg(owner);
    const admin = await joinByInvitation(t, owner, orgId, "other@example.com", { role: "admin" });
    const url = `/api/app/organizations/${orgId}/missions/cooking`;
    const projectId = crypto.randomUUID();
    await t.db.insert(schema.issueProjects).values({ id: projectId, orgId, name: "Custom name" });
    process.env.DOUG_COOKING_TARGET = JSON.stringify({
      orgId,
      ownerId: user.id,
      agents: [agentId],
      machineId: crypto.randomUUID(),
      modelHost: crypto.randomUUID(),
      repos: ["alpha", "beta"],
    });
    const link = { projectId, folderId: "alpha" };
    const bind = (json: Record<string, unknown>) => owner(`${url}/folder`, { json });
    expect(await (await admin(url)).json()).toMatchObject({ folders: [], bindings: [] });
    expect((await admin(`${url}/folder`, { json: link })).status).toBe(403);
    expect((await bind({ ...link, folderId: "../wrong" })).status).toBe(400);
    expect((await bind({ ...link, folderId: "gamma" })).status).toBe(404);
    expect((await bind({ ...link, projectId: crypto.randomUUID() })).status).toBe(404);
    expect((await bind({ projectId, create: true })).status).toBe(404);
    expect((await bind(link)).status).toBe(200);
    expect(await (await owner(url)).json()).toMatchObject({ bindings: [link] });
    const [m] = await t.db
      .insert(schema.missions)
      .values({
        orgId,
        agentId,
        ownerId: user.id,
        channelId,
        title: "Task",
        goal: "Task",
        threadRootId: crypto.randomUUID(),
        mainSessionId: crypto.randomUUID(),
      })
      .returning();
    if (!m) throw new Error("Missing mission");
    await t.db.insert(schema.cookingQueue).values({ orgId, userId: user.id, projectId, missionId: m.id });
    expect((await bind({ projectId, folderId: "beta" })).status).toBe(409);
    expect(await (await owner(url)).json()).toMatchObject({ bindings: [link] });
    const archived = crypto.randomUUID();
    await t.db
      .insert(schema.channels)
      .values({ orgId, id: archived, name: "closed", visibility: "private", archivedAt: new Date() });
    await t.db
      .update(schema.missions)
      .set({ channelId: archived, status: "paused" })
      .where(eq(schema.missions.id, m.id));
    expect((await bind({ projectId, folderId: "beta" })).status).toBe(409);
    await t.db.update(schema.missions).set({ status: "proposed" }).where(eq(schema.missions.id, m.id));
    expect((await bind({ projectId, folderId: "beta" })).status).toBe(200);
    expect(await t.db.select().from(schema.cookingQueue).where(eq(schema.cookingQueue.missionId, m.id))).toHaveLength(
      0,
    );
    expect(await t.db.select().from(schema.missions).where(eq(schema.missions.id, m.id))).toHaveLength(1);
  } finally {
    if (previous === undefined) delete process.env.DOUG_COOKING_TARGET;
    else process.env.DOUG_COOKING_TARGET = previous;
    await t.close();
  }
});
