import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { schema } from "@dougbot/db";
import { completeOAuth, INSTAGRAM_GRAPH_VERSION, startOAuth } from "@dougbot/engine";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
afterEach(async () => {
  await t?.close();
  t = undefined as unknown as TestServer;
});

const IG_ENV = {
  CONNECTOR_INSTAGRAM_APP_ID: "1467665642128327",
  CONNECTOR_INSTAGRAM_APP_SECRET: "test-ig-app-secret",
  CONNECTOR_INSTAGRAM_CONFIG_ID: "test-ig-config-id",
  CONNECTOR_INSTAGRAM_WEBHOOK_VERIFY_TOKEN: "test-verify-token-secret",
};

const sign = (body: string, secret = IG_ENV.CONNECTOR_INSTAGRAM_APP_SECRET) =>
  `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

describe("GET /api/webhooks/instagram", () => {
  test("returns 404 when verify token is not configured", async () => {
    t = await createTestServer();
    const res = await t.app.request(
      "/api/webhooks/instagram?hub.mode=subscribe&hub.verify_token=any&hub.challenge=12345",
    );
    expect(res.status).toBe(404);
  });

  test("returns 403 on wrong token or mode and 200 echoing challenge when valid", async () => {
    t = await createTestServer({ env: IG_ENV });
    const badToken = await t.app.request(
      "/api/webhooks/instagram?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=abc",
    );
    expect(badToken.status).toBe(403);

    const badMode = await t.app.request(
      `/api/webhooks/instagram?hub.mode=unsubscribe&hub.verify_token=${IG_ENV.CONNECTOR_INSTAGRAM_WEBHOOK_VERIFY_TOKEN}&hub.challenge=abc`,
    );
    expect(badMode.status).toBe(403);

    const ok = await t.app.request(
      `/api/webhooks/instagram?hub.mode=subscribe&hub.verify_token=${IG_ENV.CONNECTOR_INSTAGRAM_WEBHOOK_VERIFY_TOKEN}&hub.challenge=challenge-999`,
    );
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("challenge-999");
  });
});

describe("POST /api/webhooks/instagram", () => {
  test("returns 404 when app secret is not configured", async () => {
    t = await createTestServer();
    const res = await t.app.request("/api/webhooks/instagram", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ object: "instagram", entry: [] }),
    });
    expect(res.status).toBe(404);
  });

  test("enforces x-hub-signature-256 and stores deduplicated events for connected Instagram accounts", async () => {
    const v = INSTAGRAM_GRAPH_VERSION;
    const http = (async (inputUrl: string | URL) => {
      const url = String(inputUrl);
      if (url.includes(`/${v}/oauth/access_token`)) return Response.json({ access_token: "sys-tok" });
      if (url.includes(`/${v}/debug_token`)) return Response.json({ data: { is_valid: true, expires_at: 0 } });
      if (url.includes(`/${v}/me/assigned_instagram_accounts`)) {
        return Response.json({ data: [{ id: "178414555", username: "dougbot_oficial" }] });
      }
      if (url.includes(`/${v}/me`)) return Response.json({ id: "portfolio-1", name: "DougBot" });
      if (url.includes("/subscribed_apps")) return Response.json({ success: true });
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    t = await createTestServer({ http, env: IG_ENV });
    const owner = browser(t);
    const signUpRes = await signUp(owner, "owner@acme.com");
    const signedUser = ((await signUpRes.json()) as { user: { id: string } }).user;
    const { orgId } = await seedOrg(owner);

    const connDeps = {
      db: t.db,
      keyWrappers: [t.adapters.keyWrapper],
      publicUrl: "http://localhost:3000",
      oauthApps: {
        instagram: {
          clientId: IG_ENV.CONNECTOR_INSTAGRAM_APP_ID,
          clientSecret: IG_ENV.CONNECTOR_INSTAGRAM_APP_SECRET,
          configId: IG_ENV.CONNECTOR_INSTAGRAM_CONFIG_ID,
        },
      },
      http,
    };
    const { state } = await startOAuth(connDeps, signedUser.id, orgId, "instagram");
    await completeOAuth(connDeps, { id: signedUser.id }, { state, code: "code-1" });

    // Missing or wrong signature -> 403
    const body = JSON.stringify({
      object: "instagram",
      entry: [
        {
          id: "178414555",
          changes: [
            {
              field: "comments",
              value: { id: "c-1", text: "LINK", media: { id: "m-1" }, from: { id: "igsid-77", username: "joao" } },
            },
          ],
          messaging: [
            { sender: { id: "igsid-77" }, recipient: { id: "178414555" }, message: { mid: "mid-1", text: "Oi" } },
            { sender: { id: "igsid-77" }, recipient: { id: "178414555" }, postback: { mid: "pb-1", payload: "go" } },
          ],
        },
      ],
    });

    const unsigned = await t.app.request("/api/webhooks/instagram", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    expect(unsigned.status).toBe(403);

    const badSig = await t.app.request("/api/webhooks/instagram", {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": sign(body, "wrong-secret") },
      body,
    });
    expect(badSig.status).toBe(403);

    // Valid signature on unmatched account (e.g., Meta dashboard "Test -> Send to My Server")
    const sampleBody = JSON.stringify({
      object: "instagram",
      entry: [{ id: "0", changes: [{ field: "comments", value: { id: "0", media: { id: "0" }, from: { id: "1" } } }] }],
    });
    const sampleRes = await t.app.request("/api/webhooks/instagram", {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": sign(sampleBody) },
      body: sampleBody,
    });
    expect(sampleRes.status).toBe(200);
    expect(await sampleRes.json()).toEqual({ ok: true, matchedAccounts: 0, received: 1, stored: 0, enqueued: 0 });

    // Valid signature for connected account stores 3 events and enqueues 3 DM automation outbox jobs
    const okRes = await t.app.request("/api/webhooks/instagram", {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": sign(body) },
      body,
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: true, matchedAccounts: 1, received: 3, stored: 3, enqueued: 3 });

    // Re-delivery dedupes cleanly
    const dupRes = await t.app.request("/api/webhooks/instagram", {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": sign(body) },
      body,
    });
    expect(dupRes.status).toBe(200);
    expect(await dupRes.json()).toEqual({ ok: true, matchedAccounts: 1, received: 3, stored: 0, enqueued: 0 });

    const stored = await t.db.select().from(schema.instagramWebhookEvents);
    expect(stored).toHaveLength(3);
    const jobs = await t.db.select({ kind: schema.outbox.kind }).from(schema.outbox);
    expect(
      jobs
        .map((j) => j.kind)
        .filter((k) => k.startsWith("instagram_dm."))
        .sort(),
    ).toEqual(["instagram_dm.comment", "instagram_dm.message", "instagram_dm.postback"]);
  });
});
