import { and, type Database, desc, type Executor, eq, isNull, lt, schema, sql } from "@dougbot/db";
import type { ConnectionSecret } from "../connections";
import { graphFetch } from "./meta";
import {
  json,
  type NativeApp,
  type NativeCall,
  NativeError,
  type NativeService,
  type NativeToken,
  type NativeTool,
  pageSize,
  str,
} from "./types";

/**
 * Native Instagram Business / Creator connector via Meta Unified Login
 * (`docs/adr/doug-0146-native-instagram-and-dm-automation.md`).
 *
 * Uses Facebook Login for Business (`config_id`) with `business_management` so one login grants one or more
 * Instagram professional accounts (`GET /me/assigned_instagram_accounts`), synced into `instagram_accounts` and
 * auto-subscribed to Meta webhooks (`comments`, `messages`).
 */

const { connectorConnections, instagramAccounts, instagramWebhookEvents } = schema;

export const INSTAGRAM_GRAPH_VERSION = "v25.0";
const GRAPH_ORIGIN = "https://graph.facebook.com";
const API = `${GRAPH_ORIGIN}/${INSTAGRAM_GRAPH_VERSION}`;
/** Meta asks apps to identify themselves in API calls. */
const USER_AGENT = "dougbot-agent";
/** Keep deduplicated webhook events for 30 days. */
export const INSTAGRAM_WEBHOOK_KEEP_DAYS = 30;
const CAROUSEL_MIN = 2;
const CAROUSEL_MAX = 10;
const COMMENT_MAX = 300;
const DM_TEXT_MAX = 1000;
const BUTTON_TITLE_MAX = 20;
const THROTTLED = new Set([4, 17, 32, 368, 613]);

export class InstagramGraphError extends NativeError {
  constructor(
    code: NativeError["code"],
    message: string,
    readonly metaCode?: number,
    readonly metaSubcode?: number,
    retryAt?: Date,
  ) {
    super(code, message, retryAt);
    this.name = "InstagramGraphError";
  }
}

interface GraphErrorBody {
  error?: {
    message?: string;
    code?: number;
    error_subcode?: number;
    error_user_msg?: string;
  };
}

export interface AssignedInstagramAccount {
  id: string;
  username: string;
  name?: string;
  profile_picture_url?: string;
  followers_count?: number;
}

export type InstagramAccountRow = typeof instagramAccounts.$inferSelect;

export type InstagramButton =
  | { type: "postback"; title: string; payload: string }
  | { type: "web_url"; title: string; url: string };

export interface InstagramMediaSummary {
  id: string;
  caption?: string;
  mediaType?: string;
  mediaProductType?: string;
  permalink?: string;
  thumbnailUrl?: string;
  mediaUrl?: string;
  timestamp?: string;
  commentsCount?: number;
  likeCount?: number;
}

export interface InstagramCommentReplySummary {
  from?: { id?: string; username?: string };
  username?: string;
}

export interface InstagramCommentSummary {
  id: string;
  text?: string;
  timestamp?: string;
  from?: { id?: string; username?: string };
  replies?: InstagramCommentReplySummary[];
}

const tokenOf = (secret: ConnectionSecret) => {
  if (!secret.accessToken) {
    throw new NativeError("connector.needs_reconnect", "The Instagram sign-in is missing: reconnect it.");
  }
  return secret.accessToken;
};

function regainMinutes(headers: Headers): number | null {
  for (const name of ["x-business-use-case-usage", "x-ad-account-usage", "x-app-usage"]) {
    const raw = headers.get(name);
    if (!raw) continue;
    const found = /"estimated_time_to_regain_access"\s*:\s*(\d+)/.exec(raw);
    if (found) return Number(found[1]);
  }
  return null;
}

function buildQuery(params: Record<string, string | undefined> = {}) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (typeof v === "string") q.set(k, v);
  }
  return q;
}

/**
 * Performs a Graph API request against `graph.facebook.com`, mapping Meta errors (including `code` and
 * `error_subcode`) into `InstagramGraphError` so both agent tools and DM automation handle refusals cleanly.
 */
