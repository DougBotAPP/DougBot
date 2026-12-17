import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
afterEach(() => t.close());

const OPEN = { mode: "everyone", userIds: [], roleIds: [], consultable: true };

test("every agent answers the whole team, whatever an older app sends as who may talk to it", async () => {
  t = await createTestServer();
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const bia = await joinByInvitation(t, owner, orgId, "bia@example.com");
  const org = `/api/app/organizations/${orgId}`;

  const res = await owner(`${org}/agents`, {
    json: { name: "Rex", handle: "rex", audience: { mode: "owner", userIds: [], consultable: false } },
  });
  expect(res.status).toBe(201);
  const rex = (await res.json()) as { id: string; audience: unknown };
  expect(rex.audience).toEqual(OPEN);
  const patched = await owner(`${org}/agents/${rex.id}`, {
    method: "PATCH",
    json: { audience: { mode: "people", userIds: [], roleIds: [crypto.randomUUID()] } },
  });
  expect(patched.status).toBe(200);
  expect(((await patched.json()) as { audience: unknown }).audience).toEqual(OPEN);

  // One narrowed before, by someone or by a change of its AI: it answers her all the same.
  await t.db.update(schema.agents).set({ audienceMode: "owner" }).where(eq(schema.agents.id, rex.id));
  const { agents } = (await (await bia(`${org}/agents`)).json()) as {
    agents: { id: string; canTalk: boolean; audience: unknown }[];
  };
  expect(agents.find((a) => a.id === rex.id)).toMatchObject({ canTalk: true, audience: OPEN });
  expect((await bia(`${org}/dms`, { json: { agentId: rex.id } })).status).toBe(200);
});
