import { afterEach, expect, test } from "bun:test";
import { schema } from "@dougbot/db";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
afterEach(() => t.close());

test("search context follows the visible timeline or thread, even between messages with the same timestamp", async () => {
  t = await createTestServer();
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, agentId, channelId } = await seedOrg(owner);
  const base = `/api/app/organizations/${orgId}`;
  const at = new Date();
  const message = (body: string, threadId?: string) => ({
    id: Bun.randomUUIDv7(),
    orgId,
    channelId,
    threadId,
    body,
    createdAt: at,
    authorType: "agent" as const,
    authorAgentId: agentId,
  });
  const first = message("First");
  const root = message("Which cover?");
  const answer = message("The second", root.id);
  const next = message("Other topic");
  const reply = message("Then cinnamon", root.id);
  const last = message("Deal", root.id);
  await t.db
    .insert(schema.messages)
    .values([
      first,
      root,
      answer,
      next,
      { ...message("Removed", root.id), deletedAt: at },
      { ...message("Internal", root.id), meta: { notice: { kind: "follow_up" } } },
      message("Other thread", first.id),
      reply,
      last,
    ]);
  const context = async (id: string) => {
    const response = await owner(`${base}/search?in=${channelId}&around=${id}`);
    expect(response.status).toBe(200);
    const { hits } = (await response.json()) as { hits: { snippet: string; author: { name: string } }[] };
    for (const hit of hits) expect(hit.author.name).toBe("Dev");
    return hits.map((h) => h.snippet);
  };
  expect(await context(root.id)).toEqual([first.body, root.body, next.body]);
  expect(await context(answer.id)).toEqual([root.body, answer.body, reply.body]);
  expect(await context(reply.id)).toEqual([answer.body, reply.body, last.body]);
  expect(await context(last.id)).toEqual([reply.body, last.body]);
  await t.db.insert(schema.threads).values({ orgId, channelId, rootMessageId: root.id, state: "archived" });
  expect(await context(answer.id)).toEqual([]);
  expect(await context(root.id)).toEqual([first.body, root.body, next.body]);
});

test("search context rechecks the place even for a known id, including admins outside a DM", async () => {
  t = await createTestServer();
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, agentId, channelId } = await seedOrg(owner);
  const member = await joinByInvitation(t, owner, orgId, "member@example.com");
  const base = `/api/app/organizations/${orgId}`;
  const other = (await (await owner(`${base}/channels`, { json: { name: "private" } })).json()) as { id: string };
  const dm = (await (await member(`${base}/dms`, { json: { agentId } })).json()) as { channelId: string };
  const post = async (as: typeof owner, place: string, body: string) => {
    const response = await as(`${base}/channels/${place}/messages`, { json: { body } });
    expect(response.status).toBe(201);
    return ((await response.json()) as { id: string }).id;
  };
  const secret = await post(owner, other.id, "Channel only");
  const personal = await post(member, dm.channelId, "DM only");
  const context = async (as: typeof owner, place: string, id: string) => {
    const response = await as(`${base}/search?in=${place}&around=${id}`);
    expect(response.status).toBe(200);
    return ((await response.json()) as { hits: { snippet: string }[] }).hits.map((h) => h.snippet);
  };
  expect(await context(owner, other.id, secret)).toEqual(["Channel only"]);
  expect(await context(member, other.id, secret)).toEqual([]);
  expect(await context(member, dm.channelId, personal)).toEqual(["DM only"]);
  expect(await context(owner, dm.channelId, personal)).toEqual([]);
  expect(await context(owner, channelId, personal)).toEqual([]);
  expect(await context(owner, channelId, secret)).toEqual([]);
  expect(await context(owner, "", secret)).toEqual([]);
});
