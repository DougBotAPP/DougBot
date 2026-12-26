import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { agentSkillByName, enabledSkills, insertMessage, openDm, rightHandId } from "@dougbot/engine";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

let server: TestServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

const frame =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";
const facts = {
  name: "Gerar relatório",
  description: "Quando eu pedir o relatório mensal.",
  steps: ["Abra os relatórios.", "Escolha [mês]."],
  check: "Confira o período.",
};
const input = { consent: true, frames: [frame], language: "pt-BR" };

test("only approved frames reach the gateway, and unreadable or sensitive results never become skills", async () => {
  let answer = facts;
  let vision = true;
  server = await createTestServer({
    env: { ALLOW_SIGNUP: "true" },
    reply: () => ({ chunks: [JSON.stringify(answer)], ...(vision ? {} : { imagesLeftOut: true as const }) }),
  });
  const owner = browser(server);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const path = `/api/app/organizations/${orgId}/skills/teach/draft`;
  const outsider = browser(server);
  await signUp(outsider, "other@example.com");
  const before = server.provider.calls.length;
  expect((await outsider(path, { json: input })).status).toBe(403);
  for (const json of [
    { ...input, consent: false },
    { ...input, frames: [] },
    { ...input, frames: ["YWJj"] },
    { ...input, frames: Array(13).fill(frame) },
  ]) {
    expect((await owner(path, { json })).status).toBe(400);
  }
  expect(server.provider.calls).toHaveLength(before);
  const result = await owner(path, { json: input });
  const data = await result.json();
  expect(data).toMatchObject({ name: "gerar-relatorio", canEnable: true, description: facts.description });
  expect(result.headers.get("cache-control")).toContain("no-store");
  expect(JSON.stringify(data)).toContain("2. Escolha [mês].");
  expect(JSON.stringify(data)).not.toContain(frame);
  const request = server.provider.calls.at(-1)?.request;
  expect(request?.tools).toBeUndefined();
  expect(request?.messages.at(-1)?.content).toMatchObject([{ images: [{ data: frame, mediaType: "image/jpeg" }] }]);
  answer = { ...facts, check: "ana@example.org" };
  expect(await (await owner(path, { json: input })).json()).toMatchObject({ error: { code: "skill.teach_sensitive" } });
  answer = { ...facts, steps: [] };
  expect(await (await owner(path, { json: input })).json()).toMatchObject({ error: { code: "skill.teach_unclear" } });
  vision = false;
  expect(await (await owner(path, { json: input })).json()).toMatchObject({ error: { code: "skill.teach_vision" } });
  expect(await server.db.select().from(schema.skills)).toHaveLength(0);
  expect(await server.db.select().from(schema.agentRuns)).toHaveLength(0);
}, 30_000);

test("only reviewed text saves, privately and without running. Assignment respects editor rights and requires a person's run", async () => {
  server = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  const owner = browser(server);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const member = await joinByInvitation(server, owner, orgId, "member@example.com");
  const path = `/api/app/organizations/${orgId}/skills/teach`;
  const text = {
    name: "relatorio",
    description: facts.description,
    body: "Abra os relatórios.",
    enable: true,
    reviewed: true,
  };
  for (const json of [
    { ...text, reviewed: false },
    { ...text, frames: [frame] },
    { ...text, body: "senha: hunter223" },
    { ...text, body: "Enviar para a@example.com" },
  ]) {
    expect((await owner(path, { json })).status).toBe(400);
  }
  expect((await member(path, { json: text })).status).toBe(403);
  const db = server.db;
  expect(await db.select().from(schema.skills)).toHaveLength(0);
  const unassigned = await member(path, { json: { ...text, enable: false } });
  expect(unassigned.status).toBe(201);
  expect(await db.select().from(schema.agentSkills)).toHaveLength(0);
  const saved = await owner(path, { json: text });
  const skill = (await saved.json()) as { id: string; ownerUserId: string };
  expect(saved.status).toBe(201);
  expect(skill).toMatchObject({ name: text.name, body: text.body, defaultForNewAgents: false, files: [] });
  expect((await owner(path, { json: text })).status).toBe(409);
  expect((await member(`/api/app/organizations/${orgId}/skills/${skill.id}`)).status).toBe(404);
  const agentId = await rightHandId(db, orgId);
  if (!agentId) throw new Error("Missing Doug");
  const assigned = await db.select().from(schema.agentSkills).where(eq(schema.agentSkills.skillId, skill.id));
  expect(assigned).toMatchObject([{ agentId, enabled: true }]);
  expect(await db.select().from(schema.agentRuns)).toHaveLength(0);
  expect(await db.select().from(schema.routines)).toHaveLength(0);
  expect(await enabledSkills(db, orgId, agentId)).toHaveLength(0);
  const dm = await openDm(db, skill.ownerUserId, orgId, { agentId });
  const msg = await insertMessage(db, {
    orgId,
    channelId: dm.id,
    author: { type: "person", userId: skill.ownerUserId },
    body: "$relatorio",
  });
  const [run] = await db
    .insert(schema.agentRuns)
    .values({
      orgId,
      agentId,
      channelId: dm.id,
      threadRootId: msg.id,
      triggerMessageId: msg.id,
      trigger: "mention",
      hop: 1,
      status: "running",
    })
    .returning();
  if (!run) throw new Error("No run");
  expect((await enabledSkills(db, orgId, agentId, run.id)).map((s) => s.id)).toEqual([skill.id]);
  expect((await agentSkillByName(db, orgId, agentId, text.name, run.id))?.body).toBe(text.body);
  // The same person and private destination as above. The routine's creator is still not an interactive request.
  const scheduled = await insertMessage(db, {
    orgId,
    channelId: dm.id,
    author: { type: "person", userId: skill.ownerUserId },
    body: "$relatorio",
    meta: {
      routineBrief: {
        routineId: crypto.randomUUID(),
        routineRunId: crypto.randomUUID(),
        creatorUserId: skill.ownerUserId,
        deliverTo: { channelId: dm.id },
      },
    },
  });
  const [background] = await db
    .insert(schema.agentRuns)
    .values({
      orgId,
      agentId,
      channelId: dm.id,
      threadRootId: scheduled.id,
      triggerMessageId: scheduled.id,
      trigger: "mention",
      hop: 1,
      status: "running",
      background: true,
    })
    .returning();
  if (!background) throw new Error("Missing routine run");
  expect(await enabledSkills(db, orgId, agentId, background.id)).toHaveLength(0);
  expect(await agentSkillByName(db, orgId, agentId, text.name, background.id)).toBeNull();
}, 30_000);