export async function instagramGraphCall<T>(
  http: typeof fetch,
  accessToken: string,
  method: "GET" | "POST" | "DELETE",
  pathOrUrl: string,
  options: {
    query?: Record<string, string | undefined>;
    jsonBody?: Record<string, unknown>;
    formBody?: Record<string, string | undefined>;
    writes?: boolean;
  } = {},
): Promise<T> {
  const writes = options.writes === true;
  const query = buildQuery(options.query);
  let url: string;
  if (pathOrUrl.startsWith("https://")) {
    const parsed = new URL(pathOrUrl);
    if (parsed.origin !== GRAPH_ORIGIN) {
      throw new NativeError("connector.refused", "Unexpected pagination host from Meta.");
    }
    url = parsed.toString();
  } else {
    url = `${API}${pathOrUrl}${query.size ? `?${query}` : ""}`;
  }

  const headers: Record<string, string> = {
    authorization: `Bearer ${accessToken}`,
    "user-agent": USER_AGENT,
  };
  let body: string | undefined;
  if (method !== "GET") {
    if (options.jsonBody !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(options.jsonBody);
    } else if (options.formBody !== undefined) {
      headers["content-type"] = "application/x-www-form-urlencoded";
      body = buildQuery(options.formBody).toString();
    }
  }

  const res = await graphFetch(http, url, { method, headers, ...(body ? { body } : {}) }, "Instagram", writes);
  const parsed = (await res.json().catch(() => ({}))) as GraphErrorBody & T;
  if (res.ok && !parsed.error) return parsed;

  const e = parsed.error ?? {};
  const code = e.code ?? 0;
  const subcode = e.error_subcode;
  const said = (e.error_user_msg ?? e.message ?? `HTTP ${res.status}`).slice(0, 300);

  if (code === 190 || res.status === 401) {
    throw new InstagramGraphError(
      "connector.needs_reconnect",
      "Instagram refused the sign-in (it ended or was removed on Meta's side): someone who manages connectors reconnects it.",
      code,
      subcode,
    );
  }
  if (THROTTLED.has(code) || (code >= 80000 && code <= 80014) || res.status === 429) {
    const minutes = regainMinutes(res.headers) ?? 60;
    const at = new Date(Date.now() + Math.max(minutes, 1) * 60_000);
    throw new InstagramGraphError(
      "connector.rate_limited",
      `Instagram takes no more calls from this account until ${at.toISOString().slice(11, 16)} UTC. Nothing was ${writes ? "changed" : "read"}.`,
      code,
      subcode,
      at,
    );
  }
  if (code === 10 || (code >= 200 && code < 300)) {
    throw new InstagramGraphError(
      "connector.refused",
      `Instagram refused it for lack of a permission: "${said}". Until Meta approves this server's app for it (App Review), it can't be done here. Whoever runs this server follows docs/social-apps-checklist.md.`,
      code,
      subcode,
    );
  }
  if (res.status >= 500) {
    throw new InstagramGraphError(
      "connector.failed",
      "Instagram is busy right now. Try again in a minute.",
      code,
      subcode,
    );
  }
  throw new InstagramGraphError("connector.refused", `Instagram refused it: "${said}"`, code, subcode);
}

/**
 * Lists the Instagram professional accounts assigned to a Unified Login system-user token. Follows up to 10 pages.
 */
export async function fetchAssignedInstagramAccounts(
  accessToken: string,
  http: typeof fetch,
): Promise<AssignedInstagramAccount[]> {
  const accounts: AssignedInstagramAccount[] = [];
  let nextUrl: string | null = null;
  for (let page = 0; page < 10; page++) {
    const res: { data?: AssignedInstagramAccount[]; paging?: { next?: string } } = await instagramGraphCall<{
      data?: AssignedInstagramAccount[];
      paging?: { next?: string };
    }>(
      http,
      accessToken,
      "GET",
      nextUrl ?? "/me/assigned_instagram_accounts",
      nextUrl ? {} : { query: { fields: "id,username,name,profile_picture_url,followers_count", limit: "50" } },
    );
    for (const item of res.data ?? []) {
      if (item?.id) accounts.push({ ...item, username: item.username || item.id });
    }
    nextUrl = res.paging?.next ?? null;
    if (!nextUrl) break;
  }
  return accounts;
}

/**
 * Reads `/debug_token` to discover whether a Unified Login token expires or lives forever (`expires_at === 0`).
 * Best-effort: falls back to `fallbackExpiresIn` if `/debug_token` fails.
 */
export async function debugInstagramTokenExpiry(
  accessToken: string,
  app: NativeApp,
  http: typeof fetch,
  fallbackExpiresIn?: number,
): Promise<{ expiresIn?: number }> {
  try {
    const res = await instagramGraphCall<{ data?: { expires_at?: number } }>(
      http,
      `${app.clientId}|${app.clientSecret}`,
      "GET",
      "/debug_token",
      { query: { input_token: accessToken } },
    );
    const expiresAt = res.data?.expires_at;
    if (expiresAt === 0) return {};
    if (typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt > 0) {
      const remaining = Math.floor(expiresAt - Date.now() / 1000);
      if (remaining > 0) return { expiresIn: remaining };
    }
    return {};
  } catch {
    return fallbackExpiresIn ? { expiresIn: fallbackExpiresIn } : {};
  }
}

/** Enables webhook delivery on an Instagram professional account (`POST /{igId}/subscribed_apps`). */
export async function subscribeInstagramWebhooks(
  instagramId: string,
  accessToken: string,
  http: typeof fetch,
  fields: string[] = ["comments", "messages"],
): Promise<{ success?: boolean }> {
  return instagramGraphCall<{ success?: boolean }>(http, accessToken, "POST", `/${instagramId}/subscribed_apps`, {
    jsonBody: { subscribed_fields: fields },
    writes: true,
  });
}

