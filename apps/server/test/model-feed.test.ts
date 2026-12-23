import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { eq, schema } from "@dougbot/db";
import { claudeCodeModels, loadModelFeed, type ModelFeedSource, refreshModelFeed, signBody } from "@dougbot/engine";
import { CATALOG_REVISION, isKnownModel, modelListRevision, ownModelFeed, resetModelFeed } from "@dougbot/providers";
import { modelFeedRoutes, modelFeedSourceOf } from "../src/model-feed";
import { createTestServer, type TestServer } from "./harness";

const servers: TestServer[] = [];
afterEach(async () => {
  resetModelFeed();
  for (const s of servers.splice(0)) await s.close();
});

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
  };
}

const next = CATALOG_REVISION.number + 1;
const newer = () => {
  const own = ownModelFeed();
  const opus = own.models.find(([id]) => id === own.claudeCode.opus)?.[1];
  return {
    ...own,
    revision: next,
    models: [["claude-opus-9", { ...opus, label: "Claude Opus 9" }], ...own.models],
    claudeCode: { ...own.claudeCode, opus: "claude-opus-9" },
  };
};
const answers = (make: () => Response | Promise<Response>) => (async () => make()) as unknown as typeof fetch;

test("DougBot's site serves its list signed, and nothing to a server as new", async () => {
  const keys = keyPair();
  const site = await createTestServer({
    env: { MARKETPLACE_FEED_SERVE: "on", MARKETPLACE_FEED_SIGNING_KEY: keys.privateKey },
  });
  servers.push(site);
  const ask = (query = "") => site.app.request(`/api/model-feed/v1/models${query}`);
  const full = await ask();
  expect(full.status).toBe(200);
  expect(Object.keys((await full.json()) as object).sort()).toEqual(["body", "keyId", "signature"]);
  expect((await ask(`?have=${CATALOG_REVISION.number}`)).status).toBe(204);
  expect((await ask(`?have=${CATALOG_REVISION.number - 1}`)).status).toBe(200);
  expect(modelFeedSourceOf(site.config)).toBeNull();
  expect((await modelFeedRoutes({ signingKey: undefined }).request("/models")).status).toBe(503);
});

test("a newer list is used at once, kept, and there again after a restart with no internet", async () => {
  const keys = keyPair();
  const home = await createTestServer({
    env: { MODEL_FEED_URL: "https://feed.example", MARKETPLACE_FEED_PUBLIC_KEY: keys.publicKey },
  });
  servers.push(home);
  expect((await home.app.request("/api/model-feed/v1/models")).status).toBe(404);
  let asked = "";
  const source = modelFeedSourceOf(home.config, (async (url: string) => {
    asked = url;
    return Response.json(signBody(newer(), keys.privateKey));
  }) as unknown as typeof fetch) as ModelFeedSource;

  expect(await refreshModelFeed(home.db, source)).toBe("applied");
  expect(asked).toBe(`https://feed.example/api/model-feed/v1/models?have=${CATALOG_REVISION.number}`);
  expect(claudeCodeModels().find((o) => o.value === "opus")).toMatchObject({
    modelId: "claude-opus-9",
    label: "Opus 9",
  });

  resetModelFeed();
  expect(isKnownModel("claude-opus-9")).toBe(false);
  expect(await loadModelFeed(home.db, keys.publicKey)).toBe("applied");
  expect(isKnownModel("claude-opus-9")).toBe(true);

  // Kept by somebody without the key: refused at the start too.
  resetModelFeed();
  await home.db
    .update(schema.instanceModelFeed)
    .set({ signed: signBody(newer(), keyPair().privateKey) })
    .where(eq(schema.instanceModelFeed.id, 1));
  expect(await loadModelFeed(home.db, keys.publicKey)).toBe("invalid");
  expect(isKnownModel("claude-opus-9")).toBe(false);
});

test("another key, a broken answer or no answer keeps the list in use", async () => {
  const keys = keyPair();
  const home = await createTestServer({});
  servers.push(home);
  const read = (make: () => Response | Promise<Response>) =>
    refreshModelFeed(home.db, { url: "https://feed.example", publicKey: keys.publicKey, fetch: answers(make) });
  expect(await read(() => Response.json(signBody(newer(), keyPair().privateKey)))).toBe("invalid");
  expect(await read(() => new Response("<html>"))).toBe("invalid");
  expect(await read(() => new Response("no", { status: 502 }))).toBe("unreachable");
  expect(await read(() => Promise.reject(new Error("offline")))).toBe("unreachable");
  expect(await read(() => new Response(null, { status: 204 }))).toBe("unchanged");
  expect(modelListRevision()).toBe(CATALOG_REVISION.number);
  expect(await home.db.select().from(schema.instanceModelFeed)).toHaveLength(0);
  // Off outside production unless it is set.
  expect(modelFeedSourceOf(home.config)).toBeNull();
});
