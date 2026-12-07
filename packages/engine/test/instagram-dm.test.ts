import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, schema, sql } from "@dougbot/db";
import {
  attachPendingNextReels,
  buildTrackedUrl,
  type ConnectorDeps,
  completeOAuth,
  createInstagramDmCampaign,
  drainOutbox,
  extractInlineUrls,
  generateTrackingSlug,
  handleInstagramWebhook,
  hashTrackingValue,
  INSTAGRAM_GRAPH_VERSION,
  instagramDmJobHandlers,
  matchInstagramKeywords,
  reconcileInstagramComments,
  recordTrackedLinkClick,
  renderDmMessage,
  startOAuth,
  validateDestinationUrl,
} from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
  f = undefined as unknown as Fixture;
});

const SECRET = "fake-fixture-agentes-secret-0123456789";
const PUBLIC_URL = "https://dougbot.test";
const IG_APP = {
  clientId: "1467665642128327",
  clientSecret: "fake-ig-app-secret",
  configId: "fake-ig-config-id",
};

type Answer = (req: { url: URL; body: Record<string, unknown>; method: string }) => Response | undefined;

function fakeMeta(extra: Record<string, Answer> = {}) {
  const calls: { key: string; url: URL; body: Record<string, unknown>; headers: Headers }[] = [];
  const http = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const key = `${method} ${url.host}${url.pathname}`;
    const raw = init?.body;
    const body: Record<string, unknown> =
      raw instanceof URLSearchParams
        ? Object.fromEntries(raw)
        : typeof raw === "string"
          ? (() => {
              try {
                return JSON.parse(raw) as Record<string, unknown>;
              } catch {
                return Object.fromEntries(new URLSearchParams(raw));
              }
            })()
          : {};
    calls.push({ key, url, body, headers: new Headers(init?.headers) });
    const own = extra[key]?.({ url, body, method });
    if (own) return own;

    const v = INSTAGRAM_GRAPH_VERSION;
    switch (key) {
      case `POST graph.facebook.com/${v}/oauth/access_token`:
        return Response.json({ access_token: "ig-sys-user-token" });
      case `GET graph.facebook.com/${v}/debug_token`:
        return Response.json({ data: { is_valid: true, expires_at: 0 } });
      case `GET graph.facebook.com/${v}/me`:
        return Response.json({ id: "portfolio-user-1", name: "Acme Business" });
      case `GET graph.facebook.com/${v}/me/assigned_instagram_accounts`:
        return Response.json({
          data: [{ id: "17841401", username: "acme", name: "Acme", followers_count: 1200 }],
        });
      case `POST graph.facebook.com/${v}/17841401/subscribed_apps`:
        return Response.json({ success: true });
      case `POST graph.facebook.com/${v}/17841401/messages`:
        return Response.json({ recipient_id: "u-1", message_id: `mid-${calls.length}` });
      default:
        return Response.json({ error: { message: `Unhandled ${key}`, code: 400 } }, { status: 400 });
    }
  }) as unknown as typeof fetch;
  return { calls, http };
}

async function connectInstagram(fixture: Fixture, http: typeof fetch) {
  const deps: ConnectorDeps = {
    db: fixture.db,
    keyWrappers: [fixture.keyWrapper],
    oauthApps: { instagram: IG_APP },
    publicUrl: PUBLIC_URL,
    http,
  };
  const { state } = await startOAuth(deps, fixture.owner.id, fixture.org.id, "instagram");
  await completeOAuth(deps, { id: fixture.owner.id }, { state, code: "oauth-code" });
  const [account] = await fixture.db
    .select()
    .from(schema.instagramAccounts)
    .where(eq(schema.instagramAccounts.orgId, fixture.org.id));
  if (!account) throw new Error("Expected connected instagram account");
  return { deps, account };
}