/** Sends a one-time Private Reply DM linked to a public comment (`recipient: { comment_id }`). */
export async function sendInstagramPrivateReply(
  instagramId: string,
  commentId: string,
  text: string,
  accessToken: string,
  http: typeof fetch,
): Promise<{ recipient_id?: string; message_id?: string }> {
  return instagramGraphCall(http, accessToken, "POST", `/${instagramId}/messages`, {
    jsonBody: { recipient: { comment_id: commentId }, message: { text } },
    writes: true,
  });
}

/** Sends a standard text DM inside an active messaging window (`recipient: { id }`). */
export async function sendInstagramDirectMessage(
  instagramId: string,
  recipientId: string,
  text: string,
  accessToken: string,
  http: typeof fetch,
): Promise<{ recipient_id?: string; message_id?: string }> {
  return instagramGraphCall(http, accessToken, "POST", `/${instagramId}/messages`, {
    jsonBody: { recipient: { id: recipientId }, message: { text } },
    writes: true,
  });
}

/** Sends an Instagram button template (`postback` or `web_url` buttons) to a commenter or DM recipient. */
export async function sendInstagramButtonTemplate(
  instagramId: string,
  recipient: { comment_id: string } | { id: string },
  text: string,
  buttons: InstagramButton[],
  accessToken: string,
  http: typeof fetch,
): Promise<{ recipient_id?: string; message_id?: string }> {
  const formatted = buttons
    .slice(0, 3)
    .map((b) =>
      b.type === "postback"
        ? { type: "postback", title: b.title.slice(0, BUTTON_TITLE_MAX), payload: b.payload }
        : { type: "web_url", title: b.title.slice(0, BUTTON_TITLE_MAX), url: b.url },
    );
  return instagramGraphCall(http, accessToken, "POST", `/${instagramId}/messages`, {
    jsonBody: {
      recipient,
      message: {
        attachment: {
          type: "template",
          payload: {
            template_type: "button",
            text,
            buttons: formatted,
          },
        },
      },
    },
    writes: true,
  });
}

/**
 * Checks whether an Instagram user (`recipientId` IGSID) follows the business account.
 * Returns `null` when Meta omits the field or errors so follow-gate policies can decide safely.
 */
export async function getInstagramUserFollowStatus(
  recipientId: string,
  accessToken: string,
  http: typeof fetch,
): Promise<boolean | null> {
  try {
    const res = await instagramGraphCall<{ is_user_follow_business?: unknown }>(
      http,
      accessToken,
      "GET",
      `/${recipientId}`,
      {
        query: { fields: "is_user_follow_business" },
      },
    );
    return typeof res.is_user_follow_business === "boolean" ? res.is_user_follow_business : null;
  } catch {
    return null;
  }
}

/** Posts a public reply under an Instagram comment (`POST /{commentId}/replies`). */
export async function replyToInstagramComment(
  commentId: string,
  message: string,
  accessToken: string,
  http: typeof fetch,
): Promise<{ id?: string }> {
  return instagramGraphCall<{ id?: string }>(http, accessToken, "POST", `/${commentId}/replies`, {
    formBody: { message },
    writes: true,
  });
}

interface RawMediaItem {
  id?: string;
  caption?: string;
  media_type?: string;
  media_product_type?: string;
  permalink?: string;
  thumbnail_url?: string;
  media_url?: string;
  timestamp?: string;
  comments_count?: number;
  like_count?: number;
}

/** Lists recent posts and reels on a professional Instagram account (`GET /{igId}/media`). */
export async function listInstagramMedia(
  instagramId: string,
  accessToken: string,
  http: typeof fetch,
  limit = 25,
): Promise<InstagramMediaSummary[]> {
  const clamped = Math.min(Math.max(Math.trunc(limit), 1), 50);
  const res = await instagramGraphCall<{ data?: RawMediaItem[] }>(http, accessToken, "GET", `/${instagramId}/media`, {
    query: {
      fields:
        "id,caption,media_type,media_product_type,permalink,thumbnail_url,media_url,timestamp,comments_count,like_count",
      limit: String(clamped),
    },
  });
  const items: InstagramMediaSummary[] = [];
  for (const item of res.data ?? []) {
    if (!item?.id) continue;
    items.push({
      id: item.id,
      ...(item.caption !== undefined ? { caption: item.caption } : {}),
      ...(item.media_type !== undefined ? { mediaType: item.media_type } : {}),
      ...(item.media_product_type !== undefined ? { mediaProductType: item.media_product_type } : {}),
      ...(item.permalink !== undefined ? { permalink: item.permalink } : {}),
      ...(item.thumbnail_url !== undefined ? { thumbnailUrl: item.thumbnail_url } : {}),
      ...(item.media_url !== undefined ? { mediaUrl: item.media_url } : {}),
      ...(item.timestamp !== undefined ? { timestamp: item.timestamp } : {}),
      ...(typeof item.comments_count === "number" ? { commentsCount: item.comments_count } : {}),
      ...(typeof item.like_count === "number" ? { likeCount: item.like_count } : {}),
    });
  }
  return items;
}

