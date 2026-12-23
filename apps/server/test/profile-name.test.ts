import { afterEach, expect, test } from "bun:test";
import { orgTopic } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import {
  addChannelMember,
  buildRunContext,
  createAgent,
  createAgentRuns,
  createOrganization,
  enableCaches,
  insertMessage,
  peopleHere,
} from "@dougbot/engine";
import { browser, createTestServer, joinByInvitation, signUp, type TestServer } from "./harness";

let t: TestServer;
afterEach(() => {
  enableCaches(false);
  return t.close();
});

test("07a9e29177 f9b9ef2d24: every rename updates both the author of an earlier message and the roster", async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  const person = browser(t);
  await signUp(person, "bia@example.com");
  const [user] = await t.db.select().from(schema.users).where(eq(schema.users.email, "bia@example.com"));
  if (!user) throw Error("missing user");
  const contexts: Array<() => Promise<string>> = [];
  for (let i = 0; i < 2; i++) {
    const {
      organization: { id: orgId },
      general: { id: channelId },
    } = await createOrganization(t.db, user.id, { name: `Equipe ${i}` });
    const agent = await createAgent(
      t.db,
      user.id,
      orgId,
      { name: "Dev", handle: "dev" },
      { model: "claude-sonnet-5-5" },
    );
    await addChannelMember(t.db, user.id, orgId, channelId, { agentId: agent.id });
    const m = await insertMessage(t.db, {
      orgId,
      channelId,
      author: { type: "person", userId: user.id },
      body: "@dev confira o relatório",
    });
    const [run] = await t.db.transaction((tx) => createAgentRuns(tx, m, [agent.id], "mention"));
    if (!run) throw Error("missing run");
    contexts.push(async () => {
      const roster = await peopleHere(t.db, orgId);
      const name = roster.find((p) => p.userId === user.id)?.name;
      if (!name) throw Error("missing member");
      const ctx = await buildRunContext(t.db, run, agent, { maxMessages: 10 });
      expect(JSON.stringify(ctx.messages)).toContain(`[${name}]: @dev confira o relatório`);
      return name;
    });
  }
  enableCaches();
  for (const name of ["bia", "Bia Souza", "Beatriz Ávila", "Bia Souza"]) {
    if (name !== "bia") expect((await person("/api/auth/update-user", { json: { name } })).status).toBe(200);
    for (const read of contexts) expect(await read()).toBe(name);
  }
});

test("a sign-up whose name is its password makes no account", async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  const res = await browser(t)("/api/auth/sign-up/email", {
    json: { email: "bia@example.com", password: "correct horse battery", name: " correct horse battery " },
  });
  expect(res.status).toBe(400);
  expect(((await res.json()) as { code: string }).code).toBe("NAME_IS_PASSWORD");
  expect(await t.db.select().from(schema.users).where(eq(schema.users.email, "bia@example.com"))).toEqual([]);
});

test("a new name reaches every workspace the person is in", async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  const bia = browser(t);
  await signUp(bia, "bia@example.com");
  const ana = browser(t);
  await signUp(ana, "ana@example.com");
  const orgIds: string[] = [];
  for (const owner of [bia, ana]) {
    const res = await owner("/api/app/organizations", { json: { name: "Acme" } });
    orgIds.push(((await res.json()) as { organization: { id: string } }).organization.id);
  }
  await joinByInvitation(t, ana, orgIds[1] as string, "bia@example.com", { as: bia });
  // A workspace she isn't in hears nothing.
  const carla = browser(t);
  await signUp(carla, "carla@example.com");
  const other = await carla("/api/app/organizations", { json: { name: "Other" } });
  const otherId = ((await other.json()) as { organization: { id: string } }).organization.id;
  const phone = browser(t);
  await phone("/api/auth/sign-in/email", { json: { email: "bia@example.com", password: "correct horse battery" } });
  expect(((await (await phone("/api/app/me")).json()) as { user: { name: string } }).user.name).toBe("bia");
  const heard: string[] = [];
  for (const orgId of [...orgIds, otherId])
    t.adapters.pubsub.subscribe(orgTopic(orgId), (e) => {
      if ((e as { event?: { type?: string } }).event?.type === "org.members") heard.push(orgId);
    });
  expect((await bia("/api/auth/update-user", { json: { name: "Bia Souza" } })).status).toBe(200);
  expect(heard.sort()).toEqual([...orgIds].sort());
  // Her other devices read it in `me`.
  const me = (await (await phone("/api/app/me")).json()) as { user: { name: string } };
  expect(me.user.name).toBe("Bia Souza");
  // The photo is theirs everywhere too; a handle is one workspace's.
  heard.length = 0;
  expect((await bia(`/api/app/organizations/${orgIds[0]}/me/avatar`, { method: "DELETE" })).status).toBe(204);
  expect(heard.sort()).toEqual([...orgIds].sort());
  heard.length = 0;
  const renamed = await bia(`/api/app/organizations/${orgIds[0]}/me`, { method: "PATCH", json: { handle: "bias" } });
  expect(renamed.status).toBe(200);
  expect(heard).toEqual([orgIds[0] as string]);
});