describe("pure keyword matcher and tracking helpers", () => {
  test("matchInstagramKeywords handles Portuguese accents, Arabic/Persian script, O/0 homoglyphs and word bounds", () => {
    expect(matchInstagramKeywords("Eu quero a promoção!", ["promocao"])).toEqual({
      matched: true,
      matchedKeyword: "promocao",
    });
    expect(matchInstagramKeywords("أهلاً بكم هنا", ["اهلا"])).toEqual({
      matched: true,
      matchedKeyword: "اهلا",
    });
    expect(matchInstagramKeywords("کتاب جدید", ["كتاب"])).toEqual({
      matched: true,
      matchedKeyword: "كتاب",
    });
    expect(matchInstagramKeywords("Manda o 1OO agora", ["100"])).toEqual({
      matched: true,
      matchedKeyword: "100",
    });
    expect(matchInstagramKeywords("Eu queria isso", ["quer"], true)).toEqual({
      matched: false,
      matchedKeyword: null,
    });
    expect(matchInstagramKeywords("Eu queria isso", ["quer"], false)).toEqual({
      matched: true,
      matchedKeyword: "quer",
    });
    expect(matchInstagramKeywords("", ["link"])).toEqual({ matched: false, matchedKeyword: null });
  });

  test("tracking helpers validate URLs, extract inline links, hash deterministically, and render templates", () => {
    const slug = generateTrackingSlug();
    expect(slug).toMatch(/^[a-z2-9]{8}$/);
    expect(validateDestinationUrl("https://dougbot.app/guia")).toBe("https://dougbot.app/guia");
    expect(() => validateDestinationUrl("javascript:alert(1)")).toThrow();
    expect(() => validateDestinationUrl("data:text/html,hi")).toThrow();

    expect(extractInlineUrls("Veja https://a.com/x, e https://b.com/y! e https://a.com/x")).toEqual([
      "https://a.com/x",
      "https://b.com/y",
    ]);

    const h1 = hashTrackingValue(SECRET, "igsid-99");
    const h2 = hashTrackingValue(SECRET, "igsid-99");
    expect(h1).toBe(h2);
    expect(h1).toHaveLength(16);

    const url = buildTrackedUrl(PUBLIC_URL, slug, h1);
    expect(url).toBe(`${PUBLIC_URL}/r/${slug}?r=${h1}`);

    const links = [{ slug, label: "Baixar", destinationUrl: "https://dougbot.app/guia" }];
    expect(
      renderDmMessage({
        message: "Oi {username}, acesse {link}",
        username: "maria",
        trackedLinks: links,
        publicUrl: PUBLIC_URL,
        recipientToken: h1,
        includeLinks: true,
      }),
    ).toBe(`Oi @maria, acesse ${url}`);

    expect(
      renderDmMessage({
        message: "Oi {username}, clique abaixo: https://dougbot.app/guia",
        username: "@maria",
        trackedLinks: links,
        publicUrl: PUBLIC_URL,
        recipientToken: h1,
        includeLinks: false,
      }),
    ).toBe("Oi @maria, clique abaixo:");
  });
});