interface RawCommentReply {
  from?: { id?: string; username?: string };
  username?: string;
}

interface RawCommentItem {
  id?: string;
  text?: string;
  timestamp?: string;
  from?: { id?: string; username?: string };
  username?: string;
  replies?: { data?: RawCommentReply[] };
}

/**
 * Fetches recent comments (and their replies) for a post/reel (`GET /{mediaId}/comments`),
 * paginating newest-first and stopping early once comments fall before `sinceMs`.
 */
export async function listInstagramMediaComments(
  mediaId: string,
  accessToken: string,
  http: typeof fetch,
  options: { sinceMs?: number; limit?: number; maxPages?: number } = {},
): Promise<InstagramCommentSummary[]> {
  const pageLimit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 100);
  const maxPages = Math.min(Math.max(Math.trunc(options.maxPages ?? 5), 1), 20);
  const comments: InstagramCommentSummary[] = [];
  let nextUrl: string | null = null;

  for (let page = 0; page < maxPages; page++) {
    const res: { data?: RawCommentItem[]; paging?: { next?: string } } = await instagramGraphCall<{
      data?: RawCommentItem[];
      paging?: { next?: string };
    }>(
      http,
      accessToken,
      "GET",
      nextUrl ?? `/${mediaId}/comments`,
      nextUrl
        ? {}
        : {
            query: {
              fields: "id,text,timestamp,from{id,username},username,replies{from{id,username},username}",
              limit: String(pageLimit),
            },
          },
    );

    const rows = res.data ?? [];
    let passedCutoff = false;
    for (const c of rows) {
      if (!c?.id) continue;
      if (options.sinceMs !== undefined && c.timestamp) {
        const ts = Date.parse(c.timestamp);
        if (Number.isFinite(ts) && ts < options.sinceMs) {
          passedCutoff = true;
          continue;
        }
      }
      const fromId = c.from?.id ? str(c.from.id) : undefined;
      const fromUser = c.from?.username ?? c.username;
      const replies: InstagramCommentReplySummary[] = (c.replies?.data ?? []).map((r) => ({
        from:
          r.from?.id || r.from?.username || r.username
            ? {
                ...(r.from?.id ? { id: str(r.from.id) } : {}),
                ...(r.from?.username || r.username ? { username: r.from?.username ?? r.username } : {}),
              }
            : undefined,
        ...(r.username ? { username: r.username } : {}),
      }));
      comments.push({
        id: str(c.id),
        ...(typeof c.text === "string" ? { text: c.text } : {}),
        ...(typeof c.timestamp === "string" ? { timestamp: c.timestamp } : {}),
        ...(fromId || fromUser
          ? { from: { ...(fromId ? { id: fromId } : {}), ...(fromUser ? { username: fromUser } : {}) } }
          : {}),
        ...(replies.length > 0 ? { replies } : {}),
      });
    }

    nextUrl = passedCutoff ? null : (res.paging?.next ?? null);
    if (!nextUrl) break;
  }

  return comments;
}

/**
 * Best-effort lookup of a DM recipient's `@username` or display name by IGSID (`GET /{recipientId}`).
 * Returns `null` when unavailable so DM personalization degrades gracefully.
 */
export async function resolveInstagramUserName(
  recipientId: string,
  accessToken: string,
  http: typeof fetch,
): Promise<string | null> {
  try {
    const res = await instagramGraphCall<{ username?: unknown; name?: unknown }>(
      http,
      accessToken,
      "GET",
      `/${recipientId}`,
      { query: { fields: "username,name" } },
    );
    const username = typeof res.username === "string" ? res.username.trim() : "";
    if (username) return username;
    const name = typeof res.name === "string" ? res.name.trim() : "";
    return name || null;
  } catch {
    return null;
  }
}

/**
 * Syncs assigned Instagram accounts for a connected Unified Login connection into `instagram_accounts`,
 * soft-revoking accounts that were removed in Meta's asset picker, and best-effort subscribes each to webhooks.
 */
