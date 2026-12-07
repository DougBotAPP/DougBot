import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { and, eq, isNull, schema, sql } from "@dougbot/db";
import {
  appsCatalog,
  type ConnectorDeps,
  completeOAuth,
  connectorListing,
  connectorMediaLinks,
  createFileArtifact,
  createNativeConnectorToolSource,
  decideApproval,
  handleInstagramWebhook,
  handleMetaCallback,
  INSTAGRAM_GRAPH_VERSION,
  parseInstagramWebhookEvents,
  purgeInstagramWebhookEvents,
  revokeConnection,
  startOAuth,
  type ToolContext,
} from "../src";
import { postDrafts } from "../src/post-drafts";
import { type Fixture, setup } from "./fixtures";
import { runContext } from "./mail-fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
  f = undefined as unknown as Fixture;
});

const SECRET = "fake-fixture-agentes-secret-0123456789";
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
          data: [
            { id: "17841401", username: "acme", name: "Acme", followers_count: 1200 },
            { id: "17841402", username: "acme_studio", name: "Acme Studio", followers_count: 350 },
          ],
        });
      case `POST graph.facebook.com/${v}/17841401/subscribed_apps`:
      case `POST graph.facebook.com/${v}/17841402/subscribed_apps`:
        return Response.json({ success: true });
      case `GET graph.facebook.com/${v}/17841401`:
        return Response.json({ id: "17841401", username: "acme", name: "Acme", followers_count: 1200 });
      case `GET graph.facebook.com/${v}/17841401/media`:
        return Response.json({ data: [{ id: "media-1", caption: "Drop", media_type: "IMAGE" }] });
      case `GET graph.facebook.com/${v}/17841401/insights`:
        return Response.json({ data: [{ name: "reach", values: [{ value: 500 }] }] });
      case `GET graph.facebook.com/${v}/media-1/insights`:
        return Response.json({ data: [{ name: "views", values: [{ value: 99 }] }] });
      case `GET graph.facebook.com/${v}/media-1/comments`:
        return Response.json({ data: [{ id: "comment-1", text: "LINK", from: { id: "igsid-9", username: "ana" } }] });
      case `GET graph.facebook.com/${v}/17841401/conversations`:
        return Response.json({ data: [{ id: "conv-1", updated_time: "2026-12-07T08:00:00Z" }] });
      case `GET graph.facebook.com/${v}/conv-1/messages`:
        return Response.json({ data: [{ id: "mid-1", message: "Oi!" }] });
      case `POST graph.facebook.com/${v}/17841401/media`:
        return Response.json({ id: "container-1" });
      case `POST graph.facebook.com/${v}/17841401/media_publish`:
        return Response.json({ id: "post-1" });
      case `GET graph.facebook.com/${v}/post-1`:
        return Response.json({ permalink: "https://www.instagram.com/p/post-1/" });
      case `POST graph.facebook.com/${v}/comment-1/replies`:
        return Response.json({ id: "reply-1" });
      case `DELETE graph.facebook.com/${v}/comment-1`:
        return Response.json({ success: true });
      case `POST graph.facebook.com/${v}/17841401/messages`:
        return Response.json({ recipient_id: "igsid-9", message_id: "mid-sent-1" });
    }
    return Response.json({ error: { message: `no fake for ${key}`, code: 100 } }, { status: 400 });
  }) as typeof fetch;
  return { http, calls };
}

const deps = (http: typeof fetch): ConnectorDeps => ({
  db: f.db,
  keyWrappers: [f.keyWrapper],
  publicUrl: "https://chat.example.com",
  oauthApps: { instagram: IG_APP },
  http,
  resolveHost: async () => ["93.184.216.34"],
});

async function world(http: typeof fetch, reachable = true) {
  f = await setup({
    toolSources: [
      {
        name: "native",
        tools: (ctx) =>
          createNativeConnectorToolSource({
            ...deps(http),
            artifacts: f.artifactDeps,
            media: connectorMediaLinks({
              secret: SECRET,
              publicUrl: reachable ? "https://chat.example.com" : "http://localhost:3000",
              resolveHost: async () => ["93.184.216.34"],
            }),
          }).tools(ctx),
      },
    ],
  });
  return runContext(f);
}

async function connectIg(http: typeof fetch) {
  const { authorizeUrl, state } = await startOAuth(deps(http), f.owner.id, f.org.id, "instagram");
  const { connection } = await completeOAuth(deps(http), { id: f.owner.id }, { state, code: "fake-code" });
  return { authorizeUrl: new URL(authorizeUrl), connection };
}

