import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import { schema } from "@dougbot/db";
import { CATALOG_REVISION } from "@dougbot/providers";
import { modelFeedRoutes } from "../src/model-feed";
import { browser, createTestServer, ORIGIN, seedOrg, signUp, type TestServer } from "./harness";

const servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
});

function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
    publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  };
}

test("marketplaceFeedRoutes pre-encodes raw/gzip/zstd with ETag, 304, Vary, and CORS", async () => {
  const keys = keyPair();
  const site = await createTestServer({
    env: { MARKETPLACE_FEED_SERVE: "on", MARKETPLACE_FEED_SIGNING_KEY: keys.privateKey },
  });
  servers.push(site);
  await site.db.insert(schema.marketplaceFeedItems).values(
    Array.from({ length: 10 }, (_, i) => ({
      id: randomUUID(),
      keyHash: `feed-key-${i}`.padEnd(40, "x"),
      kind: "bot" as const,
      slug: `bot-${i}`,
      name: `Bot ${i}`,
      summary: `Summary for bot ${i}`,
      description: `Detailed guide for bot ${i}. `.repeat(20),
      category: "productivity",
      tags: ["ops"],
      locale: "en",
      authorName: "Team",
      payload: {
        handle: `bot-${i}`,
        role: "Helper",
        instructions: "Help the team efficiently.\n".repeat(40),
        appearance: null,
        knowledge: [],
        skills: [],
      },
      version: 1,
      releaseHash: `rel-${i}`,
      publishedAt: new Date(),
      unlisted: false,
      state: "live" as const,
    })),
  );

  const rawRes = await site.app.request("/api/marketplace-feed/v1/feed");
  expect(rawRes.status).toBe(200);
  expect(rawRes.headers.get("content-encoding")).toBeNull();
  expect(rawRes.headers.get("content-type")).toBe("application/json; charset=utf-8");
  expect(rawRes.headers.get("vary")).toContain("Accept-Encoding");
  expect(rawRes.headers.get("access-control-allow-origin")).toBe("*");
  const etag = rawRes.headers.get("etag") ?? "";
  expect(etag).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
  const rawText = await rawRes.text();
  expect(Number(rawRes.headers.get("content-length"))).toBe(Buffer.byteLength(rawText));

  const zstdRes = await site.app.request("/api/marketplace-feed/v1/feed", {
    headers: { "accept-encoding": "gzip, zstd" },
  });
  expect(zstdRes.status).toBe(200);
  expect(zstdRes.headers.get("content-encoding")).toBe("zstd");
  expect(zstdRes.headers.get("etag")).toBe(etag);
  const zstdBuf = Buffer.from(await zstdRes.arrayBuffer());
  expect(zstdBuf.byteLength).toBeLessThan(Buffer.byteLength(rawText) / 5);
  expect(zstdDecompressSync(zstdBuf).toString("utf8")).toBe(rawText);

  const gzipRes = await site.app.request("/api/marketplace-feed/v1/feed", {
    headers: { "accept-encoding": "zstd;q=0, gzip" },
  });
  expect(gzipRes.status).toBe(200);
  expect(gzipRes.headers.get("content-encoding")).toBe("gzip");
  const gzipBuf = Buffer.from(await gzipRes.arrayBuffer());
  expect(gunzipSync(gzipBuf).toString("utf8")).toBe(rawText);

  // Conditional 304 for weak ETag, strong equivalent, comma list, and `*`.
  const strongTag = etag.slice(2);
  for (const inm of [etag, strongTag, `"other", ${etag}`, "*"]) {
    const notMod = await site.app.request("/api/marketplace-feed/v1/feed", {
      headers: { "accept-encoding": "zstd", "if-none-match": inm },
    });
    expect(notMod.status).toBe(304);
    expect(notMod.headers.get("etag")).toBe(etag);
    expect(notMod.headers.get("vary")).toContain("Accept-Encoding");
    expect(notMod.headers.get("access-control-allow-origin")).toBe("*");
    expect((await notMod.arrayBuffer()).byteLength).toBe(0);
  }
});

