import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { eq, schema } from "@dougbot/db";
import { createAgent, publishBotToMarketplace, refreshMarketplaceFeed } from "@dougbot/engine";
import { createLogger } from "../src/logger";
import { marketplaceFeedSourceOf } from "../src/marketplace-feed";
import { createOperatorApp } from "../src/operator/app";
import { browser, createTestServer, signUp, type TestServer } from "./harness";

/**
 * The Marketplace's catalog over the internet (docs/adr/doug-0151-marketplace-feed.md), end to end: one test server
 * plays DougBot's site (it serves the feed and reviews what comes in), another a self-hosted server whose workspace
 * sends a listing there and then offers the approved item.
 */

const servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
});

type Catalog = {
  permissions: { canSendToFeed?: boolean };
  bots: { id: string; name: string; source: string; feed?: { state: string } }[];
};

const TOKEN = "operator-test-token-".padEnd(48, "x");
const READ_TOKEN = "operator-read-token-".padEnd(48, "y");

function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
    publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  };
}

test("a self-hosted server's listing goes through DougBot's review and comes back in its own Marketplace", async () => {
  const keys = keyPair();
  const site = await createTestServer({
    env: { MARKETPLACE_FEED_SERVE: "true", MARKETPLACE_FEED_SIGNING_KEY: keys.privateKey },
  });
  servers.push(site);
  const toSite = (async (url: string | URL | Request, init?: RequestInit) =>
    site.app.request(new Request(String(url), init))) as typeof fetch;
  const home = await createTestServer({
    env: {
      ALLOW_SIGNUP: "true",
      MARKETPLACE_FEED_URL: "https://feed.example",
      MARKETPLACE_FEED_PUBLIC_KEY: keys.publicKey,
    },
    marketplaceFeedFetch: toSite,
  });
  servers.push(home);

  const owner = browser(home);
  await signUp(owner, "dona@casa.test");
  const made = (await (await owner("/api/app/organizations", { json: { name: "Casa" } })).json()) as {
    organization: { id: string };
  };
  const orgId = made.organization.id;
  const [user] = await home.db.select().from(schema.users).where(eq(schema.users.email, "dona@casa.test"));
  if (!user) throw new Error("no user");
  const agent = await createAgent(
    home.db,
    user.id,
    orgId,
    { name: "Recepção", handle: "recepcao", role: "Atende quem chega", instructions: "Cumprimente e pergunte o nome." },
    { model: "claude-sonnet-5-5" },
  );
  const listing = await publishBotToMarketplace(home.db, user.id, orgId, { agentId: agent.id, name: "Recepção" });

  const before = (await (await owner(`/api/app/organizations/${orgId}/marketplace`)).json()) as Catalog;
  expect(before.permissions.canSendToFeed).toBe(true);

  const sent = await owner(`/api/app/organizations/${orgId}/marketplace/listings/${listing.id}/feed`, { json: {} });
  expect(sent.status).toBe(200);
  expect(((await sent.json()) as { state: string }).state).toBe("pending");

  // DougBot's site: only the full operator token reads the queue.
  const operator = createOperatorApp(
    { db: site.db, config: site.config, version: "test", log: createLogger("error") },
    TOKEN,
    READ_TOKEN,
  );
  const op = (path: string, init: { token?: string; json?: unknown } = {}) =>
    operator.request(`/api/operator/v1${path}`, {
      method: init.json === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${init.token ?? TOKEN}`, "content-type": "application/json" },
      ...(init.json === undefined ? {} : { body: JSON.stringify(init.json) }),
    });
  expect((await op("/review/marketplace-feed/submissions", { token: READ_TOKEN })).status).toBe(403);
  const queueRes = await op("/review/marketplace-feed/submissions");
  if (queueRes.status !== 200) throw new Error(`queue ${queueRes.status} ${await queueRes.text()}`);
  const queue = (await queueRes.json()) as {
    submissions: { id: string; name: string; payload: { instructions: string }; fromUrl: string | null }[];
  };
  expect(queue.submissions).toHaveLength(1);
  const [submission] = queue.submissions;
  expect(submission?.payload.instructions).toBe("Cumprimente e pergunte o nome.");
  expect(submission?.fromUrl).toBe(new URL(home.config.PUBLIC_URL).origin);
  const approved = await op(`/review/marketplace-feed/submissions/${submission?.id}/approve`, { json: {} });
  expect(approved.status).toBe(200);
  expect((await op(`/review/marketplace-feed/submissions/${submission?.id}/approve`, { json: {} })).status).toBe(409);

  // The feed is public and signed.
  const feed = await site.app.request("/api/marketplace-feed/v1/feed");
  expect(feed.status).toBe(200);
  expect(Object.keys((await feed.json()) as object).sort()).toEqual(["body", "keyId", "signature"]);

  // The self-hosted server reads it, as its workers would, and every workspace there offers the item.
  const source = marketplaceFeedSourceOf(home.config, toSite);
  if (!source || !home.engine.artifacts) throw new Error("no feed source");
  const read = await refreshMarketplaceFeed(
    { db: home.db, blobs: home.engine.artifacts.blobs, pubsub: home.adapters.pubsub },
    source,
    { force: true },
  );
  expect(read.outcome).toBe("updated");
  const after = (await (await owner(`/api/app/organizations/${orgId}/marketplace`)).json()) as Catalog;
  const offered = after.bots.find((b) => b.source === "feed");
  expect(offered?.name).toBe("Recepção");
  const mine = after.bots.find((b) => b.id === listing.itemId);
  expect(mine?.feed?.state).toBe("approved");
});

test("a server without the signing key serves no feed, and one that reads none can't send", async () => {
  const site = await createTestServer({ env: { MARKETPLACE_FEED_SERVE: "true", ALLOW_SIGNUP: "true" } });
  servers.push(site);
  expect((await site.app.request("/api/marketplace-feed/v1/feed")).status).toBe(503);

  const bad = await site.app.request("/api/marketplace-feed/v1/submissions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: "short", content: {} }),
  });
  expect(bad.status).toBe(400);

  const plain = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  servers.push(plain);
  expect((await plain.app.request("/api/marketplace-feed/v1/feed")).status).toBe(404);
  const owner = browser(plain);
  await signUp(owner, "solo@casa.test");
  const made = (await (await owner("/api/app/organizations", { json: { name: "Solo" } })).json()) as {
    organization: { id: string };
  };
  const catalog = (await (await owner(`/api/app/organizations/${made.organization.id}/marketplace`)).json()) as Catalog;
  expect(catalog.permissions.canSendToFeed).toBe(false);
});
