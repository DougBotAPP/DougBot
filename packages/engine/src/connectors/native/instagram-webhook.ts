import { createHmac, timingSafeEqual } from "node:crypto";
import { and, type Database, eq, inArray, isNull, schema } from "@dougbot/db";
import { ForbiddenError } from "../../errors";
import {
  DEFAULT_READ_FALLBACK_DELAY_MS,
  INSTAGRAM_DM_COMMENT_JOB,
  INSTAGRAM_DM_MESSAGE_JOB,
  INSTAGRAM_DM_POSTBACK_JOB,
} from "../../instagram-dm/jobs";
import { enqueue } from "../../outbox";

/**
 * Meta Instagram webhook verification, parsing and deduplicated persistence
 * (`docs/adr/doug-0146-native-instagram-and-dm-automation.md`).
 *
 * Handles:
 * - `GET /api/webhooks/instagram` challenge verification (`hub.mode=subscribe` + constant-time `hub.verify_token`)
 * - `POST /api/webhooks/instagram` HMAC-SHA256 `x-hub-signature-256` signature check
 * - Parsing `comments` (including boosted posts' `original_media_id`, skipping self-comments), `messages` (skipping
 *   echoes/deletions/unsupported/self), `messaging_postbacks`, and `messaging_seen` read receipts
 */

const { instagramAccounts, instagramDmCampaigns, instagramDmLogs, instagramWebhookEvents } = schema;

export type InstagramWebhookEventKind = "comment" | "message" | "postback" | "read";

export interface ParsedInstagramWebhookEvent {
  instagramAccountId: string;
  kind: InstagramWebhookEventKind;
  externalId: string;
  senderId: string | null;
  senderUsername: string | null;
  mediaId: string | null;
  originalMediaId: string | null;
  text: string | null;
  payload: Record<string, unknown>;
}

interface RawMetaWebhookPayload {
  object?: unknown;
  entry?: Array<{
    id?: unknown;
    changes?: Array<{
      field?: unknown;
      value?: {
        id?: unknown;
        comment_id?: unknown;
        text?: unknown;
        media?: { id?: unknown; original_media_id?: unknown };
        media_id?: unknown;
        from?: { id?: unknown; username?: unknown };
      };
    }>;
    messaging?: Array<{
      sender?: { id?: unknown };
      recipient?: { id?: unknown };
      message?: {
        mid?: unknown;
        text?: unknown;
        is_echo?: unknown;
        is_deleted?: unknown;
        is_unsupported?: unknown;
      };
      postback?: { mid?: unknown; payload?: unknown };
      read?: { watermark?: unknown };
    }>;
  }>;
}

const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");

/**
 * Validates Meta's `GET` subscription challenge (`hub.mode=subscribe` and `hub.verify_token`) in constant time,
 * returning `hub.challenge` or throwing `ForbiddenError`.
 */
export function verifyInstagramWebhookChallenge(
  expectedToken: string,
  query: { mode?: string; verifyToken?: string; challenge?: string },
): string {
  const challenge = query.challenge ?? "";
  if (query.mode !== "subscribe" || !challenge || !expectedToken || !query.verifyToken) {
    throw new ForbiddenError("Invalid Instagram webhook verification request", "instagram.webhook_forbidden");
  }
  const expected = Buffer.from(expectedToken);
  const given = Buffer.from(query.verifyToken);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    throw new ForbiddenError("Invalid Instagram webhook verify token", "instagram.webhook_forbidden");
  }
  return challenge;
}