describe("Instagram DM automation worker and reconciler", () => {
  test("comment delivers public reply + button DM, dedupes cross-campaign private reply, and matches boosted original_media_id", async () => {
    const v = INSTAGRAM_GRAPH_VERSION;
    const { calls, http } = fakeMeta({
      [`POST graph.facebook.com/${v}/c-1/replies`]: () => Response.json({ id: "reply-1" }),
      [`POST graph.facebook.com/${v}/c-2/replies`]: () => Response.json({ id: "reply-2" }),
    });
    f = await setup();
    const { deps, account } = await connectInstagram(f, http);
    const handlers = instagramDmJobHandlers({ db: f.db, connectors: deps, publicUrl: PUBLIC_URL, secret: SECRET });

    const c1 = await createInstagramDmCampaign(f.db, f.owner.id, f.org.id, {
      accountId: account.id,
      name: "Campaign Post Spec",
      postId: "post-origin-1",
      keywords: ["guia"],
      dmMessage: "Oi {username}, seu link:",
      linkButtonLabel: "Pegar guia",
      links: [{ destinationUrl: "https://dougbot.app/guia" }],
      publicReplyEnabled: true,
      publicReplyMessages: ["Enviei no direct {username}!"],
    });
    const c2 = await createInstagramDmCampaign(f.db, f.owner.id, f.org.id, {
      accountId: account.id,
      name: "Campaign Any Post",
      matchAnyPost: true,
      keywords: ["guia"],
      dmMessage: "Outro DM",
      links: [{ destinationUrl: "https://dougbot.app/outro" }],
      publicReplyEnabled: true,
      publicReplyMessages: ["Segunda resposta {username}"],
    });

    // Comment arrives via boosted ad copy referencing original_media_id = post-origin-1
    await handleInstagramWebhook(f.db, {
      object: "instagram",
      entry: [
        {
          id: "17841401",
          changes: [
            {
              field: "comments",
              value: {
                id: "c-1",
                text: "Quero o guia!",
                media: { id: "ad-media-99", original_media_id: "post-origin-1" },
                from: { id: "user-1", username: "lucas" },
              },
            },
          ],
        },
      ],
    });

    await drainOutbox(f.db, handlers);

    const dmCalls = calls.filter((c) => c.key === `POST graph.facebook.com/${v}/17841401/messages`);
    expect(dmCalls).toHaveLength(1);
    const msg = dmCalls[0]?.body.message as {
      attachment?: { payload?: { text?: string; buttons?: Array<{ url: string; title: string }> } };
    };
    const recipientHash = hashTrackingValue(SECRET, "user-1");
    expect(msg.attachment?.payload?.text).toBe("Oi @lucas, seu link:");
    expect(msg.attachment?.payload?.buttons?.[0]?.title).toBe("Pegar guia");
    expect(msg.attachment?.payload?.buttons?.[0]?.url).toContain(`/r/${c1.trackedLinks[0]?.slug}?r=${recipientHash}`);

    const replyCalls = calls.filter((c) => c.key === `POST graph.facebook.com/${v}/c-1/replies`);
    expect(replyCalls).toHaveLength(2);

    const logs = await f.db.select().from(schema.instagramDmLogs);
    const l1 = logs.find((l) => l.campaignId === c1.id);
    const l2 = logs.find((l) => l.campaignId === c2.id);
    expect(l1?.status).toBe("sent");
    expect(l1?.publicReplySentAt).toBeTruthy();
    expect(l2?.status).toBe("skipped_dedup");
    expect(l2?.publicReplySentAt).toBeTruthy();

    // Verify tracked click recording works end-to-end
    const clickHit = await recordTrackedLinkClick(f.db, {
      slug: c1.trackedLinks[0]?.slug ?? "",
      recipientHash,
      ip: "203.0.113.10",
      userAgent: "TestBrowser",
      secret: SECRET,
    });
    expect(clickHit).toEqual({ destinationUrl: "https://dougbot.app/guia" });
  });

  test("Opening DM -> postback -> Follow Gate rechecks -> reveal -> delayed appreciation follow-up", async () => {
    const v = INSTAGRAM_GRAPH_VERSION;
    let userFollows = false;
    const { calls, http } = fakeMeta({
      [`GET graph.facebook.com/${v}/user-2`]: ({ url }) => {
        if (url.searchParams.get("fields") === "is_user_follow_business") {
          return Response.json({ is_user_follow_business: userFollows });
        }
        return Response.json({ username: "ana_silva" });
      },
    });
    f = await setup();
    const { deps, account } = await connectInstagram(f, http);
    const handlers = instagramDmJobHandlers({
      db: f.db,
      connectors: deps,
      publicUrl: PUBLIC_URL,
      secret: SECRET,
      followRecheckDelaysMs: [15_000, 30_000],
    });

    const campaign = await createInstagramDmCampaign(f.db, f.owner.id, f.org.id, {
      accountId: account.id,
      name: "Opening + Follow",
      postId: "post-open-1",
      keywords: ["curso"],
      openingDmEnabled: true,
      openingDmMessage: "Oi {username}, toque abaixo!",
      openingDmButtonLabel: "Quero acesso",
      requireFollow: true,
      followPromptMessage: "Siga primeiro {username}",
      followPromptButtonLabel: "Já sigo",
      dmMessage: "Link liberado {username}: {link}",
      links: [{ destinationUrl: "https://dougbot.app/curso" }],
      followUpEnabled: true,
      followUpMessage: "Curtiu {username}?",
      followUpDelayMinutes: 5,
    });

    // 1. Comment triggers opening button DM
    await handleInstagramWebhook(f.db, {
      object: "instagram",
      entry: [
        {
          id: "17841401",
          changes: [
            {
              field: "comments",
              value: {
                id: "c-open",
                text: "curso",
                media: { id: "post-open-1" },
                from: { id: "user-2", username: "ana_silva" },
              },
            },
          ],
        },
      ],
    });
    await drainOutbox(f.db, handlers);
    expect(calls.filter((c) => c.key === `POST graph.facebook.com/${v}/17841401/messages`)).toHaveLength(1);

    // 2. Tap opening button (`:open`) while not following -> immediate follow prompt
    await handleInstagramWebhook(f.db, {
      object: "instagram",
      entry: [
        {
          id: "17841401",
          messaging: [
            {
              sender: { id: "user-2" },
              recipient: { id: "17841401" },
              postback: { mid: "pb-open", payload: `followcheck:${campaign.id}:open` },
            },
          ],
        },
      ],
    });
    await drainOutbox(f.db, handlers);
    expect(calls.filter((c) => c.key === `POST graph.facebook.com/${v}/17841401/messages`)).toHaveLength(2);

    // 3. Tap follow prompt button (`followcheck:<id>`) while Graph API lag still says false -> enqueues delayed recheck
    await handleInstagramWebhook(f.db, {
      object: "instagram",
      entry: [
        {
          id: "17841401",
          messaging: [
            {
              sender: { id: "user-2" },
              recipient: { id: "17841401" },
              postback: { mid: "pb-follow", payload: `followcheck:${campaign.id}` },
            },
          ],
        },
      ],
    });
    await drainOutbox(f.db, handlers);
    // Still 2 messages sent because recheck is queued in 15s!
    expect(calls.filter((c) => c.key === `POST graph.facebook.com/${v}/17841401/messages`)).toHaveLength(2);

    // 4. Advance clock past 15s and Instagram now reports user follows -> delivers reveal + schedules follow-up in 5 min
    userFollows = true;
    await drainOutbox(f.db, handlers, { now: new Date(Date.now() + 20_000) });
    const afterReveal = calls.filter((c) => c.key === `POST graph.facebook.com/${v}/17841401/messages`);
    expect(afterReveal).toHaveLength(3);
    expect(JSON.stringify(afterReveal[2]?.body)).toContain(`/r/${campaign.trackedLinks[0]?.slug}`);

    // 5. Advance clock past 5 minutes -> delivers appreciation follow-up!
    await drainOutbox(f.db, handlers, { now: new Date(Date.now() + 6 * 60_000) });
    const afterFollowUp = calls.filter((c) => c.key === `POST graph.facebook.com/${v}/17841401/messages`);
    expect(afterFollowUp).toHaveLength(4);
    expect(JSON.stringify(afterFollowUp[3]?.body)).toContain("Curtiu @ana_silva?");
  });

  test("Follow gate fail-closed on DM/comment (null prompts), fail-open on postback tap, read fallback, template fallback, and code 1 unconfirmed", async () => {
    const v = INSTAGRAM_GRAPH_VERSION;
    let failMode: "none" | "template" | "window" | "code1" = "none";
    const { calls, http } = fakeMeta({
      [`GET graph.facebook.com/${v}/user-null`]: ({ url }) => {
        if (url.searchParams.get("fields") === "is_user_follow_business") {
          return Response.json({ error: { message: "User consent required", code: 200 } }, { status: 400 });
        }
        return Response.json({ username: "pedro" });
      },
      [`POST graph.facebook.com/${v}/17841401/messages`]: ({ body }) => {
        const msg = body.message as { attachment?: unknown };
        if (failMode === "template" && msg.attachment) {
          return Response.json({ error: { message: "Invalid button template parameter", code: 100 } }, { status: 400 });
        }
        if (failMode === "window") {
          return Response.json(
            { error: { message: "Message cannot be sent outside of allowed window", code: 10 } },
            { status: 400 },
          );
        }
        if (failMode === "code1") {
          return Response.json({ error: { message: "Unknown error", code: 1 } }, { status: 500 });
        }
        return Response.json({ recipient_id: "user-null", message_id: `m-${calls.length}` });
      },
    });
    f = await setup();
    const { deps, account } = await connectInstagram(f, http);
    const handlers = instagramDmJobHandlers({ db: f.db, connectors: deps, publicUrl: PUBLIC_URL, secret: SECRET });

    const followDm = await createInstagramDmCampaign(f.db, f.owner.id, f.org.id, {
      accountId: account.id,
      name: "DM Gate",
      dmTriggerEnabled: true,
      keywords: ["ebook"],
      requireFollow: true,
      dmMessage: "Ebook: {link}",
      links: [{ destinationUrl: "https://dougbot.app/ebook" }],
    });

    // Inbound DM with null follow status -> fail-closed: sends follow prompt button template
    await handleInstagramWebhook(f.db, {
      object: "instagram",
      entry: [
        {
          id: "17841401",
          messaging: [
            {
              sender: { id: "user-null" },
              recipient: { id: "17841401" },
              message: { mid: "mid-dm-1", text: "Quero ebook" },
            },
          ],
        },
      ],
    });
    await drainOutbox(f.db, handlers);
    const sent1 = calls.filter((c) => c.key === `POST graph.facebook.com/${v}/17841401/messages`);
    expect(JSON.stringify(sent1[0]?.body)).toContain(`followcheck:${followDm.id}`);

    // Tap postback with null follow status -> fail-open: delivers reveal!
    await handleInstagramWebhook(f.db, {
      object: "instagram",
      entry: [
        {
          id: "17841401",
          messaging: [
            {
              sender: { id: "user-null" },
              recipient: { id: "17841401" },
              postback: { mid: "pb-null", payload: `followcheck:${followDm.id}` },
            },
          ],
        },
      ],
    });
    await drainOutbox(f.db, handlers);
    const sent2 = calls.filter((c) => c.key === `POST graph.facebook.com/${v}/17841401/messages`);
    expect(JSON.stringify(sent2[1]?.body)).toContain(`/r/${followDm.trackedLinks[0]?.slug}`);

    // Template rejection falls back once to inline link; non-template window error does NOT retry
    const plainFallback = await createInstagramDmCampaign(f.db, f.owner.id, f.org.id, {
      accountId: account.id,
      name: "Fallback Test",
      postId: "post-fb",
      keywords: ["pdf"],
      dmMessage: "Aqui {link}",
      links: [{ destinationUrl: "https://dougbot.app/pdf" }],
    });
    failMode = "template";
    await handleInstagramWebhook(f.db, {
      object: "instagram",
      entry: [
        {
          id: "17841401",
          changes: [
            {
              field: "comments",
              value: { id: "c-tpl", text: "pdf", media: { id: "post-fb" }, from: { id: "user-3" } },
            },
          ],
        },
      ],
    });
    await drainOutbox(f.db, handlers);
    const tplLog = await f.db
      .select()
      .from(schema.instagramDmLogs)
      .where(
        and(eq(schema.instagramDmLogs.campaignId, plainFallback.id), eq(schema.instagramDmLogs.externalId, "c-tpl")),
      );
    expect(tplLog[0]?.status).toBe("sent");

    // Non-template window error stops without extra text send
    failMode = "window";
    const beforeWindowCalls = calls.filter((c) => c.key === `POST graph.facebook.com/${v}/17841401/messages`).length;
    await handleInstagramWebhook(f.db, {
      object: "instagram",
      entry: [
        {
          id: "17841401",
          changes: [
            {
              field: "comments",
              value: { id: "c-win", text: "pdf", media: { id: "post-fb" }, from: { id: "user-4" } },
            },
          ],
        },
      ],
    });
    await drainOutbox(f.db, handlers);
    const afterWindowCalls = calls.filter((c) => c.key === `POST graph.facebook.com/${v}/17841401/messages`).length;
    expect(afterWindowCalls - beforeWindowCalls).toBe(1);

    // Code 1 -> dm_delivery_unconfirmed = true + PermanentJobError (outbox status = failed, attempts stays 1)
    failMode = "code1";
    await handleInstagramWebhook(f.db, {
      object: "instagram",
      entry: [
        {
          id: "17841401",
          changes: [
            {
              field: "comments",
              value: { id: "c-code1", text: "pdf", media: { id: "post-fb" }, from: { id: "user-5" } },
            },
          ],
        },
      ],
    });
    await drainOutbox(f.db, handlers);
    const [code1Log] = await f.db
      .select()
      .from(schema.instagramDmLogs)
      .where(eq(schema.instagramDmLogs.externalId, "c-code1"));
    expect(code1Log?.status).toBe("failed");
    expect(code1Log?.dmDeliveryUnconfirmed).toBe(true);
    expect(code1Log?.attempts).toBe(1);

    // Read-receipt webhook on opening DM campaign schedules 5-min fallback
    failMode = "none";
    const openCamp = await createInstagramDmCampaign(f.db, f.owner.id, f.org.id, {
      accountId: account.id,
      name: "Read fallback",
      postId: "post-rf",
      keywords: ["go"],
      openingDmEnabled: true,
      openingDmMessage: "Oi!",
      openingDmButtonLabel: "Ver link",
      dmMessage: "Link {link}",
      links: [{ destinationUrl: "https://dougbot.app/rf" }],
    });
    await handleInstagramWebhook(f.db, {
      object: "instagram",
      entry: [
        {
          id: "17841401",
          changes: [
            { field: "comments", value: { id: "c-rf", text: "go", media: { id: "post-rf" }, from: { id: "user-rf" } } },
          ],
        },
      ],
    });
    await drainOutbox(f.db, handlers);
    await handleInstagramWebhook(f.db, {
      object: "instagram",
      entry: [
        {
          id: "17841401",
          messaging: [{ sender: { id: "user-rf" }, recipient: { id: "17841401" }, read: { watermark: 999999 } }],
        },
      ],
    });
    // Immediate drain must not fire fallback yet; advance 5m + 10s
    await drainOutbox(f.db, handlers);
    const beforeFallback = await f.db
      .select()
      .from(schema.instagramDmLogs)
      .where(
        and(
          eq(schema.instagramDmLogs.campaignId, openCamp.id),
          eq(schema.instagramDmLogs.externalId, "reveal:user-rf"),
        ),
      );
    expect(beforeFallback).toHaveLength(0);

    await drainOutbox(f.db, handlers, { now: new Date(Date.now() + 5 * 60_000 + 10_000) });
    const afterFallback = await f.db
      .select()
      .from(schema.instagramDmLogs)
      .where(
        and(
          eq(schema.instagramDmLogs.campaignId, openCamp.id),
          eq(schema.instagramDmLogs.externalId, "reveal:user-rf"),
        ),
      );
    expect(afterFallback[0]?.status).toBe("sent");
    expect(afterFallback[0]?.triggerKind).toBe("read_fallback");
  });

  test("rate limit (613), 3x 2534001 account-block pause, and maxPerHour pacing", async () => {
    const v = INSTAGRAM_GRAPH_VERSION;
    let mode: "ok" | "613" | "2534001" = "613";
    const { http } = fakeMeta({
      [`POST graph.facebook.com/${v}/17841401/messages`]: () => {
        if (mode === "613") {
          return Response.json(
            { error: { message: "Calls to this api have exceeded the rate limit.", code: 613 } },
            { status: 429 },
          );
        }
        if (mode === "2534001") {
          return Response.json(
            {
              error: {
                message: "The thread owner has archived or deleted this conversation",
                code: 100,
                error_subcode: 2534001,
              },
            },
            { status: 400 },
          );
        }
        return Response.json({ recipient_id: "u", message_id: "m-ok" });
      },
    });
    f = await setup();
    const { deps, account } = await connectInstagram(f, http);
    let fakeNow = Date.now();
    const handlers = instagramDmJobHandlers({
      db: f.db,
      connectors: deps,
      publicUrl: PUBLIC_URL,
      secret: SECRET,
      maxPerHour: 60,
      now: () => new Date(fakeNow),
    });

    await createInstagramDmCampaign(f.db, f.owner.id, f.org.id, {
      accountId: account.id,
      name: "Pacing Campaign",
      matchAnyPost: true,
      matchAnyWord: true,
      dmMessage: "Oi!",
    });

    // 1. Trigger 613 -> pauses account >= 15 min
    await handleInstagramWebhook(f.db, {
      object: "instagram",
      entry: [
        {
          id: "17841401",
          changes: [
            { field: "comments", value: { id: "c-rl", text: "hi", media: { id: "m1" }, from: { id: "u-rl" } } },
          ],
        },
      ],
    });
    await drainOutbox(f.db, handlers);
    const [after613] = await f.db
      .select()
      .from(schema.instagramAccounts)
      .where(eq(schema.instagramAccounts.id, account.id));
    expect(after613?.pauseReason).toBe("rate_limit");
    expect(after613?.pausedUntil).toBeTruthy();

    // Clear pause and test 3x 2534001 distinct commenter burst -> pauses 30 min with account_block
    await f.db
      .update(schema.instagramAccounts)
      .set({ pausedUntil: null, pauseReason: null, nextSlotAt: null, refusalBurstIds: [] })
      .where(eq(schema.instagramAccounts.id, account.id));

    mode = "2534001";
    for (const [idx, uid] of ["b-1", "b-2", "b-3"].entries()) {
      await handleInstagramWebhook(f.db, {
        object: "instagram",
        entry: [
          {
            id: "17841401",
            changes: [
              { field: "comments", value: { id: `c-blk-${idx}`, text: "hi", media: { id: "m1" }, from: { id: uid } } },
            ],
          },
        ],
      });
      await drainOutbox(f.db, handlers);
      // Reset nextSlotAt after each comment so pacing doesn't delay b-2 and b-3 from hitting Meta immediately
      await f.db
        .update(schema.instagramAccounts)
        .set({ nextSlotAt: null })
        .where(eq(schema.instagramAccounts.id, account.id));
    }
    const [afterBlock] = await f.db
      .select()
      .from(schema.instagramAccounts)
      .where(eq(schema.instagramAccounts.id, account.id));
    expect(afterBlock?.pauseReason).toBe("account_block");
    expect(afterBlock?.pausedUntil).toBeTruthy();

    const [thirdLog] = await f.db
      .select()
      .from(schema.instagramDmLogs)
      .where(eq(schema.instagramDmLogs.externalId, "c-blk-2"));
    expect(thirdLog?.status).toBe("pending");

    // Test maxPerHour=60 pacing: two back-to-back comments -> first sends immediately, second waits for next 60s slot
    await f.db
      .update(schema.instagramAccounts)
      .set({ pausedUntil: null, pauseReason: null, nextSlotAt: null, refusalBurstIds: [] })
      .where(eq(schema.instagramAccounts.id, account.id));
    mode = "ok";

    await handleInstagramWebhook(f.db, {
      object: "instagram",
      entry: [
        {
          id: "17841401",
          changes: [
            { field: "comments", value: { id: "c-p1", text: "hi", media: { id: "m1" }, from: { id: "u-p1" } } },
            { field: "comments", value: { id: "c-p2", text: "hi", media: { id: "m1" }, from: { id: "u-p2" } } },
          ],
        },
      ],
    });
    await drainOutbox(f.db, handlers);
    const [p1] = await f.db.select().from(schema.instagramDmLogs).where(eq(schema.instagramDmLogs.externalId, "c-p1"));
    const [p2Before] = await f.db
      .select()
      .from(schema.instagramDmLogs)
      .where(eq(schema.instagramDmLogs.externalId, "c-p2"));
    expect([p1?.status, p2Before?.status].sort()).toEqual(["pending", "sent"]);

    fakeNow += 65_000;
    await drainOutbox(f.db, handlers, { now: new Date(fakeNow) });
    const [p1After] = await f.db
      .select()
      .from(schema.instagramDmLogs)
      .where(eq(schema.instagramDmLogs.externalId, "c-p1"));
    const [p2After] = await f.db
      .select()
      .from(schema.instagramDmLogs)
      .where(eq(schema.instagramDmLogs.externalId, "c-p2"));
    expect(p1After?.status).toBe("sent");
    expect(p2After?.status).toBe("sent");
  });

  test("attachPendingNextReels and reconcileInstagramComments discover missed post & ad comments", async () => {
    const v = INSTAGRAM_GRAPH_VERSION;
    const now = Date.now();
    const futureTs = new Date(now + 120_000).toISOString();
    const pastTs = new Date(now - 600_000).toISOString();
    const { http } = fakeMeta({
      [`GET graph.facebook.com/${v}/17841401/media`]: () =>
        Response.json({
          data: [
            {
              id: "reel-new",
              media_type: "VIDEO",
              media_product_type: "REELS",
              caption: "Novo reel",
              permalink: "https://instagram.com/reel/new",
              thumbnail_url: "https://cdn.test/thumb.jpg",
              timestamp: futureTs,
            },
            {
              id: "reel-old",
              media_type: "VIDEO",
              media_product_type: "REELS",
              caption: "Antigo",
              timestamp: pastTs,
            },
          ],
        }),
      [`GET graph.facebook.com/${v}/reel-new/comments`]: () =>
        Response.json({
          data: [
            {
              id: "poll-c-missed",
              text: "Quero link",
              timestamp: futureTs,
              from: { id: "u-missed", username: "carla" },
            },
            {
              id: "poll-c-owner-replied",
              text: "Quero link",
              timestamp: futureTs,
              from: { id: "u-replied", username: "leo" },
              replies: { data: [{ from: { id: "17841401", username: "acme" } }] },
            },
          ],
        }),
      [`GET graph.facebook.com/${v}/ad-copy-77/comments`]: () =>
        Response.json({
          data: [
            {
              id: "poll-c-ad",
              text: "Link por favor",
              timestamp: futureTs,
              from: { id: "u-ad", username: "rafa" },
            },
          ],
        }),
    });
    f = await setup();
    const { deps, account } = await connectInstagram(f, http);

    const campaign = await createInstagramDmCampaign(f.db, f.owner.id, f.org.id, {
      accountId: account.id,
      name: "Next Reel Auto",
      pendingNextReel: true,
      keywords: ["link"],
      dmMessage: "Oi!",
    });

    const attachRes = await attachPendingNextReels({ db: f.db, connectors: deps });
    expect(attachRes.attachedCampaignIds).toEqual([campaign.id]);

    const [updatedCamp] = await f.db
      .select()
      .from(schema.instagramDmCampaigns)
      .where(eq(schema.instagramDmCampaigns.id, campaign.id));
    expect(updatedCamp?.postId).toBe("reel-new");
    expect(updatedCamp?.pendingNextReel).toBe(false);

    // Seed a stored webhook event indicating ad-copy-77 is a boosted version of reel-new
    await f.db.execute(
      sql`insert into instagram_webhook_events (org_id, account_id, instagram_id, kind, external_id, media_id, original_media_id, payload)
          values (${f.org.id}, ${account.id}, '17841401', 'comment', 'seed-ad-comment', 'ad-copy-77', 'reel-new', '{}'::jsonb)`,
    );

    const swept = await reconcileInstagramComments({ db: f.db, connectors: deps, lookbackHours: 72, maxPerSweep: 30 });
    expect(swept.errors).toEqual([]);
    expect(swept.enqueued).toBe(2);

    const queuedComments = await f.db
      .select({ payload: schema.outbox.payload })
      .from(schema.outbox)
      .where(eq(schema.outbox.kind, "instagram_dm.comment"));
    const commentIds = queuedComments.map((q) => (q.payload as { commentId: string }).commentId).sort();
    expect(commentIds).toEqual(["poll-c-ad", "poll-c-missed"]);
  });
});
