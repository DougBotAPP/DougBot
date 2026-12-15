import { afterEach, expect, test } from "bun:test";
import { schema } from "@dougbot/db";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
afterEach(() => t.close());

test("a correction kept from now on: for this conversation or a kind of work, refused without the kind", async () => {
  t = await createTestServer({ reply: () => ({ chunks: ["Hoje o café sai por R$ 12 ☕"] }) });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId } = await seedOrg(owner);
  const api = (path: string, init?: Parameters<typeof owner>[1]) =>
    owner(`/api/app/organizations/${orgId}${path}`, init);
  await api(`/channels/${channelId}/messages`, { json: { body: "@dev escreve a legenda" } });
  await t.drain();
  const [reply] = (await t.db.select().from(schema.messages)).filter((m) => m.authorType === "agent");
  const keep = (json: Record<string, unknown>) => api(`/messages/${reply?.id}/standing-correction`, { json });

  const here = await keep({ body: "Sem emoji no fim", scope: "conversation" });
  expect(here.status).toBe(200);
  expect(await here.json()).toMatchObject({ scope: "conversation", work: null, keptHere: null });
  const work = await keep({ body: "Termine com uma pergunta", scope: "work", work: "caption" });
  expect(await work.json()).toMatchObject({ scope: "work", work: "caption", keptHere: null });
  expect((await keep({ body: "Mais curto", scope: "work" })).status).toBe(400);
  expect((await keep({ body: "Mais curto", scope: "everywhere" })).status).toBe(400);
});
