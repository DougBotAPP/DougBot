import { expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { browser, createTestServer, seedOrg, signUp } from "./harness";

test("9ed7843e8e 9efdac3ab6 a2d3bec01a 41a88f137c: invitation previews agree on the roster, logo and closed workspace across state changes", async () => {
  const t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  try {
    const owner = browser(t),
      stranger = browser(t),
      guest = browser(t);
    await signUp(owner, "owner@example.com");
    await signUp(stranger, "stranger@example.com");
    const { orgId, agentId, credentialId } = await seedOrg(owner);
    const org = `/api/app/organizations/${orgId}`;
    const invite = async (path: string, json: Record<string, string>) => {
      const response = await owner(org + path, { json });
      expect(response.status).toBe(201);
      const { url } = (await response.json()) as { url: string };
      return `/api/app/invitations/${url.split("/invite/")[1]}`;
    };
    const link = await invite("/invite-links", {});
    const email = await invite("/invitations", { email: "invitee@example.com", role: "member" });
    const put = await owner(`${org}/logo`, {
      method: "PUT",
      json: {
        imageBase64: Buffer.from([255, 216, 255, 218, 0, 2, 1, 255, 217]).toString("base64"),
        contentType: "image/jpeg",
      },
    });
    expect(put.status).toBe(200);
    const file = ((await put.json()) as { logo: string }).logo.split("/").pop();
    const roster = [agentId];
    for (let i = 1; i < 7; i++) {
      const res = await owner(`${org}/agents`, {
        json: { name: `Person ${i}`, handle: `person${i}`, credentialId, model: "claude-sonnet-5-5" },
      });
      expect(res.status).toBe(201);
      roster.push(((await res.json()) as { id: string }).id);
    }
    for (const standing of ["active", "hold", "suspended", "active"] as const)
      for (const deleting of [true, false]) {
        const open = standing === "active" && !deleting;
        await t.db
          .update(schema.organizations)
          .set({ standing, deletionDueAt: deleting ? new Date(Date.now() + 86400000) : null })
          .where(eq(schema.organizations.id, orgId));
        for (const path of [link, email]) {
          const logo = `${path}/logo/${file}`;
          const preview = await (await guest(path)).json();
          expect((await guest(logo)).status).toBe(open ? 200 : 404);
          if (open) expect(preview).toMatchObject({ logo, moreAgents: 3 });
          else {
            expect(preview).toEqual({
              orgName: "Acme",
              email: "",
              kind: path === link ? "link" : "email",
              role: "member",
              invitedBy: null,
              agents: [],
              closed: true,
            });
            expect(await (await stranger(path)).json()).toEqual(preview);
            if (path === link)
              expect(await (await owner(link)).json()).toMatchObject({ closed: true, you: { member: true, orgId } });
          }
        }
      }
    // Make the ranking unambiguous even if creation timestamps coincide.
    for (const [i, id] of roster.entries())
      await t.db
        .update(schema.agents)
        .set({ createdAt: new Date(1_700_000_000_000 + i * 1000) })
        .where(eq(schema.agents.id, id));
    while (true) {
      for (const path of [link, email]) {
        const preview = (await (await guest(path)).json()) as { agents: { id: string }[]; moreAgents?: number };
        expect(preview.agents.map((row) => row.id)).toEqual(roster.slice(0, 4));
        expect(preview.moreAgents).toBe(roster.length > 4 ? roster.length - 4 : undefined);
      }
      const removed = roster.shift();
      if (!removed) break;
      await t.db.update(schema.agents).set({ archivedAt: new Date() }).where(eq(schema.agents.id, removed));
    }
  } finally {
    await t.close();
  }
}, 30000);