export async function syncInstagramAccounts(
  db: Database,
  connection: { id: string; orgId: string },
  secret: ConnectionSecret,
  http: typeof fetch = fetch,
): Promise<InstagramAccountRow[]> {
  const token = tokenOf(secret);
  const assigned = await fetchAssignedInstagramAccounts(token, http);
  const now = new Date();
  const seenIds = new Set(assigned.map((a) => a.id));

  const synced = await db.transaction(async (tx) => {
    const existing = await tx
      .select({
        account: instagramAccounts,
        connectionRevokedAt: connectorConnections.revokedAt,
      })
      .from(instagramAccounts)
      .leftJoin(connectorConnections, eq(instagramAccounts.connectionId, connectorConnections.id))
      .where(and(eq(instagramAccounts.orgId, connection.orgId), isNull(instagramAccounts.revokedAt)));
    const byIgId = new Map(existing.map((r) => [r.account.instagramId, r.account]));
    const kept: InstagramAccountRow[] = [];

    for (const acc of assigned) {
      const current = byIgId.get(acc.id);
      if (current) {
        const [updated] = await tx
          .update(instagramAccounts)
          .set({
            connectionId: connection.id,
            username: acc.username,
            name: acc.name ?? null,
            profilePictureUrl: acc.profile_picture_url ?? null,
            followersCount: typeof acc.followers_count === "number" ? acc.followers_count : null,
            updatedAt: now,
          })
          .where(eq(instagramAccounts.id, current.id))
          .returning();
        if (updated) kept.push(updated);
      } else {
        const [inserted] = await tx
          .insert(instagramAccounts)
          .values({
            orgId: connection.orgId,
            connectionId: connection.id,
            instagramId: acc.id,
            username: acc.username,
            name: acc.name ?? null,
            profilePictureUrl: acc.profile_picture_url ?? null,
            followersCount: typeof acc.followers_count === "number" ? acc.followers_count : null,
          })
          .returning();
        if (inserted) kept.push(inserted);
      }
    }

    for (const { account: row, connectionRevokedAt } of existing) {
      const ownedOrReplaced = row.connectionId === connection.id || connectionRevokedAt !== null;
      if (ownedOrReplaced && !seenIds.has(row.instagramId)) {
        await tx
          .update(instagramAccounts)
          .set({ revokedAt: now, updatedAt: now })
          .where(eq(instagramAccounts.id, row.id));
      }
    }

    return kept;
  });

  const out: InstagramAccountRow[] = [];
  for (const row of synced) {
    let webhookSubscribed = false;
    let webhookError: string | null = null;
    try {
      const sub = await subscribeInstagramWebhooks(row.instagramId, token, http);
      webhookSubscribed = sub.success !== false;
    } catch (error) {
      webhookError = (error instanceof Error ? error.message : String(error)).slice(0, 300);
    }
    const [updated] = await db
      .update(instagramAccounts)
      .set({ webhookSubscribed, webhookError, updatedAt: new Date() })
      .where(eq(instagramAccounts.id, row.id))
      .returning();
    out.push(updated ?? { ...row, webhookSubscribed, webhookError });
  }
  return out;
}

/** Soft-revokes active `instagram_accounts` rows belonging to a disconnected or replaced connection. */
export async function revokeInstagramAccountsForConnection(db: Executor, connectionId: string, now = new Date()) {
  await db
    .update(instagramAccounts)
    .set({ revokedAt: now, updatedAt: now })
    .where(and(eq(instagramAccounts.connectionId, connectionId), isNull(instagramAccounts.revokedAt)));
}

/** Drops deduplicated Instagram webhook events older than `INSTAGRAM_WEBHOOK_KEEP_DAYS`. */
export async function purgeInstagramWebhookEvents(db: Database, keepDays = INSTAGRAM_WEBHOOK_KEEP_DAYS) {
  await db
    .delete(instagramWebhookEvents)
    .where(lt(instagramWebhookEvents.receivedAt, sql`now() - ${`${keepDays} days`}::interval`));
}

// ── Native tools ─────────────────────────────────────────────────────────────

const accountInput = {
  type: "string",
  description:
    "Instagram @username or numeric instagram_id (from list_accounts). Optional when only one account is connected.",
} as const;
const idInput = {
  type: "string",
  pattern: "^[0-9]{1,40}$",
  description: "Numeric Meta Graph ID.",
} as const;
const limitInput = {
  type: "integer",
  minimum: 1,
  maximum: 50,
  description: "How many items to return (default 10).",
} as const;

async function resolveAccount(
  call: NativeCall,
  requested?: unknown,
): Promise<{ id?: string; instagramId: string; username: string }> {
  const rows = await call.db
    .select()
    .from(instagramAccounts)
    .where(
      and(
        eq(instagramAccounts.orgId, call.connection.orgId),
        eq(instagramAccounts.connectionId, call.connection.id),
        isNull(instagramAccounts.revokedAt),
      ),
    );

  const wanted = str(requested).trim().replace(/^@/, "");
  if (wanted) {
    const match = rows.find((r) => r.instagramId === wanted || r.username.toLowerCase() === wanted.toLowerCase());
    if (!match) {
      throw new NativeError(
        "connector.refused",
        `Instagram account "${wanted}" was not found. Call list_accounts to see connected accounts.`,
      );
    }
    return match;
  }
  if (rows.length === 1 && rows[0]) return rows[0];
  if (rows.length > 1) {
    const handles = rows.map((r) => `@${r.username}`).join(", ");
    throw new NativeError(
      "connector.refused",
      `Multiple Instagram accounts are connected (${handles}). Pass account (from list_accounts).`,
    );
  }
  const assigned = await fetchAssignedInstagramAccounts(tokenOf(call.secret), call.http);
  if (assigned.length === 1 && assigned[0]) {
    return { instagramId: assigned[0].id, username: assigned[0].username };
  }
  if (assigned.length > 1) {
    const handles = assigned.map((a) => `@${a.username}`).join(", ");
    throw new NativeError(
      "connector.refused",
      `Multiple Instagram accounts are connected (${handles}). Pass account (from list_accounts).`,
    );
  }
  throw new NativeError("connector.needs_reconnect", "No Instagram account is connected here: reconnect Instagram.");
}