async function call(ctx: ToolContext, name: string, input: Record<string, unknown>) {
  const r = await f.tools?.invoke(ctx, { toolUseId: `tu_${Math.random()}`, name, input });
  if (!r) throw new Error("no answer");
  return r;
}

const result = async (ctx: ToolContext, name: string, input: Record<string, unknown>) => {
  const r = await call(ctx, name, input);
  if (r.type !== "result") throw new Error(`expected a result, got ${r.type}`);
  return r.output;
};

const picture = () =>
  createFileArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
    title: "reel-cover.png",
    name: "reel-cover.png",
    bytes: new Uint8Array([137, 80, 78, 71]),
    contentType: "image/png",
    channelId: f.general.id,
  });

test("catalog fallback: Composio wins when unconfigured; native catalog wins when configured", async () => {
  f = await setup();
  const fallback = connectorListing({ oauthApps: {} }).find((e) => e.id === "instagram");
  expect(fallback).toMatchObject({ kind: "remote_mcp", via: "composio" });

  const native = connectorListing({ oauthApps: { instagram: IG_APP } }).find((e) => e.id === "instagram");
  expect(native).toMatchObject({ kind: "catalog", available: true, oauthConfigured: true });
  expect(native?.via).toBeUndefined();

  const apps = await appsCatalog(f.db, f.org.id, { oauthApps: { instagram: IG_APP } }, null);
  const igApp = apps.find((a) => a.id === "instagram");
  expect(igApp).toMatchObject({ viaComposio: false, state: "not_connected" });
  expect(igApp?.can).toContain("Send direct messages");
});

test("Unified Login OAuth: config_id, debug_token expiry, multi-account sync, and webhook subscription", async () => {
  const m = fakeMeta();
  await world(m.http);
  const { authorizeUrl, connection } = await connectIg(m.http);
  expect(authorizeUrl.origin + authorizeUrl.pathname).toBe(
    `https://www.facebook.com/${INSTAGRAM_GRAPH_VERSION}/dialog/oauth`,
  );
  expect(authorizeUrl.searchParams.get("config_id")).toBe(IG_APP.configId);
  expect(authorizeUrl.searchParams.get("override_default_response_type")).toBe("true");
  expect(authorizeUrl.searchParams.get("prompt")).toBe("login");
  expect(authorizeUrl.searchParams.get("scope")).toBeNull();
  expect(authorizeUrl.searchParams.get("code_challenge")).toBeNull();

  expect(connection).toMatchObject({
    accountLabel: "@acme (+1)",
    accountId: "portfolio-user-1",
    tokenExpiresAt: null,
  });

  const accounts = await f.db
    .select()
    .from(schema.instagramAccounts)
    .where(and(eq(schema.instagramAccounts.orgId, f.org.id), isNull(schema.instagramAccounts.revokedAt)));
  expect(accounts).toHaveLength(2);
  expect(accounts.every((a) => a.webhookSubscribed && a.webhookError === null)).toBe(true);
});

test("completeOAuth: reads positive debug_token expiry, tolerates webhook subscription failure, and guards missing business_management", async () => {
  const futureExp = Math.floor(Date.now() / 1000) + 7 * 86_400;
  const v = INSTAGRAM_GRAPH_VERSION;
  const m = fakeMeta({
    [`GET graph.facebook.com/${v}/debug_token`]: () =>
      Response.json({ data: { is_valid: true, expires_at: futureExp } }),
    [`POST graph.facebook.com/${v}/17841402/subscribed_apps`]: () =>
      Response.json({ error: { message: "Webhook URL not verified yet", code: 100 } }, { status: 400 }),
  });
  await world(m.http);
  const { connection } = await connectIg(m.http);
  expect(connection.tokenExpiresAt).not.toBeNull();
  const [failedAcc] = await f.db
    .select()
    .from(schema.instagramAccounts)
    .where(eq(schema.instagramAccounts.instagramId, "17841402"));
  expect(failedAcc?.webhookSubscribed).toBe(false);
  expect(failedAcc?.webhookError).toContain("Webhook URL not verified");

  // Missing business_management -> empty assigned_instagram_accounts gives clear guidance.
  const emptyMeta = fakeMeta({
    [`GET graph.facebook.com/${v}/me/assigned_instagram_accounts`]: () => Response.json({ data: [] }),
  });
  const { state } = await startOAuth(deps(emptyMeta.http), f.owner.id, f.org.id, "instagram");
  await expect(completeOAuth(deps(emptyMeta.http), { id: f.owner.id }, { state, code: "c2" })).rejects.toThrow(
    "business_management",
  );
});

