import { afterEach, expect, test } from "bun:test";
import { envVars } from "@dougbot/config";
import { and, eq, schema } from "@dougbot/db";
import { announcePortalPost, clientPageData } from "@dougbot/engine";
import {
  browser,
  createTestServer,
  joinByInvitation,
  ORIGIN,
  portalIn,
  seedOrg,
  signUp,
  type TestServer,
} from "./harness";

let t: TestServer;
afterEach(async () => {
  await t?.close();
});

const logo =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const brand = { name: "Estúdio Luz", domain: "aprovar.luz.example", primary: "#eaf111", accent: "#272133", logo };

async function start() {
  t = await createTestServer({ approvalPortalEmbedded: true, env: { ALLOW_SIGNUP: "true" } });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const base = `/api/app/organizations/${orgId}`;
  t.config.APPROVAL_PORTAL_DOMAINS = envVars.APPROVAL_PORTAL_DOMAINS.schema.parse(
    `${orgId}=${brand.domain},${Bun.randomUUIDv7()}=other.example`,
  );
  const save = (json: unknown) => owner(`${base}/portal-brand`, { method: "PUT", json });
  const make = async (slug: string) => {
    const res = await owner(`${base}/portal-clients/${slug}`, {
      method: "PUT",
      json: { name: slug, contacts: [{ name: "Lia", email: "lia@example.com" }] },
    });
    return ((await res.json()) as { client: { link: string } }).client.link;
  };
  return { owner, orgId, base, save, make };
}

test("only bare, unambiguous HTTPS hostnames can be assigned to workspaces", () => {
  const id = Bun.randomUUIDv7();
  for (const host of [
    "https://x.example",
    "evil@example.org",
    "*.example.org",
    "x.example:9443",
    "x.example/p",
    "192.168.1.1",
    `x.example,${Bun.randomUUIDv7()}=x.example`,
  ]) {
    expect(envVars.APPROVAL_PORTAL_DOMAINS.schema.safeParse(`${id}=${host}`).success).toBe(false);
  }
});

test("only configure may change the agency, restricted to this workspace's hosts and inline raster images", async () => {
  const { owner, orgId, base, save } = await start();
  const member = await joinByInvitation(t, owner, orgId, "team@example.com");
  const path = `${base}/portal-brand`;
  expect((await member(path)).status).toBe(403);
  expect((await member(path, { method: "PUT", json: brand })).status).toBe(403);
  for (const invalid of [
    { domain: "other.example" },
    { domain: "evil.example" },
    { domain: "aprovar.luz.example/../" },
    { primary: "url(x)" },
    { accent: "#fff" },
    { logo: "https://evil.example/track" },
    { logo: "data:image/png;base64,PHN2Zy8+" },
  ]) {
    expect((await save({ ...brand, ...invalid })).status).toBe(400);
  }
  expect((await save(brand)).status).toBe(204);
  expect(await (await owner(path)).json()).toMatchObject({ brand, domains: [brand.domain] });
  await owner(`${base}/settings`, { method: "PATCH", json: { projectManagement: false } });
  expect((await owner(path)).status).toBe(404);
  expect((await save(brand)).status).toBe(404);
});

test("links, rotations and notices use the approved host, and losing it falls back without changing the token", async () => {
  const { owner, orgId, base, save, make } = await start();
  const old = await make("luz");
  expect(old.startsWith(`${ORIGIN}/p/`)).toBe(true);
  expect((await save(brand)).status).toBe(204);
  const links = async () =>
    ((await (await owner(`${base}/portal-clients`)).json()) as { links: Record<string, string> }).links;
  expect((await links()).luz).toBe(old.replace(ORIGIN, `https://${brand.domain}`));
  const link = (
    (await (await owner(`${base}/portal-clients/luz/link`, { method: "POST", json: {} })).json()) as { link: string }
  ).link;
  expect(link.startsWith(`https://${brand.domain}/p/`)).toBe(true);
  expect((await t.app.request(`/p/api/${old.split("/").at(-1)}`)).status).toBe(404);
  const portal = await portalIn(t);
  const file = await portal.upload("post.png", new Uint8Array([1, 2, 3]));
  const job = await portal.send({ client: "luz", type: "image", files: [file], title: "Luz" });
  await announcePortalPost(
    {
      db: t.db,
      secret: t.config.DOUGBOT_SECRET,
      publicUrl: ORIGIN,
      domains: t.config.APPROVAL_PORTAL_DOMAINS,
      email: t.email,
    },
    orgId,
    job.item as string,
    1,
  );
  const mail = await t.db
    .select()
    .from(schema.outbox)
    .where(and(eq(schema.outbox.orgId, orgId), eq(schema.outbox.kind, "email.send")));
  expect(mail.map((row) => row.payload.template)).toContainEqual(
    expect.objectContaining({ kind: "portal_ready", url: link }),
  );
  const page = await t.app.request(`/p/api/${link.split("/").at(-1)}`);
  const data = (await page.json()) as { team: unknown };
  expect(data.team).toEqual({ name: brand.name, primary: brand.primary, accent: brand.accent, logo });
  expect(JSON.stringify(data)).not.toContain(brand.domain);
  t.config.APPROVAL_PORTAL_DOMAINS = undefined;
  expect((await links()).luz).toBe(link.replace(`https://${brand.domain}`, ORIGIN));
});

test("the public report counts milestones once per post, scoped to the client's own visible work and publication dates", async () => {
  const { orgId, make } = await start();
  const link = await make("sol");
  const second = browser(t);
  await signUp(second, "other@example.com");
  const other = await seedOrg(second);
  expect(other.orgId).not.toBe(orgId);
  const now = new Date();
  const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000);
  async function add(org: string, client: string, days: number) {
    const [post] = await t.db
      .insert(schema.portalPosts)
      .values({ orgId: org, client, status: "published", publishedAt: daysAgo(days), title: "Post" })
      .returning();
    if (!post) throw new Error("Missing post");
    const kinds = ["sent", "adjust_requested", "adjust_requested", "approved", "published"] as const;
    await t.db.insert(schema.portalPostEvents).values(
      kinds.map((kind) => ({
        orgId: org,
        client,
        postId: post.id,
        kind,
        at: daysAgo(kind === "published" ? 0 : days),
      })),
    );
    return post.id;
  }
  const archived = await add(orgId, "sol", 4);
  await t.db.insert(schema.portalPostArchive).values({ orgId, client: "sol", postId: archived });
  await add(orgId, "sol", 1);
  await add(orgId, "sol", 34);
  await add(orgId, "sol", 65);
  await add(orgId, "lua", 2);
  await add(other.orgId, "sol", 2);
  const counts = { sent: 1, changes: 1, approved: 1, published: 1 };
  const page = await t.app.request(`/p/api/${link.split("/").at(-1)}`);
  expect(await page.json()).toMatchObject({ report: { current: counts, previous: counts } });
  const empty = await clientPageData(t.db, { orgId, client: "outro", name: "Outro", logo: null }, now);
  expect(empty.report.current).toEqual({ sent: 0, changes: 0, approved: 0, published: 0 });
});
