import { afterEach, expect, test } from "bun:test";
import {
  createFakeWhatsAppGateway,
  createFakeZimMedia,
  RECOMMENDED_VOICES,
  type WalletRelayClient,
} from "@dougbot/adapters";
import { schema } from "@dougbot/db";
import { forgetMapTiles, forgetYouTube, mapTile } from "@dougbot/engine";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer | null = null;
afterEach(async () => {
  forgetMapTiles();
  forgetYouTube();
  const current = t;
  t = null;
  await current?.close();
});

const PNG = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  ),
);

test("map-tiles and youtube picture emit ETag, return 304 on match, and preserve auth/off/400 checks", async () => {
  let ytCalls = 0;
  t = await createTestServer({
    env: { ALLOW_SIGNUP: "true" },
    resolveHost: async () => ["93.184.216.34"],
    http: (async (input: string | URL | Request) => {
      if (String(input).includes("ytimg.com")) {
        ytCalls++;
        return new Response(PNG, { headers: { "content-type": "image/png" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch,
  });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const outsider = browser(t);
  await signUp(outsider, "outsider@example.com");

  // Warm the tile cache using a fake fetch so the route test never touches the network.
  await mapTile(
    { z: 3, x: 2, y: 1 },
    { fetch: async () => new Response(PNG, { headers: { "content-type": "image/png" } }) },
  );

  const tilePath = `/api/app/organizations/${orgId}/map-tiles/3/2/1.png`;
  const t1 = await owner(tilePath);
  expect(t1.status).toBe(200);
  const tEtag = t1.headers.get("etag") ?? "";
  expect(tEtag).toBe('"map-tile-3-2-1"');

  const t304 = await owner(tilePath, { headers: { "if-none-match": tEtag } });
  expect(t304.status).toBe(304);
  expect(t304.headers.get("etag")).toBe(tEtag);
  expect(await t304.text()).toBe("");

  // Unauthenticated and non-member requests stay rejected even with matching If-None-Match.
  expect((await browser(t)(tilePath, { headers: { "if-none-match": tEtag } })).status).toBe(401);
  expect((await outsider(tilePath, { headers: { "if-none-match": tEtag } })).status).toBe(403);

  // YouTube picture emits ETag and returns 304 before touching upstream/cache.
  const ytPath = `/api/app/organizations/${orgId}/youtube/dQw4w9WgXcQ/picture`;
  const y1 = await owner(ytPath);
  expect(y1.status).toBe(200);
  const yEtag = y1.headers.get("etag") ?? "";
  expect(yEtag).toBe('"yt-pic-dQw4w9WgXcQ"');
  expect(ytCalls).toBe(1);

  forgetYouTube();
  const y304 = await owner(ytPath, { headers: { "if-none-match": yEtag } });
  expect(y304.status).toBe(304);
  expect(ytCalls).toBe(1);

  expect(
    (await owner(`/api/app/organizations/${orgId}/youtube/bad/picture`, { headers: { "if-none-match": yEtag } }))
      .status,
  ).toBe(400);
  expect((await outsider(ytPath, { headers: { "if-none-match": yEtag } })).status).toBe(403);
});

test("map-tiles returns 404 when MAP_TILES_URL=off even with matching If-None-Match", async () => {
  t = await createTestServer({ env: { MAP_TILES_URL: "off" } });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const res = await owner(`/api/app/organizations/${orgId}/map-tiles/3/2/1.png`, {
    headers: { "if-none-match": '"map-tile-3-2-1"' },
  });
  expect(res.status).toBe(404);
});

test("connector-icons HTTP route returns 304 before platformBlobs.get while preserving 404 checks", async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const outsider = browser(t);
  await signUp(outsider, "outsider@example.com");

  const connId = crypto.randomUUID();
  const file = "0123456789abcdef.png";
  const iconPath = `/api/app/connector-icons/${orgId}/${connId}/${file}`;
  await t.adapters.platformBlobs.put(`orgs/${orgId}/connector-icons/${connId}/${file}`, PNG, {
    contentType: "image/png",
  });
  await t.db.insert(schema.connectorConnections).values({
    id: connId,
    orgId,
    connector: "custom",
    label: "Custom",
    serverUrl: "https://mcp.example.com",
    authType: "api_key",
    toolPrefix: "custom",
    icon: iconPath,
  });

  const realGet = t.adapters.platformBlobs.get.bind(t.adapters.platformBlobs);
  let blobGets = 0;
  t.adapters.platformBlobs.get = async (key) => {
    blobGets++;
    return realGet(key);
  };
  try {
    const first = await owner(iconPath);
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag") ?? "";
    expect(etag).toBe(`"conn-icon-${file}"`);
    expect(blobGets).toBe(1);

    const cached = await owner(iconPath, { headers: { "if-none-match": etag } });
    expect(cached.status).toBe(304);
    expect(cached.headers.get("etag")).toBe(etag);
    expect(blobGets).toBe(1);

    expect((await outsider(iconPath, { headers: { "if-none-match": etag } })).status).toBe(404);
    expect(
      (
        await owner(`/api/app/connector-icons/${orgId}/${connId}/fedcba9876543210.png`, {
          headers: { "if-none-match": '"conn-icon-fedcba9876543210.png"' },
        })
      ).status,
    ).toBe(404);
  } finally {
    t.adapters.platformBlobs.get = realGet;
  }
});

test("whatsapp voice preview emits ETag and returns 304 on match", async () => {
  const voiceId = RECOMMENDED_VOICES[0].id;
  const media = createFakeZimMedia();
  const relayMedia = { ...media, mode: "relay" as const };
  const walletRelay: WalletRelayClient = {
    url: "https://relay.example",
    async services() {
      return { services: [{ id: "tts" }], capabilities: {} };
    },
    async request(path: string) {
      if (path === `speech/voices/${voiceId}/preview`) {
        return new Response(new Uint8Array([11, 22, 33, 44]), { headers: { "content-type": "audio/mpeg" } });
      }
      return new Response("not found", { status: 404 });
    },
  } as unknown as WalletRelayClient;
  t = await createTestServer({
    whatsapp: createFakeWhatsAppGateway(),
    zimMedia: relayMedia,
    walletRelay,
  });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  media.credit(orgId, 100);
  const path = `/api/app/organizations/${orgId}/whatsapp/voices/${voiceId}/preview`;

  const first = await owner(path);
  expect(first.status).toBe(200);
  const etag = first.headers.get("etag") ?? "";
  expect(etag).toMatch(/^"voice-preview-/);
  expect(new Uint8Array(await first.arrayBuffer())).toEqual(new Uint8Array([11, 22, 33, 44]));

  const cached = await owner(path, { headers: { "if-none-match": etag } });
  expect(cached.status).toBe(304);
  expect(cached.headers.get("etag")).toBe(etag);
  expect(await cached.text()).toBe("");

  // Bad voice id and unauthenticated requests stay refused.
  expect((await owner(`/api/app/organizations/${orgId}/whatsapp/voices/bad!/preview`)).status).toBe(400);
  expect((await browser(t)(path, { headers: { "if-none-match": etag } })).status).toBe(401);
});