async function waitContainer(call: NativeCall, containerId: string, token: string) {
  for (let tries = 0; tries < 20; tries++) {
    const state = await instagramGraphCall<{ status_code?: string; status?: string }>(
      call.http,
      token,
      "GET",
      `/${containerId}`,
      { query: { fields: "status_code,status" } },
    );
    const status = state.status_code ?? state.status;
    if (status === "FINISHED" || !status) return;
    if (status === "ERROR" || status === "EXPIRED") {
      throw new NativeError("connector.refused", `Instagram couldn't process the media (${status}).`);
    }
    if (tries >= 19) {
      throw new NativeError("connector.failed", "Instagram is still processing the media: try publishing again soon.");
    }
    await Bun.sleep(3000);
  }
}

async function mediaUrlFor(call: NativeCall, fileId: string) {
  const file = await call.file(fileId);
  const kind = file.contentType.startsWith("video/")
    ? ("VIDEO" as const)
    : file.contentType.startsWith("image/")
      ? ("IMAGE" as const)
      : null;
  if (!kind) {
    throw new NativeError("connector.refused", `${file.name} isn't a picture or a video: Instagram takes only those.`);
  }
  const link = await call.mediaLink?.(fileId);
  if (!link) {
    throw new NativeError(
      "connector.refused",
      "Instagram fetches pictures and videos from a link, and the internet can't reach this server: the server's owner must put it on a public address.",
    );
  }
  return { kind, link };
}