/** Checks Meta's `x-hub-signature-256` (`sha256=<hex>`) over raw request bytes with constant-time equality. */
export function verifyInstagramWebhookSignature(
  rawBody: Uint8Array,
  signatureHeader: string | undefined,
  appSecret: string,
): boolean {
  if (!appSecret || !signatureHeader) return false;
  const match = /^sha256=([0-9a-f]{64})$/i.exec(signatureHeader.trim());
  if (!match?.[1]) return false;
  const given = Buffer.from(match[1].toLowerCase(), "hex");
  const expected = createHmac("sha256", appSecret).update(rawBody).digest();
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Parses a Meta `object === "instagram"` webhook payload into normalized comment, DM, postback and read-receipt events,
 * ignoring self-comments, echoes, deletions and unsupported messages.
 */
export function parseInstagramWebhookEvents(payload: unknown): ParsedInstagramWebhookEvent[] {
  if (!payload || typeof payload !== "object") return [];
  const raw = payload as RawMetaWebhookPayload;
  if (raw.object !== "instagram" || !Array.isArray(raw.entry)) return [];

  const events: ParsedInstagramWebhookEvent[] = [];
  for (const entry of raw.entry) {
    const entryId = str(entry?.id);
    if (!entryId) continue;

    for (const change of entry.changes ?? []) {
      if (change?.field !== "comments" || !change.value) continue;
      const v = change.value;
      const commentId = str(v.id || v.comment_id);
      const mediaId = str(v.media?.id || v.media_id);
      const commenterId = str(v.from?.id);
      if (!commentId || !mediaId || !commenterId) continue;
      if (commenterId === entryId) continue;

      const rawOrig = str(v.media?.original_media_id);
      const originalMediaId = rawOrig && rawOrig !== mediaId ? rawOrig : null;
      events.push({
        instagramAccountId: entryId,
        kind: "comment",
        externalId: commentId,
        senderId: commenterId,
        senderUsername: str(v.from?.username) || null,
        mediaId,
        originalMediaId,
        text: typeof v.text === "string" ? v.text : "",
        payload: change as unknown as Record<string, unknown>,
      });
    }

    for (const m of entry.messaging ?? []) {
      if (!m || typeof m !== "object") continue;
      const accountId = entryId || str(m.recipient?.id);
      const senderId = str(m.sender?.id);
      if (!accountId || !senderId || senderId === accountId) continue;

      if (m.message) {
        if (m.message.is_echo || m.message.is_deleted || m.message.is_unsupported) continue;
        const mid = str(m.message.mid);
        const text = typeof m.message.text === "string" ? m.message.text.trim() : "";
        if (!mid || !text) continue;
        events.push({
          instagramAccountId: accountId,
          kind: "message",
          externalId: mid,
          senderId,
          senderUsername: null,
          mediaId: null,
          originalMediaId: null,
          text,
          payload: m as unknown as Record<string, unknown>,
        });
      }

      if (m.postback) {
        const postbackPayload = str(m.postback.payload);
        if (!postbackPayload) continue;
        const externalId = str(m.postback.mid) || `${senderId}:${postbackPayload}`;
        events.push({
          instagramAccountId: accountId,
          kind: "postback",
          externalId,
          senderId,
          senderUsername: null,
          mediaId: null,
          originalMediaId: null,
          text: postbackPayload,
          payload: m as unknown as Record<string, unknown>,
        });
      }

      if (m.read && m.read.watermark !== undefined && m.read.watermark !== null) {
        const watermark = str(m.read.watermark);
        if (!watermark) continue;
        events.push({
          instagramAccountId: accountId,
          kind: "read",
          externalId: `${senderId}:${watermark}`,
          senderId,
          senderUsername: null,
          mediaId: null,
          originalMediaId: null,
          text: null,
          payload: m as unknown as Record<string, unknown>,
        });
      }
    }
  }
  return events;
}

/**
 * Matches parsed webhook events to active `instagram_accounts` and persists them idempotently
 * (`onConflictDoNothing` on `(org_id, instagram_id, kind, external_id)`). Unmatched payloads (e.g. Meta dashboard
 * test events) return `{ matchedAccounts: 0, stored: 0 }` cleanly so Meta receives HTTP 200.
 */
export async function handleInstagramWebhook(
  db: Database,
  payload: unknown,
): Promise<{ matchedAccounts: number; received: number; stored: number; enqueued: number }> {
  const events = parseInstagramWebhookEvents(payload);
  if (events.length === 0) return { matchedAccounts: 0, received: 0, stored: 0, enqueued: 0 };

  const igIds = [...new Set(events.map((e) => e.instagramAccountId))];
  const accounts = await db
    .select({ id: instagramAccounts.id, orgId: instagramAccounts.orgId, instagramId: instagramAccounts.instagramId })
    .from(instagramAccounts)
    .where(and(inArray(instagramAccounts.instagramId, igIds), isNull(instagramAccounts.revokedAt)));
  if (accounts.length === 0) {
    return { matchedAccounts: 0, received: events.length, stored: 0, enqueued: 0 };
  }

  const byIgId = new Map<string, typeof accounts>();
  for (const acc of accounts) {
    const list = byIgId.get(acc.instagramId) ?? [];
    list.push(acc);
    byIgId.set(acc.instagramId, list);
  }

  const rows: (typeof instagramWebhookEvents.$inferInsert)[] = [];
  for (const event of events) {
    const matched = byIgId.get(event.instagramAccountId);
    if (!matched) continue;
    for (const acc of matched) {
      rows.push({
        orgId: acc.orgId,
        accountId: acc.id,
        instagramId: event.instagramAccountId,
        kind: event.kind,
        externalId: event.externalId,
        senderId: event.senderId,
        senderUsername: event.senderUsername,
        mediaId: event.mediaId,
        originalMediaId: event.originalMediaId,
        text: event.text,
        payload: event.payload,
      });
    }
  }
  if (rows.length === 0) return { matchedAccounts: 0, received: events.length, stored: 0, enqueued: 0 };

  const inserted = await db.insert(instagramWebhookEvents).values(rows).onConflictDoNothing().returning({
    id: instagramWebhookEvents.id,
    orgId: instagramWebhookEvents.orgId,
    accountId: instagramWebhookEvents.accountId,
    instagramId: instagramWebhookEvents.instagramId,
    kind: instagramWebhookEvents.kind,
    externalId: instagramWebhookEvents.externalId,
    senderId: instagramWebhookEvents.senderId,
    senderUsername: instagramWebhookEvents.senderUsername,
    mediaId: instagramWebhookEvents.mediaId,
    originalMediaId: instagramWebhookEvents.originalMediaId,
    text: instagramWebhookEvents.text,
  });

  let enqueued = 0;
  for (const row of inserted) {
    if (row.kind === "comment" && row.senderId && row.mediaId) {
      const added = await enqueue(db, {
        orgId: row.orgId,
        kind: INSTAGRAM_DM_COMMENT_JOB,
        payload: {
          accountId: row.accountId,
          instagramId: row.instagramId,
          commentId: row.externalId,
          commentText: row.text ?? "",
          commenterId: row.senderId,
          commenterName: row.senderUsername,
          mediaId: row.mediaId,
          originalMediaId: row.originalMediaId,
          source: "webhook",
        },
        dedupeKey: `instagram_dm.comment:${row.accountId}:${row.externalId}`,
      });
      if (added) enqueued += 1;
    } else if (row.kind === "message" && row.senderId && row.text) {
      const encodedId = Buffer.from(row.externalId).toString("base64url");
      const added = await enqueue(db, {
        orgId: row.orgId,
        kind: INSTAGRAM_DM_MESSAGE_JOB,
        payload: {
          accountId: row.accountId,
          instagramId: row.instagramId,
          messageId: row.externalId,
          messageText: row.text,
          senderId: row.senderId,
        },
        dedupeKey: `instagram_dm.message:${row.accountId}:${encodedId}`,
      });
      if (added) enqueued += 1;
    } else if (row.kind === "postback" && row.senderId && row.text) {
      const encodedId = Buffer.from(row.externalId).toString("base64url");
      const added = await enqueue(db, {
        orgId: row.orgId,
        kind: INSTAGRAM_DM_POSTBACK_JOB,
        payload: {
          accountId: row.accountId,
          instagramId: row.instagramId,
          userId: row.senderId,
          payload: row.text,
          mid: row.externalId,
        },
        dedupeKey: `instagram_dm.postback:${row.accountId}:${row.senderId}:${encodedId}`,
      });
      if (added) enqueued += 1;
    } else if (row.kind === "read" && row.senderId) {
      const campaigns = await db
        .selectDistinct({ campaignId: instagramDmCampaigns.id })
        .from(instagramDmCampaigns)
        .innerJoin(
          instagramDmLogs,
          and(
            eq(instagramDmLogs.campaignId, instagramDmCampaigns.id),
            eq(instagramDmLogs.recipientId, row.senderId),
            eq(instagramDmLogs.status, "sent"),
          ),
        )
        .where(
          and(
            eq(instagramDmCampaigns.accountId, row.accountId),
            eq(instagramDmCampaigns.isActive, true),
            eq(instagramDmCampaigns.openingDmEnabled, true),
          ),
        );
      for (const { campaignId } of campaigns) {
        const added = await enqueue(db, {
          orgId: row.orgId,
          kind: INSTAGRAM_DM_POSTBACK_JOB,
          payload: {
            accountId: row.accountId,
            instagramId: row.instagramId,
            userId: row.senderId,
            payload: `reveal:${campaignId}`,
            fallback: true,
          },
          dedupeKey: `instagram_dm.read_fallback:${row.accountId}:${row.senderId}:${campaignId}`,
          runAt: new Date(Date.now() + DEFAULT_READ_FALLBACK_DELAY_MS),
        });
        if (added) enqueued += 1;
      }
    }
  }

  return { matchedAccounts: accounts.length, received: events.length, stored: inserted.length, enqueued };
}