test("reconnect updates active instagram_accounts and revokes removed ones; disconnect revokes accounts", async () => {
  const v = INSTAGRAM_GRAPH_VERSION;
  let listMode: "two" | "one" = "two";
  const m = fakeMeta({
    [`GET graph.facebook.com/${v}/me/assigned_instagram_accounts`]: () =>
      Response.json({
        data:
          listMode === "two"
            ? [
                { id: "17841401", username: "acme", followers_count: 1200 },
                { id: "17841402", username: "acme_studio", followers_count: 350 },
              ]
            : [{ id: "17841401", username: "acme_renamed", followers_count: 1500 }],
      }),
  });
  await world(m.http);
  const first = await connectIg(m.http);
  const [beforeAcc] = await f.db
    .select()
    .from(schema.instagramAccounts)
    .where(and(eq(schema.instagramAccounts.orgId, f.org.id), eq(schema.instagramAccounts.instagramId, "17841401")));

  listMode = "one";
  const second = await connectIg(m.http);
  const all = await f.db.select().from(schema.instagramAccounts).where(eq(schema.instagramAccounts.orgId, f.org.id));
  const kept = all.find((a) => a.instagramId === "17841401");
  const removed = all.find((a) => a.instagramId === "17841402");
  expect(kept?.id).toBe(beforeAcc?.id);
  expect(kept?.connectionId).toBe(second.connection.id);
  expect(kept?.connectionId).not.toBe(first.connection.id);
  expect(kept?.username).toBe("acme_renamed");
  expect(kept?.revokedAt).toBeNull();
  expect(removed?.revokedAt).not.toBeNull();

  await revokeConnection(f.db, f.owner.id, f.org.id, second.connection.id);
  const activeAfter = await f.db
    .select()
    .from(schema.instagramAccounts)
    .where(and(eq(schema.instagramAccounts.orgId, f.org.id), isNull(schema.instagramAccounts.revokedAt)));
  expect(activeAfter).toHaveLength(0);
});