test("modelFeedRoutes pre-encodes raw/gzip/zstd with ETag, 304, and preserves 204 for up-to-date callers", async () => {
  const keys = keyPair();
  const app = modelFeedRoutes({ signingKey: keys.privateKey });

  const rawRes = await app.request("/models");
  expect(rawRes.status).toBe(200);
  expect(rawRes.headers.get("content-encoding")).toBeNull();
  expect(rawRes.headers.get("content-type")).toBe("application/json; charset=utf-8");
  expect(rawRes.headers.get("vary")).toContain("Accept-Encoding");
  const etag = rawRes.headers.get("etag") ?? "";
  expect(etag).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
  const rawText = await rawRes.text();

  const zstdRes = await app.request("/models", { headers: { "accept-encoding": "zstd, gzip" } });
  expect(zstdRes.status).toBe(200);
  expect(zstdRes.headers.get("content-encoding")).toBe("zstd");
  const zstdBuf = Buffer.from(await zstdRes.arrayBuffer());
  expect(zstdBuf.byteLength).toBeLessThan(Buffer.byteLength(rawText) / 3);
  expect(zstdDecompressSync(zstdBuf).toString("utf8")).toBe(rawText);

  const gzipRes = await app.request("/models", { headers: { "accept-encoding": "gzip" } });
  expect(gzipRes.status).toBe(200);
  expect(gzipRes.headers.get("content-encoding")).toBe("gzip");
  expect(gunzipSync(Buffer.from(await gzipRes.arrayBuffer())).toString("utf8")).toBe(rawText);

  const notMod = await app.request("/models", { headers: { "if-none-match": etag } });
  expect(notMod.status).toBe(304);
  expect((await notMod.arrayBuffer()).byteLength).toBe(0);

  expect((await app.request(`/models?have=${CATALOG_REVISION.number}`)).status).toBe(204);
});