const tools: Record<string, NativeTool> = {
  list_accounts: {
    description: "List the Instagram Business or Creator accounts connected to this workspace.",
    input: { properties: {} },
    async run(_input, call) {
      const rows = await call.db
        .select({
          instagram_id: instagramAccounts.instagramId,
          username: instagramAccounts.username,
          name: instagramAccounts.name,
          followers_count: instagramAccounts.followersCount,
          webhook_subscribed: instagramAccounts.webhookSubscribed,
          webhook_error: instagramAccounts.webhookError,
        })
        .from(instagramAccounts)
        .where(
          and(
            eq(instagramAccounts.orgId, call.connection.orgId),
            eq(instagramAccounts.connectionId, call.connection.id),
            isNull(instagramAccounts.revokedAt),
          ),
        );
      return json(rows);
    },
  },
  get_profile: {
    description: "Read an Instagram professional account's profile, bio, follower count and media count.",
    input: { properties: { account: accountInput } },
    async run(input, call) {
      const acc = await resolveAccount(call, input.account);
      const data = await instagramGraphCall(call.http, tokenOf(call.secret), "GET", `/${acc.instagramId}`, {
        query: { fields: "id,username,name,biography,followers_count,follows_count,media_count,profile_picture_url" },
      });
      return json(data);
    },
  },
  get_my_posts: {
    description: "List the Instagram account's recent posts and reels with captions, links and counts.",
    input: { properties: { account: accountInput, limit: limitInput } },
    async run(input, call) {
      const acc = await resolveAccount(call, input.account);
      const page = await instagramGraphCall<{ data?: unknown[] }>(
        call.http,
        tokenOf(call.secret),
        "GET",
        `/${acc.instagramId}/media`,
        {
          query: {
            fields: "id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count",
            limit: String(pageSize(input.limit)),
          },
        },
      );
      return json(page.data ?? []);
    },
  },
  get_insights: {
    description: "Read insights for one post/reel (by id) or for the Instagram account itself (omit id).",
    input: {
      properties: {
        id: { ...idInput, description: "Optional media id. Omit for account-level insights." },
        account: accountInput,
      },
    },
    async run(input, call) {
      const id = str(input.id).trim();
      if (id) {
        const page = await instagramGraphCall<{ data?: unknown[] }>(
          call.http,
          tokenOf(call.secret),
          "GET",
          `/${id}/insights`,
          { query: { metric: "views,reach,likes,comments,saved,shares,total_interactions" } },
        );
        return json(page.data ?? []);
      }
      const acc = await resolveAccount(call, input.account);
      const page = await instagramGraphCall<{ data?: unknown[] }>(
        call.http,
        tokenOf(call.secret),
        "GET",
        `/${acc.instagramId}/insights`,
        { query: { metric: "reach,profile_views,accounts_engaged", period: "day" } },
      );
      return json(page.data ?? []);
    },
  },
  get_comments: {
    description: "Read comments and their replies on an Instagram post or reel.",
    input: { properties: { id: { ...idInput, description: "The media id." }, limit: limitInput }, required: ["id"] },
    external: true,
    async run(input, call) {
      const page = await instagramGraphCall<{ data?: unknown[] }>(
        call.http,
        tokenOf(call.secret),
        "GET",
        `/${str(input.id).trim()}/comments`,
        {
          query: {
            fields: "id,text,username,timestamp,like_count,from{id,username},replies{id,text,username,timestamp}",
            limit: String(pageSize(input.limit)),
          },
        },
      );
      return json(page.data ?? []);
    },
  },
  list_conversations: {
    description: "List Instagram DM conversations for the connected account.",
    input: { properties: { account: accountInput, limit: limitInput } },
    external: true,
    async run(input, call) {
      const acc = await resolveAccount(call, input.account);
      const page = await instagramGraphCall<{ data?: unknown[] }>(
        call.http,
        tokenOf(call.secret),
        "GET",
        `/${acc.instagramId}/conversations`,
        {
          query: {
            platform: "instagram",
            fields: "id,updated_time,participants",
            limit: String(pageSize(input.limit)),
          },
        },
      );
      return json(page.data ?? []);
    },
  },
  read_messages: {
    description:
      "Read messages in one Instagram DM conversation (by conversation_id), or recent incoming webhook events (comments, DMs, button taps) when conversation_id is omitted.",
    input: {
      properties: {
        conversation_id: { type: "string", minLength: 1, description: "Conversation id from list_conversations." },
        account: accountInput,
        limit: limitInput,
      },
    },
    external: true,
    async run(input, call) {
      const convId = str(input.conversation_id).trim();
      if (convId) {
        const page = await instagramGraphCall<{ data?: unknown[] }>(
          call.http,
          tokenOf(call.secret),
          "GET",
          `/${encodeURIComponent(convId)}/messages`,
          { query: { fields: "id,created_time,from,to,message,attachments", limit: String(pageSize(input.limit)) } },
        );
        return json(page.data ?? []);
      }
      const acc = await resolveAccount(call, input.account);
      const events = await call.db
        .select({
          kind: instagramWebhookEvents.kind,
          external_id: instagramWebhookEvents.externalId,
          sender_id: instagramWebhookEvents.senderId,
          sender_username: instagramWebhookEvents.senderUsername,
          media_id: instagramWebhookEvents.mediaId,
          text: instagramWebhookEvents.text,
          received_at: instagramWebhookEvents.receivedAt,
        })
        .from(instagramWebhookEvents)
        .where(
          and(
            eq(instagramWebhookEvents.orgId, call.connection.orgId),
            eq(instagramWebhookEvents.instagramId, acc.instagramId),
          ),
        )
        .orderBy(desc(instagramWebhookEvents.receivedAt))
        .limit(pageSize(input.limit));
      return json(events);
    },
  },
  create_post: {
    description:
      "Draft an Instagram post or reel from Drive files (1 image/video, or 2-10 for a carousel). Each call shows the person a draft card and publishes only when they press Post.",
    input: {
      properties: {
        media: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: CAROUSEL_MAX,
          description: "Drive file ids: 1 image or video, or 2 to 10 items for a carousel.",
        },
        caption: { type: "string", maxLength: 2200 },
        account: accountInput,
      },
      required: ["media"],
    },
    async run(input, call) {
      const token = tokenOf(call.secret);
      const acc = await resolveAccount(call, input.account);
      const ids = Array.isArray(input.media) ? input.media.map(str).filter(Boolean).slice(0, CAROUSEL_MAX) : [];
      if (ids.length === 0) {
        return { content: "Pass at least one Drive file id in media.", isError: true };
      }
      const caption = str(input.caption) || undefined;
      let creationId: string | undefined;

      if (ids.length === 1 && ids[0]) {
        const m = await mediaUrlFor(call, ids[0]);
        const form =
          m.kind === "VIDEO" ? { media_type: "REELS", video_url: m.link, caption } : { image_url: m.link, caption };
        const container = await instagramGraphCall<{ id?: string }>(
          call.http,
          token,
          "POST",
          `/${acc.instagramId}/media`,
          {
            formBody: form,
            writes: true,
          },
        );
        creationId = container.id;
        if (creationId && m.kind === "VIDEO") await waitContainer(call, creationId, token);
      } else {
        if (ids.length < CAROUSEL_MIN) {
          return { content: "A carousel needs between 2 and 10 media items.", isError: true };
        }
        const children: string[] = [];
        for (const id of ids) {
          const m = await mediaUrlFor(call, id);
          const child = await instagramGraphCall<{ id?: string }>(
            call.http,
            token,
            "POST",
            `/${acc.instagramId}/media`,
            {
              formBody:
                m.kind === "VIDEO"
                  ? { is_carousel_item: "true", media_type: "VIDEO", video_url: m.link }
                  : { is_carousel_item: "true", image_url: m.link },
              writes: true,
            },
          );
          if (child.id) {
            if (m.kind === "VIDEO") await waitContainer(call, child.id, token);
            children.push(child.id);
          }
        }
        const carousel = await instagramGraphCall<{ id?: string }>(
          call.http,
          token,
          "POST",
          `/${acc.instagramId}/media`,
          {
            formBody: { media_type: "CAROUSEL", children: children.join(","), caption },
            writes: true,
          },
        );
        creationId = carousel.id;
        if (creationId) await waitContainer(call, creationId, token);
      }

      if (!creationId) {
        throw new NativeError("connector.failed", "Instagram didn't return a media container id.");
      }
      const published = await instagramGraphCall<{ id?: string }>(
        call.http,
        token,
        "POST",
        `/${acc.instagramId}/media_publish`,
        { formBody: { creation_id: creationId }, writes: true },
      );
      const post = published.id
        ? await instagramGraphCall<{ permalink?: string }>(call.http, token, "GET", `/${published.id}`, {
            query: { fields: "permalink" },
          }).catch(() => ({}))
        : {};
      const permalink = (post as { permalink?: string }).permalink ?? null;
      return {
        content: `Posted on @${acc.username}${permalink ? `: ${permalink}` : ""}.`,
        data: { postId: published.id ?? null, permalink },
      };
    },
  },
  create_comment_reply: {
    description: "Reply publicly to a comment on one of the Instagram account's posts or reels.",
    input: {
      properties: {
        comment_id: { ...idInput, description: "The comment id to reply to." },
        message: { type: "string", minLength: 1, maxLength: COMMENT_MAX },
      },
      required: ["comment_id", "message"],
    },
    async run(input, call) {
      const res = await replyToInstagramComment(
        str(input.comment_id).trim(),
        str(input.message),
        tokenOf(call.secret),
        call.http,
      );
      return { content: "Replied to comment.", data: { commentId: res.id ?? null } };
    },
  },
  delete_comment: {
    description: "Delete a comment on one of the Instagram account's posts or reels.",
    input: {
      properties: { comment_id: { ...idInput, description: "The comment id to delete." } },
      required: ["comment_id"],
    },
    async run(input, call) {
      await instagramGraphCall(call.http, tokenOf(call.secret), "DELETE", `/${str(input.comment_id).trim()}`, {
        writes: true,
      });
      return { content: "Comment deleted." };
    },
  },
  send_message: {
    description:
      "Draft an Instagram DM: either to an existing conversation recipient (`to`, IGSID) or as a one-time Private Reply to a comment (`comment_id`). Each call shows a draft card and goes out only when the person presses Send.",
    input: {
      properties: {
        text: { type: "string", minLength: 1, maxLength: DM_TEXT_MAX },
        to: { type: "string", minLength: 1, description: "Recipient IGSID for an open DM thread." },
        comment_id: { ...idInput, description: "Comment id for a one-time Private Reply." },
        account: accountInput,
      },
      required: ["text"],
    },
    async run(input, call) {
      const to = str(input.to).trim();
      const commentId = str(input.comment_id).trim();
      if (Boolean(to) === Boolean(commentId)) {
        return {
          content:
            "Pass either `to` (recipient IGSID) or `comment_id` (for a comment Private Reply), not both or neither.",
          isError: true,
        };
      }
      const acc = await resolveAccount(call, input.account);
      const token = tokenOf(call.secret);
      const text = str(input.text);
      const res = commentId
        ? await sendInstagramPrivateReply(acc.instagramId, commentId, text, token, call.http)
        : await sendInstagramDirectMessage(acc.instagramId, to, text, token, call.http);
      return {
        content: commentId ? `Sent Private Reply from @${acc.username}.` : `Sent DM from @${acc.username}.`,
        data: { messageId: res.message_id ?? null, recipientId: res.recipient_id ?? null },
      };
    },
  },
};

export const instagram: NativeService = {
  tools,
  async exchange(token, app, http) {
    const expiry = await debugInstagramTokenExpiry(token.accessToken, app, http, token.expiresIn);
    return {
      accessToken: token.accessToken,
      ...(expiry.expiresIn ? { expiresIn: expiry.expiresIn } : {}),
    } satisfies NativeToken;
  },
  async account(secret, http) {
    const token = tokenOf(secret);
    const assigned = await fetchAssignedInstagramAccounts(token, http);
    const [first] = assigned;
    if (!first) {
      throw new NativeError(
        "connector.refused",
        "No Instagram account was assigned to this login. Add business_management to the Meta Login configuration (Facebook Login for Business -> Configurations -> Edit) and connect again.",
      );
    }
    const me = await instagramGraphCall<{ id?: string; name?: string }>(http, token, "GET", "/me", {
      query: { fields: "id,name" },
    }).catch(() => ({ id: undefined, name: undefined }));
    const label = assigned.length === 1 ? `@${first.username}` : `@${first.username} (+${assigned.length - 1})`;
    return { label, id: me.id ?? first.id };
  },
};