test("tools, multi-account disambiguation, draft cards, and postDrafts", async () => {
  const m = fakeMeta();
  const ctx = await world(m.http);
  const { connection } = await connectIg(m.http);

  const listed = await result(ctx, "instagram_list_accounts", {});
  expect(JSON.parse(listed.content)).toHaveLength(2);

  // Ambiguous without account when 2 are connected:
  const ambiguous = await result(ctx, "instagram_get_profile", {});
  expect(ambiguous).toMatchObject({ isError: true, data: { code: "connector.refused" } });

  const profile = await result(ctx, "instagram_get_profile", { account: "@acme" });
  expect(JSON.parse(profile.content).username).toBe("acme");

  const posts = await result(ctx, "instagram_get_my_posts", { account: "17841401" });
  expect(JSON.parse(posts.content)).toHaveLength(1);

  const accInsights = await result(ctx, "instagram_get_insights", { account: "acme" });
  expect(JSON.parse(accInsights.content)[0].name).toBe("reach");
  const mediaInsights = await result(ctx, "instagram_get_insights", { id: "media-1" });
  expect(JSON.parse(mediaInsights.content)[0].name).toBe("views");

  // External reads mark output/tool as external:
  const nativeTools = await createNativeConnectorToolSource(deps(m.http)).tools(ctx);
  const byName = new Map(nativeTools.map((t) => [t.name, t]));
  expect(byName.get("instagram_get_comments")?.external).toBe(true);
  expect(byName.get("instagram_list_conversations")?.external).toBe(true);
  expect(byName.get("instagram_read_messages")?.external).toBe(true);
  expect(byName.get("instagram_create_post")?.drafts).toBe(true);
  expect(byName.get("instagram_send_message")?.drafts).toBe(true);

  const comments = await result(ctx, "instagram_get_comments", { id: "media-1" });
  expect(comments.content).toContain('"text":"LINK"');

  const convs = await result(ctx, "instagram_list_conversations", { account: "acme" });
  expect(convs.content).toContain('"id":"conv-1"');

  const msgs = await result(ctx, "instagram_read_messages", { conversation_id: "conv-1" });
  expect(msgs.content).toContain('"message":"Oi!"');

  // Without conversation_id, reads stored webhook events:
  await handleInstagramWebhook(f.db, {
    object: "instagram",
    entry: [
      {
        id: "17841401",
        changes: [
          {
            field: "comments",
            value: { id: "c-stored", text: "QUERO", media: { id: "media-1" }, from: { id: "u-9", username: "bia" } },
          },
        ],
      },
    ],
  });
  const storedEvents = await result(ctx, "instagram_read_messages", { account: "acme" });
  expect(storedEvents.content).toContain('"external_id":"c-stored"');
  expect(storedEvents.content).toContain('"sender_username":"bia"');

  // Draft cards always return approval when invoked through gateway:
  const WHY = "The person asked to publish this post and reply via DM.";
  const file = await picture();
  const postApproval = await call(ctx, "instagram_create_post", {
    account: "acme",
    media: [file.id],
    caption: "Lançamento!",
    why: WHY,
  });
  expect(postApproval.type).toBe("approval");

  const dmApproval = await call(ctx, "instagram_send_message", {
    account: "acme",
    comment_id: "c-stored",
    text: "Te mandei o link!",
    why: WHY,
  });
  expect(dmApproval.type).toBe("approval");

  const replyApproval = await call(ctx, "instagram_create_comment_reply", {
    comment_id: "comment-1",
    message: "Enviado na DM!",
    why: WHY,
  });
  expect(replyApproval.type).toBe("approval");

  const delApproval = await call(ctx, "instagram_delete_comment", {
    comment_id: "comment-1",
    why: WHY,
  });
  expect(delApproval.type).toBe("approval");

  // Approve and execute draft cards through ToolGateway (with Drive artifacts + media links):
  if (postApproval.type !== "approval" || dmApproval.type !== "approval") throw new Error("expected approvals");
  const tools = f.tools;
  if (!tools) throw new Error("expected tool gateway");
  await decideApproval({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, postApproval.approval.id, {
    decision: "approve",
  });
  const [postRow] = await f.db.select().from(schema.approvals).where(eq(schema.approvals.id, postApproval.approval.id));
  if (!postRow) throw new Error("expected post approval row");
  const published = await tools.executeApproved(ctx, postRow);
  expect(published.content).toContain("https://www.instagram.com/p/post-1/");

  await decideApproval({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, dmApproval.approval.id, {
    decision: "approve",
  });
  const [dmRow] = await f.db.select().from(schema.approvals).where(eq(schema.approvals.id, dmApproval.approval.id));
  if (!dmRow) throw new Error("expected dm approval row");
  const dmSent = await tools.executeApproved(ctx, dmRow);
  expect(dmSent.content).toContain("Sent Private Reply from @acme");

  const directDmApproval = await call(ctx, "instagram_send_message", {
    account: "acme",
    to: "igsid-9",
    text: "Tudo certo!",
    why: WHY,
  });
  if (directDmApproval.type !== "approval") throw new Error("expected approval");
  await decideApproval({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, directDmApproval.approval.id, {
    decision: "approve",
  });
  const [directDmRow] = await f.db
    .select()
    .from(schema.approvals)
    .where(eq(schema.approvals.id, directDmApproval.approval.id));
  if (!directDmRow) throw new Error("expected direct dm approval row");
  const dmDirect = await tools.executeApproved(ctx, directDmRow);
  expect(dmDirect.content).toContain("Sent DM from @acme");

  const drafts = await postDrafts(f.db, [
    {
      id: crypto.randomUUID(),
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      runId: null,
      tool: "instagram_create_post",
      connectionId: connection.id,
      params: { media: [file.id], caption: "Lançamento!" },
      why: null,
      rememberAs: null,
      toolUseId: "tu-p",
      status: "pending",
      decidedBy: null,
      decidedAt: null,
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 3600_000),
      scope: "instagram:posts.write",
    } as never,
    {
      id: crypto.randomUUID(),
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      runId: null,
      tool: "instagram_send_message",
      connectionId: connection.id,
      params: { to: "igsid-9", text: "Oi!" },
      why: null,
      rememberAs: null,
      toolUseId: "tu-m",
      status: "pending",
      decidedBy: null,
      decidedAt: null,
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 3600_000),
      scope: "instagram:dm.write",
    } as never,
  ]);
  expect([...drafts.values()]).toEqual([
    { network: "instagram", kind: "post", account: "@acme (+1)", to: null, text: "Lançamento!", media: 1, link: null },
    { network: "instagram", kind: "message", account: "@acme (+1)", to: "igsid-9", text: "Oi!", media: 0, link: null },
  ]);
});

test("Meta deauthorize callback revokes Instagram connection and accounts by portfolio id or instagramId", async () => {
  const m = fakeMeta();
  await world(m.http);
  const { connection } = await connectIg(m.http);

  const payload = Buffer.from(JSON.stringify({ user_id: "17841401", algorithm: "HMAC-SHA256" })).toString("base64url");
  const signed = `${createHmac("sha256", IG_APP.clientSecret).update(payload).digest("base64url")}.${payload}`;
  const res = await handleMetaCallback(deps(m.http), signed);
  expect(res.removed).toBe(1);

  const [connRow] = await f.db
    .select()
    .from(schema.connectorConnections)
    .where(eq(schema.connectorConnections.id, connection.id));
  expect(connRow?.revokedAt).not.toBeNull();
  const activeAccounts = await f.db
    .select()
    .from(schema.instagramAccounts)
    .where(and(eq(schema.instagramAccounts.orgId, f.org.id), isNull(schema.instagramAccounts.revokedAt)));
  expect(activeAccounts).toHaveLength(0);
});

test("webhook parser, deduplication, and purgeInstagramWebhookEvents", async () => {
  const m = fakeMeta();
  await world(m.http);
  await connectIg(m.http);

  const rawPayload = {
    object: "instagram",
    entry: [
      {
        id: "17841401",
        changes: [
          // Self-comment skipped
          { field: "comments", value: { id: "c-self", text: "hi", media: { id: "m-1" }, from: { id: "17841401" } } },
          // Boosted ad post comment keeps original_media_id
          {
            field: "comments",
            value: {
              id: "c-boost",
              text: "PRECO",
              media: { id: "ad-m-1", original_media_id: "org-m-1" },
              from: { id: "igsid-2", username: "carlos" },
            },
          },
        ],
        messaging: [
          // Echo / deleted / unsupported skipped
          {
            sender: { id: "igsid-2" },
            recipient: { id: "17841401" },
            message: { mid: "m-echo", text: "x", is_echo: true },
          },
          {
            sender: { id: "igsid-2" },
            recipient: { id: "17841401" },
            message: { mid: "m-del", text: "x", is_deleted: true },
          },
          {
            sender: { id: "igsid-2" },
            recipient: { id: "17841401" },
            message: { mid: "m-unsup", is_unsupported: true },
          },
          { sender: { id: "igsid-2" }, recipient: { id: "17841401" }, message: { mid: "m-dm-1", text: "QUERO" } },
          { sender: { id: "igsid-2" }, recipient: { id: "17841401" }, postback: { mid: "pb-1", payload: "reveal:1" } },
          { sender: { id: "igsid-2" }, recipient: { id: "17841401" }, read: { watermark: 1733558400 } },
        ],
      },
    ],
  };

  const parsed = parseInstagramWebhookEvents(rawPayload);
  expect(parsed).toHaveLength(4);
  expect(parsed[0]).toMatchObject({
    kind: "comment",
    externalId: "c-boost",
    mediaId: "ad-m-1",
    originalMediaId: "org-m-1",
    senderUsername: "carlos",
  });
  expect(parsed.map((p) => p.kind)).toEqual(["comment", "message", "postback", "read"]);

  const first = await handleInstagramWebhook(f.db, rawPayload);
  expect(first).toEqual({ matchedAccounts: 1, received: 4, stored: 4, enqueued: 3 });

  // Dedupe on retry
  const retry = await handleInstagramWebhook(f.db, rawPayload);
  expect(retry).toEqual({ matchedAccounts: 1, received: 4, stored: 0, enqueued: 0 });

  // Unmatched account succeeds cleanly
  const unknown = await handleInstagramWebhook(f.db, {
    object: "instagram",
    entry: [
      {
        id: "999999",
        changes: [{ field: "comments", value: { id: "c-x", media: { id: "m-x" }, from: { id: "u-x" } } }],
      },
    ],
  });
  expect(unknown).toEqual({ matchedAccounts: 0, received: 1, stored: 0, enqueued: 0 });

  // Purge old events
  await f.db.execute(
    sql`update instagram_webhook_events set received_at = now() - interval '31 days' where external_id = 'c-boost'`,
  );
  await purgeInstagramWebhookEvents(f.db);
  const remaining = await f.db.select().from(schema.instagramWebhookEvents);
  expect(remaining).toHaveLength(3);
});
