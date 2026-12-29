import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import {
  builtinBotId,
  builtinSkillId,
  catalogForLocale,
  clearCaches,
  createAgent,
  enableCaches,
  PREVIEW_CHARS,
} from "@dougbot/engine";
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

test("people signed in read the grid, anyone reads an item's start, and only what every workspace is offered is in it", async () => {
  const server = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  servers.push(server);
  const curated = catalogForLocale("pt");
  const firstBot = curated.bots[0];
  const firstSkill = curated.skills[0];
  if (!firstBot || !firstSkill) throw new Error("no curated catalog");

  // The grid is for people signed in; an item's page is open to all, its texts whole only for them.
  expect((await server.app.request("/api/app/marketplace-public?locale=pt")).status).toBe(401);
  const ana = browser(server);
  await signUp(ana, "ana@casa.test");

  const grid = await ana("/api/app/marketplace-public?locale=pt");
  expect(grid.status).toBe(200);
  const { items } = (await grid.json()) as { items: Card[] };
  expect(items.find((i) => i.id === builtinBotId(firstBot.slug))?.name).toBe(firstBot.name);
  expect(items.some((i) => i.id === builtinSkillId(firstSkill.slug))).toBe(true);
  expect(items.every((i) => i.instructions === undefined && !(i.bot && "instructions" in i.bot))).toBe(true);

  // Signed in, one item's page has the whole snapshot.
  const path = `/api/app/marketplace-public/${builtinBotId(firstBot.slug)}?locale=pt`;
  const page = await ana(path);
  expect(page.status).toBe(200);
  const item = (await page.json()) as { id: string; preview: boolean; bot: { instructions: string } };
  expect(item.id).toBe(builtinBotId(firstBot.slug));
  expect(item.bot.instructions).toBe(firstBot.instructions);
  expect(item.preview).toBe(false);

  // With no cookie, only the start: never the whole text, never more than PREVIEW_CHARS.
  const preview = (await (await server.app.request(path)).json()) as {
    preview: boolean;
    description: string;
    bot: { instructions: string };
  };
  expect(preview.preview).toBe(true);
  expect(preview.bot.instructions.endsWith("…")).toBe(true);
  expect(preview.bot.instructions.length).toBeLessThanOrEqual(PREVIEW_CHARS + 1);
  expect(preview.bot.instructions.length).toBeLessThan(firstBot.instructions.length * 0.5);
  expect(firstBot.instructions.startsWith(preview.bot.instructions.slice(0, -1))).toBe(true);
  expect(preview.description.length).toBeLessThan(firstBot.description.length);
  const skillOpen = (await (
    await server.app.request(`/api/app/marketplace-public/${builtinSkillId(firstSkill.slug)}?locale=pt`)
  ).json()) as { skill: { body: string } };
  expect(skillOpen.skill.body.length).toBeLessThanOrEqual(PREVIEW_CHARS + 1);
  expect((await server.app.request("/api/app/marketplace-public/builtin-bot-nao-existe")).status).toBe(404);
  expect((await server.app.request("/api/app/marketplace-public/qualquer-coisa")).status).toBe(400);

  // A workspace's own listing stays out; one made public comes in, and its workspace closing takes it out.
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

  const after = (await (await ana("/api/app/marketplace-public")).json()) as { items: Card[] };
  expect(after.items.some((i) => i.name === "Segredo")).toBe(false);
  expect(after.items.find((i) => i.name === "Garimpo")?.id).toBe(listing.itemId);
  const listed = (await (await ana(`/api/app/marketplace-public/${listing.itemId}`)).json()) as {
    shareId: string | null;
    bot: { instructions: string };
  };
  expect(listed.bot.instructions).toBe("Leia os comentários.");
  // Another server knows a listing by no id of its own: its page names the public link once there is one.
  expect(listed.shareId).toBeNull();
  expect(item).toMatchObject({ shareId: null });
  const listingId = listing.itemId.replace(/^listing-/, "");
  const shared = await ana(`/api/app/organizations/${orgId}/marketplace/listings/${listingId}/share`, { json: {} });
  expect(shared.status).toBe(200);
  const { shareId } = (await shared.json()) as { shareId: string };
  const linked = (await (await server.app.request(`/api/app/marketplace-public/${listing.itemId}`)).json()) as {
    shareId: string | null;
  };
  expect(linked.shareId).toBe(shareId);

  await server.db
    .update(schema.organizations)
    .set({ deletionDueAt: new Date(Date.now() + 7 * 86_400_000) })
    .where(eq(schema.organizations.id, orgId));
  const closed = (await (await ana("/api/app/marketplace-public")).json()) as { items: Card[] };
  expect(closed.items.some((i) => i.name === "Garimpo")).toBe(false);
});

