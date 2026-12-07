import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { completeOAuth, INSTAGRAM_GRAPH_VERSION, startOAuth } from "@dougbot/engine";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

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

describe("Instagram DM workspace API and /r/:slug tracking redirect", () => {
  test("manages campaigns (preserving slugs on update), lists media/logs, enforces permissions, and redirects tracked clicks", async () => {
    const v = INSTAGRAM_GRAPH_VERSION;
    const http = (async (inputUrl: string | URL) => {
      const url = String(inputUrl);
      if (url.includes(`/${v}/oauth/access_token`)) return Response.json({ access_token: "sys-tok" });
      if (url.includes(`/${v}/debug_token`)) return Response.json({ data: { is_valid: true, expires_at: 0 } });
      if (url.includes(`/${v}/me/assigned_instagram_accounts`)) {
        return Response.json({ data: [{ id: "178414555", username: "dougbot_oficial", followers_count: 900 }] });
      }
      if (url.includes(`/${v}/me`)) return Response.json({ id: "portfolio-1", name: "DougBot" });
      if (url.includes(`/${v}/178414555/subscribed_apps`)) return Response.json({ success: true });
      if (url.includes(`/${v}/178414555/media`)) {
        return Response.json({
          data: [
            {
              id: "media-777",
              caption: "Lancamento!",
              media_type: "VIDEO",
              media_product_type: "REELS",
              permalink: "https://instagram.com/reel/777",
              comments_count: 14,
            },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    t = await createTestServer({ http, env: IG_ENV });
    const owner = browser(t);
    const signUpRes = await signUp(owner, "owner@acme.com");
    const signedUser = ((await signUpRes.json()) as { user: { id: string } }).user;
    const { orgId } = await seedOrg(owner);
    const member = await joinByInvitation(t, owner, orgId, "viewer@acme.com");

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

    // 1. Overview
    const ovRes = await owner(`/api/app/organizations/${orgId}/instagram/overview`);
    expect(ovRes.status).toBe(200);
    const ov = (await ovRes.json()) as {
      configured: boolean;
      manage: boolean;
      accounts: Array<{ id: string; username: string }>;
    };
    expect(ov.configured).toBe(true);
    expect(ov.manage).toBe(true);
    expect(ov.accounts).toHaveLength(1);
    const accountId = ov.accounts[0]?.id ?? "";

    // 2. Non-manager can read overview (200) but gets 403 on write routes
    const memberOv = await member(`/api/app/organizations/${orgId}/instagram/overview`);
    expect(memberOv.status).toBe(200);
    expect(((await memberOv.json()) as { manage: boolean }).manage).toBe(false);

    const forbiddenCreate = await member(`/api/app/organizations/${orgId}/instagram/campaigns`, {
      json: {
        accountId,
        name: "Unauthorized",
        keywords: ["link"],
        dmMessage: "Hi",
      },
    });
    expect(forbiddenCreate.status).toBe(403);

    // 3. Account media listing
    const mediaRes = await owner(`/api/app/organizations/${orgId}/instagram/accounts/${accountId}/media`);
    expect(mediaRes.status).toBe(200);
    expect(((await mediaRes.json()) as { media: Array<{ id: string }> }).media[0]?.id).toBe("media-777");

    // 4. Create campaign with destination link
    const createRes = await owner(`/api/app/organizations/${orgId}/instagram/campaigns`, {
      json: {
        accountId,
        name: "Guia Launch",
        postId: "media-777",
        keywords: ["guia", "link"],
        dmMessage: "Oi {username}! Pegue aqui: {link}",
        linkButtonLabel: "Abrir guia",
        links: [{ destinationUrl: "https://dougbot.app/docs" }],
      },
    });
    expect(createRes.status).toBe(201);
    const created = (
      (await createRes.json()) as { campaign: { id: string; trackedLinks: Array<{ id: string; slug: string }> } }
    ).campaign;
    const originalSlug = created.trackedLinks[0]?.slug ?? "";
    expect(originalSlug).toMatch(/^[a-z2-9]{8}$/);

    // 5. Update campaign message & label keeping the same destinationUrl -> slug MUST stay identical
    const patchRes = await owner(`/api/app/organizations/${orgId}/instagram/campaigns/${created.id}`, {
      method: "PATCH",
      json: {
        name: "Guia Launch v2",
        linkButtonLabel: "Baixar",
        links: [{ id: created.trackedLinks[0]?.id, destinationUrl: "https://dougbot.app/docs" }],
      },
    });
    expect(patchRes.status).toBe(200);
    const patched = ((await patchRes.json()) as { campaign: { trackedLinks: Array<{ slug: string }> } }).campaign;
    expect(patched.trackedLinks[0]?.slug).toBe(originalSlug);

    // 6. Public redirect /r/:slug records clicks & redirects 302 with privacy headers
    const badSlug = await t.app.request("/r/nope9999");
    expect(badSlug.status).toBe(404);

    const hit1 = await t.app.request(`/r/${originalSlug}?r=0123456789abcdef`, {
      headers: { "user-agent": "Instagram-WebView" },
    });
    expect(hit1.status).toBe(302);
    expect(hit1.headers.get("location")).toBe("https://dougbot.app/docs");
    expect(hit1.headers.get("cache-control")).toBe("no-store");
    expect(hit1.headers.get("referrer-policy")).toBe("no-referrer");
    expect(hit1.headers.get("x-robots-tag")).toBe("noindex");

    const hit2 = await t.app.request(`/r/${originalSlug}?r=0123456789abcdef`);
    expect(hit2.status).toBe(302);

    // Seed one sent DM log so CTR is non-zero and verify stats + logs endpoints
    await t.db.insert(schema.instagramDmLogs).values({
      orgId,
      campaignId: created.id,
      accountId,
      triggerKind: "comment",
      externalId: "c-log-1",
      recipientId: "u-99",
      recipientUsername: "joao",
      triggerText: "guia",
      matchedKeyword: "guia",
      status: "sent",
      attempts: 1,
      dmSentAt: new Date(),
    });

    const listRes = await owner(`/api/app/organizations/${orgId}/instagram/campaigns?accountId=${accountId}`);
    expect(listRes.status).toBe(200);
    const { campaigns } = (await listRes.json()) as {
      campaigns: Array<{ stats: { sent: number; failed: number; clicks: number; uniqueClicks: number; ctr: number } }>;
    };
    expect(campaigns[0]?.stats).toEqual({
      sent: 1,
      failed: 0,
      clicks: 2,
      uniqueClicks: 1,
      ctr: 100,
    });

    const logsRes = await owner(`/api/app/organizations/${orgId}/instagram/logs?campaignId=${created.id}&status=sent`);
    expect(logsRes.status).toBe(200);
    expect(((await logsRes.json()) as { logs: Array<{ recipientUsername: string }> }).logs[0]?.recipientUsername).toBe(
      "joao",
    );

    // 7. Pause + resume account
    await t.db
      .update(schema.instagramAccounts)
      .set({ pausedUntil: new Date(Date.now() + 60_000), pauseReason: "rate_limit" })
      .where(eq(schema.instagramAccounts.id, accountId));
    const resumeRes = await owner(`/api/app/organizations/${orgId}/instagram/accounts/${accountId}/resume`, {
      json: {},
    });
    expect(resumeRes.status).toBe(200);
    const [resumedAcc] = await t.db
      .select()
      .from(schema.instagramAccounts)
      .where(eq(schema.instagramAccounts.id, accountId));
    expect(resumedAcc?.pausedUntil).toBeNull();

    // 8. Duplicate creates inactive clone with fresh slug, and delete removes it
    const dupRes = await owner(`/api/app/organizations/${orgId}/instagram/campaigns/${created.id}/duplicate`, {
      json: {},
    });
    expect(dupRes.status).toBe(201);
    const dup = (
      (await dupRes.json()) as {
        campaign: { id: string; isActive: boolean; trackedLinks: Array<{ slug: string }> };
      }
    ).campaign;
    expect(dup.isActive).toBe(false);
    expect(dup.trackedLinks[0]?.slug).not.toBe(originalSlug);

    const delRes = await owner(`/api/app/organizations/${orgId}/instagram/campaigns/${dup.id}`, {
      method: "DELETE",
    });
    expect(delRes.status).toBe(204);
  });
});