test("portal-public, integration-api, and scroll-test-public compress JSON and leave binary media untouched", async () => {
  const t = await createTestServer({ approvalPortalEmbedded: true, env: { ALLOW_SIGNUP: "true" } });
  servers.push(t);
  const b = browser(t);
  await signUp(b, "owner@example.com");
  const { orgId, channelId } = await seedOrg(b);

  // 1) Integration API `/api/v1/messages`
  const appRes = await b(`/api/app/organizations/${orgId}/integration-apps`, {
    json: { name: "Bot", color: "teal", channels: [{ channelId, canPost: true }] },
  });
  const { token: appToken } = (await appRes.json()) as { token: string };
  await t.db.insert(schema.messages).values(
    Array.from({ length: 20 }, (_, i) => ({
      orgId,
      channelId,
      authorType: "person" as const,
      body: `Status report #${i}: detailed notes on deliverables, timelines, and customer updates. `.repeat(5),
    })),
  );
  const intRaw = await t.app.request(`/api/v1/messages?channel_id=${channelId}&limit=20`, {
    headers: { authorization: `Bearer ${appToken}` },
  });
  const intRawText = await intRaw.text();
  const intZstd = await t.app.request(`/api/v1/messages?channel_id=${channelId}&limit=20`, {
    headers: { authorization: `Bearer ${appToken}`, "accept-encoding": "zstd, gzip" },
  });
  expect(intZstd.status).toBe(200);
  expect(intZstd.headers.get("content-encoding")).toBe("zstd");
  expect(intZstd.headers.get("vary")).toContain("Accept-Encoding");
  const intZstdBuf = Buffer.from(await intZstd.arrayBuffer());
  expect(intZstdBuf.byteLength).toBeLessThan(Buffer.byteLength(intRawText) / 5);
  expect(zstdDecompressSync(intZstdBuf).toString("utf8")).toBe(intRawText);

  // 2) Portal public `/p/api/:token` JSON compressed; binary `/p/api/:token/files/:fileId` untouched
  const madeClient = await b(`/api/app/organizations/${orgId}/portal-clients/acme-co`, {
    method: "PUT",
    json: { name: "Acme Co", contacts: [{ name: "Ana", email: "ana@acme.test" }] },
  });
  const { client } = (await madeClient.json()) as { client: { link: string } };
  const portalToken = client.link.split("/").at(-1) as string;
  await t.db.insert(schema.portalPosts).values(
    Array.from({ length: 10 }, (_, i) => ({
      id: randomUUID(),
      orgId,
      client: "acme-co",
      title: `Post ${i + 1}`,
      type: "carousel" as const,
      status: "sent" as const,
      version: 1,
      caption: `Campaign description for post ${i + 1} with product benefits and launch dates. `.repeat(8),
    })),
  );
  const portalRaw = await t.app.request(`/p/api/${portalToken}`);
  const portalRawText = await portalRaw.text();
  const portalZstd = await t.app.request(`/p/api/${portalToken}`, {
    headers: { "accept-encoding": "zstd, gzip" },
  });
  expect(portalZstd.status).toBe(200);
  expect(portalZstd.headers.get("content-encoding")).toBe("zstd");
  expect(portalZstd.headers.get("vary")).toContain("Accept-Encoding");
  const portalZstdBuf = Buffer.from(await portalZstd.arrayBuffer());
  expect(portalZstdBuf.byteLength).toBeLessThan(Buffer.byteLength(portalRawText) / 5);
  const portalRawJson = JSON.parse(portalRawText) as Record<string, unknown> & {
    report?: Record<string, unknown>;
  };
  const portalZstdJson = JSON.parse(zstdDecompressSync(portalZstdBuf).toString("utf8")) as Record<string, unknown> & {
    report?: Record<string, unknown>;
  };
  expect({
    ...portalZstdJson,
    report: portalZstdJson.report ? { ...portalZstdJson.report, from: "", to: "" } : null,
  }).toEqual({
    ...portalRawJson,
    report: portalRawJson.report ? { ...portalRawJson.report, from: "", to: "" } : null,
  });

  // 3) Scroll test public `/f/api/:token` goes through compressJson (sets Vary), binary `/f/api/:token/piece` untouched
  const photo = new Uint8Array(2048);
  photo.set([0xff, 0xd8, 0xff, 0xe0], 0);
  photo.set([0xff, 0xd9], 2046);
  const form = new FormData();
  form.set("file", new File([photo], "ad.jpg", { type: "image/jpeg" }));
  form.set("channelId", channelId);
  const saved = await t.app.request(`/api/app/organizations/${orgId}/artifacts/files`, {
    method: "POST",
    headers: { cookie: b.cookie(), origin: ORIGIN },
    body: form,
  });
  const file = (await saved.json()) as { id: string };
  const stMade = await b(`/api/app/organizations/${orgId}/artifacts/${file.id}/scroll-tests`, {
    json: {
      offer: "20% off launch offer with free shipping",
      caption: "New season launch campaign details for feed preview. ".repeat(5),
    },
  });
  expect(stMade.status).toBe(200);
  const { test: st } = (await stMade.json()) as { test: { url: string } };
  const scrollToken = st.url.slice(st.url.lastIndexOf("/f/") + 3);
  const feedRes = await t.app.request(`/f/api/${scrollToken}`, {
    headers: { "accept-encoding": "zstd, gzip" },
  });
  expect(feedRes.status).toBe(200);
  expect(feedRes.headers.get("vary")).toContain("Accept-Encoding");
  const feedJson = (await feedRes.json()) as { media: string; caption: string };
  expect(feedJson.media).toBe("image");
  expect(feedJson.caption).toContain("New season launch");

  const pieceRes = await t.app.request(`/f/api/${scrollToken}/piece`, {
    headers: { "accept-encoding": "zstd, gzip" },
  });
  expect(pieceRes.status).toBe(200);
  expect(pieceRes.headers.get("content-encoding")).toBeNull();
  expect(new Uint8Array(await pieceRes.arrayBuffer())).toEqual(photo);
});