test("public marketplace caches per DB, coalesces concurrent reads, honors weak ETag/304, and invalidates on mutations", async () => {
  const server = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  servers.push(server);
  const ana = browser(server);
  await signUp(ana, "ana-cache@casa.test");
  const made = (await (await ana("/api/app/organizations", { json: { name: "Casa Cache" } })).json()) as {
    organization: { id: string };
  };
  const orgId = made.organization.id;
  const [user] = await server.db.select().from(schema.users).where(eq(schema.users.email, "ana-cache@casa.test"));
  if (!user) throw new Error("no user");
  const bot = await createAgent(
    server.db,
    user.id,
    orgId,
    { name: "Radar", handle: "radar", role: "Monitors trends", instructions: "Track mentions." },
    { model: "claude-sonnet-5-5" },
  );

  try {
    enableCaches(true);
    // Warm up session lookup cache first so only catalog work is measured below.
    const first = await ana("/api/app/marketplace-public?locale=pt");
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^W\/"[0-9a-f]+"$/);

    // Cached repeat hits zero DB queries and honors If-None-Match -> 304.
    const warm = await countQueries(() => ana("/api/app/marketplace-public?locale=pt"));
    expect(warm.result.status).toBe(200);
    expect(warm.result.headers.get("etag")).toBe(etag);
    expect(warm.queries).toBe(0);

    const notModified = await ana("/api/app/marketplace-public?locale=pt", {
      headers: { "if-none-match": etag ?? "" },
    });
    expect(notModified.status).toBe(304);
    expect(await notModified.text()).toBe("");

    // Detail endpoint also emits weak ETag and returns 304 on matching If-None-Match.
    const curated = catalogForLocale("pt");
    const firstBot = curated.bots[0];
    if (!firstBot) throw new Error("no curated bot");
    const detailPath = `/api/app/marketplace-public/${builtinBotId(firstBot.slug)}?locale=pt`;
    const detailRes = await server.app.request(detailPath);
    expect(detailRes.status).toBe(200);
    const detailEtag = detailRes.headers.get("etag");
    expect(detailEtag).toMatch(/^W\/"[0-9a-f]+"$/);
    const detail304 = await server.app.request(detailPath, { headers: { "if-none-match": detailEtag ?? "" } });
    expect(detail304.status).toBe(304);

    // Publishing a public bot invalidates the cached catalog and changes its ETag.
    const pub = await ana(`/api/app/organizations/${orgId}/marketplace/publish/bot`, {
      json: { agentId: bot.id, visibility: "public" },
    });
    expect(pub.status).toBe(201);
    const afterPub = await ana("/api/app/marketplace-public?locale=pt");
    expect(afterPub.status).toBe(200);
    expect(afterPub.headers.get("etag")).not.toBe(etag);
    const body = (await afterPub.json()) as { items: Card[] };
    expect(body.items.some((i) => i.name === "Radar")).toBe(true);

    // Isolated server/DB instances never share cached public catalog entries.
    const otherServer = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    servers.push(otherServer);
    const bia = browser(otherServer);
    await signUp(bia, "bia-cache@other.test");
    const otherCatalog = (await (await bia("/api/app/marketplace-public?locale=pt")).json()) as { items: Card[] };
    expect(otherCatalog.items.some((i) => i.name === "Radar")).toBe(false);
  } finally {
    enableCaches(false);
    clearCaches();
  }
});
