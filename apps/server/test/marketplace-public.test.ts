import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { builtinBotId, builtinSkillId, catalogForLocale, createAgent } from "@dougbot/engine";
import { browser, createTestServer, signUp, type TestServer } from "./harness";

/** The public Marketplace over HTTP (docs/adr/doug-0114-marketplace-bots-skills.md, addendum 2026-12-10). */

const servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
});

interface Card {
  id: string;
  kind: string;
  name: string;
  instructions?: unknown;
  bot: Record<string, unknown> | null;
}

test("anyone reads the public Marketplace, and only what every workspace is offered is in it", async () => {
  const server = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  servers.push(server);
  const curated = catalogForLocale("pt");
  const firstBot = curated.bots[0];
  const firstSkill = curated.skills[0];
  if (!firstBot || !firstSkill) throw new Error("no curated catalog");

  // No cookie: the built-in bots and skills, without their instructions on the grid.
  const grid = await server.app.request("/api/app/marketplace-public?locale=pt");
  expect(grid.status).toBe(200);
  const { items } = (await grid.json()) as { items: Card[] };
  expect(items.find((i) => i.id === builtinBotId(firstBot.slug))?.name).toBe(firstBot.name);
  expect(items.some((i) => i.id === builtinSkillId(firstSkill.slug))).toBe(true);
  expect(items.every((i) => i.instructions === undefined && !(i.bot && "instructions" in i.bot))).toBe(true);

  // One item's page has the whole snapshot.
  const page = await server.app.request(`/api/app/marketplace-public/${builtinBotId(firstBot.slug)}?locale=pt`);
  expect(page.status).toBe(200);
  const item = (await page.json()) as { id: string; bot: { instructions: string } };
  expect(item.id).toBe(builtinBotId(firstBot.slug));
  expect(item.bot.instructions).toBe(firstBot.instructions);
  expect((await server.app.request("/api/app/marketplace-public/builtin-bot-nao-existe")).status).toBe(404);
  expect((await server.app.request("/api/app/marketplace-public/qualquer-coisa")).status).toBe(400);

  // A workspace's own listing stays out; one made public comes in, and its workspace closing takes it out.
  const ana = browser(server);
  await signUp(ana, "ana@casa.test");
  const made = (await (await ana("/api/app/organizations", { json: { name: "Casa" } })).json()) as {
    organization: { id: string };
  };
  const orgId = made.organization.id;
  const [user] = await server.db.select().from(schema.users).where(eq(schema.users.email, "ana@casa.test"));
  if (!user) throw new Error("no user");
  const inside = await createAgent(
    server.db,
    user.id,
    orgId,
    { name: "Segredo", handle: "segredo", role: "Só da casa", instructions: "Interno." },
    { model: "claude-sonnet-5-5" },
  );
  const open = await createAgent(
    server.db,
    user.id,
    orgId,
    { name: "Garimpo", handle: "garimpo", role: "Acha dores", instructions: "Leia os comentários." },
    { model: "claude-sonnet-5-5" },
  );
  const publish = (agentId: string, visibility: "org" | "public") =>
    ana(`/api/app/organizations/${orgId}/marketplace/publish/bot`, { json: { agentId, visibility } });
  expect((await publish(inside.id, "org")).status).toBe(201);
  const published = await publish(open.id, "public");
  expect(published.status).toBe(201);
  const listing = (await published.json()) as { itemId: string };

  const after = (await (await server.app.request("/api/app/marketplace-public")).json()) as { items: Card[] };
  expect(after.items.some((i) => i.name === "Segredo")).toBe(false);
  expect(after.items.find((i) => i.name === "Garimpo")?.id).toBe(listing.itemId);
  const listed = await server.app.request(`/api/app/marketplace-public/${listing.itemId}`);
  expect(((await listed.json()) as { bot: { instructions: string } }).bot.instructions).toBe("Leia os comentários.");

  await server.db
    .update(schema.organizations)
    .set({ deletionDueAt: new Date(Date.now() + 7 * 86_400_000) })
    .where(eq(schema.organizations.id, orgId));
  const closed = (await (await server.app.request("/api/app/marketplace-public")).json()) as { items: Card[] };
  expect(closed.items.some((i) => i.name === "Garimpo")).toBe(false);
});
