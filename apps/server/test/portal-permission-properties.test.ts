import { expect, test } from "bun:test";
import { createFakeApprovalPortal } from "@dougbot/adapters";
import { countQueries, eq, schema } from "@dougbot/db";
import { membershipPortals, postPersonMessage, requireChangePermission } from "@dougbot/engine";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp } from "./harness";

test("5807d01e2a: permissions follow each role change and closed workspaces reject writes inside and outside the portal API", async () => {
  const portal = createFakeApprovalPortal();
  const t = await createTestServer({ approvalPortal: portal, env: { ALLOW_SIGNUP: "true" } });
  try {
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId, channelId } = await seedOrg(owner);
    const member = await joinByInvitation(t, owner, orgId, "editor@example.com");
    const userId = ((await (await member("/api/app/me")).json()) as { user: { id: string } }).user.id;
    const base = `/api/app/organizations/${orgId}`;
    const role = (await (
      await owner(`${base}/roles`, { json: { name: "Finance", color: "amber", permissions: ["administrator"] } })
    ).json()) as { id: string };
    const list = await portal.createList("aurora", "Finance", "finance");
    const card = await portal.createCard("aurora", { title: "Invoice", list: list.id });
    const read = () => member(`${base}/portal/clients/aurora/plan`);
    const write = () => member(`${base}/portal/cards/${card.id}`, { method: "PATCH", json: { title: "Invoice" } });
    for (const admin of [true, false, true, false]) {
      expect(
        (await owner(`${base}/members/${userId}/roles`, { method: "PUT", json: { roleIds: admin ? [role.id] : [] } }))
          .status,
      ).toBe(200);
      const plan = await read();
      expect(plan.status).toBe(200);
      expect((await plan.text()).includes(card.id)).toBe(admin);
      expect((await write()).status).toBe(admin ? 200 : 400);
    }
    for (const standing of ["active", "suspended"] as const) {
      for (const deleting of [true, false]) {
        await t.db
          .update(schema.organizations)
          .set({ standing, deletionDueAt: deleting ? new Date(Date.now() + 86400000) : null })
          .where(eq(schema.organizations.id, orgId));
        expect((await read()).status).toBe(standing === "active" ? 200 : 403);
        if (standing === "active" && !deleting) {
          expect((await write()).status).toBe(400);
          continue;
        }
        expect((await write()).status).toBe(403);
        const code = standing === "suspended" ? "org.suspended" : "org.deleting";
        await expect(requireChangePermission(t.db, userId, orgId, "post")).rejects.toMatchObject({ code });
        await expect(
          postPersonMessage({ db: t.db, pubsub: t.adapters.pubsub }, userId, orgId, channelId, {
            body: "late transcript",
          }),
        ).rejects.toMatchObject({ code });
      }
    }
  } finally {
    await t.close();
  }
});

test("portal badges follow the membership switch and provider without more SQL per workspace", async () => {
  const t = await createTestServer({ approvalPortalEmbedded: true });
  try {
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const me = async () => {
      const res = await owner("/api/app/me");
      expect(res.status).toBe(200);
      return (await res.json()) as {
        user: { id: string };
        organizations: { id: string; projectManagement: boolean; portal: boolean; portalEmbedded: boolean }[];
      };
    };
    const userId = (await me()).user.id;
    const ids = Array.from({ length: 12 }, () => crypto.randomUUID());
    let one = 0;
    for (const batch of [ids.slice(0, 1), ids.slice(1)]) {
      await t.db
        .insert(schema.organizations)
        .values(batch.map((id) => ({ id, name: id, createdAt: new Date(1600000000000 + ids.indexOf(id) * 1000) })));
      await t.db
        .insert(schema.organizationMembers)
        .values(batch.map((orgId) => ({ orgId, userId, role: "owner" as const })));
      const settings = batch.filter((id) => ids.indexOf(id) % 3 !== 0);
      if (settings.length)
        await t.db
          .insert(schema.organizationSettings)
          .values(settings.map((orgId) => ({ orgId, projectManagement: ids.indexOf(orgId) % 3 === 1 })));
      const { queries, result } = await countQueries(me);
      if (batch.length === 1) one = queries;
      expect(queries).toBe(one);
      expect(result.organizations.map((m) => m.id)).toEqual(ids.slice(0, batch.length === 1 ? 1 : ids.length));
      for (const [i, m] of result.organizations.entries()) {
        const on = i % 3 !== 2;
        expect(m).toMatchObject({ projectManagement: on, portal: on, portalEmbedded: on });
      }
    }
    const portal = createFakeApprovalPortal();
    for (const on of [false, true])
      for (const exists of [false, true])
        for (const embedded of [false, true]) {
          const list = ids.map((orgId) => ({ orgId, projectManagement: on }));
          const calls: string[] = [];
          const provider = {
            forOrg: async (id: string) => {
              calls.push(id);
              return exists ? portal : null;
            },
            embedded: async (id: string) => {
              calls.push(id);
              return embedded;
            },
            inUse: async () => [],
          };
          const custom = await membershipPortals(t.db, provider, list);
          expect(calls.sort()).toEqual((!on ? [] : exists ? [...ids, ...ids] : [...ids]).sort());
          expect(custom).toEqual(new Map(on && exists ? ids.map((id) => [id, embedded]) : []));
          const single = await countQueries(() => membershipPortals(t.db, exists ? portal : null, list, embedded));
          expect(single.result).toEqual(new Map(on && exists ? ids.slice(0, 1).map((id) => [id, embedded]) : []));
          expect(single.queries).toBe(on && exists ? 2 : 0);
          expect((await membershipPortals(t.db, portal, list.slice(1), embedded)).size).toBe(0);
        }
  } finally {
    await t.close();
  }
});
