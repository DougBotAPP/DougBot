import { sql } from "drizzle-orm";
import { boolean, index, integer, pgTable, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { users } from "./auth";
import { instagramAccounts } from "./connectors";
import { organizations } from "./tenancy";

/**
 * Instagram DM automation campaigns (`docs/adr/doug-0146-native-instagram-and-dm-automation.md`).
 * One campaign targets a specific post/reel (or `pendingNextReel` / `matchAnyPost`), and optionally inbound DMs /
 * Story replies (`dmTriggerEnabled`), matching Unicode keywords to deliver public replies, opening button DMs,
 * follow-gated prompts, tracked reveal DMs, and timed follow-ups.
 */
export const instagramDmCampaigns = pgTable(
  "instagram_dm_campaigns",
  {
    id: uuid().primaryKey().defaultRandom(),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    accountId: uuid()
      .notNull()
      .references(() => instagramAccounts.id, { onDelete: "cascade" }),
    name: text().notNull(),
    postId: text(),
    postUrl: text(),
    postCaption: text(),
    postThumbnailUrl: text(),
    matchAnyPost: boolean().notNull().default(false),
    pendingNextReel: boolean().notNull().default(false),
    dmTriggerEnabled: boolean().notNull().default(false),
    keywords: text().array().notNull().default(sql`'{}'::text[]`),
    matchAnyWord: boolean().notNull().default(false),
    wholeWordMatch: boolean().notNull().default(true),
    dmMessage: text().notNull(),
    linkButtonLabel: text(),
    openingDmEnabled: boolean().notNull().default(false),
    openingDmMessage: text(),
    openingDmButtonLabel: text(),
    requireFollow: boolean().notNull().default(false),
    followPromptMessage: text(),
    followPromptButtonLabel: text(),
    followUpEnabled: boolean().notNull().default(false),
    followUpMessage: text(),
    followUpDelayMinutes: integer().notNull().default(0),
    publicReplyEnabled: boolean().notNull().default(false),
    publicReplyMessages: text().array().notNull().default(sql`'{}'::text[]`),
    isActive: boolean().notNull().default(true),
    createdBy: text().references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("instagram_dm_campaigns_org").on(t.orgId),
    index("instagram_dm_campaigns_account_active").on(t.accountId, t.isActive),
    index("instagram_dm_campaigns_post_id").on(t.postId).where(sql`${t.postId} is not null`),
  ],
);

/** Short tracked redirect links (`/r/:slug`) attached as Meta DM buttons or inline fallback URLs. */
export const instagramTrackedLinks = pgTable(
  "instagram_tracked_links",
  {
    id: uuid().primaryKey().defaultRandom(),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    campaignId: uuid()
      .notNull()
      .references(() => instagramDmCampaigns.id, { onDelete: "cascade" }),
    slug: text().notNull(),
    label: text(),
    destinationUrl: text().notNull(),
    position: integer().notNull().default(0),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("instagram_tracked_links_slug").on(t.slug),
    index("instagram_tracked_links_org").on(t.orgId),
    index("instagram_tracked_links_campaign_pos").on(t.campaignId, t.position),
  ],
);

/** Click telemetry recorded by `GET /r/:slug`, storing HMAC hashes (never raw IPs or raw recipient IGSIDs). */
export const instagramLinkClicks = pgTable(
  "instagram_link_clicks",
  {
    id: uuid().primaryKey().defaultRandom(),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    campaignId: uuid()
      .notNull()
      .references(() => instagramDmCampaigns.id, { onDelete: "cascade" }),
    accountId: uuid()
      .notNull()
      .references(() => instagramAccounts.id, { onDelete: "cascade" }),
    trackedLinkId: uuid()
      .notNull()
      .references(() => instagramTrackedLinks.id, { onDelete: "cascade" }),
    ipHash: text(),
    recipientHash: text(),
    userAgent: text(),
    referrer: text(),
    clickedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("instagram_link_clicks_org_clicked").on(t.orgId, t.clickedAt),
    index("instagram_link_clicks_campaign").on(t.campaignId),
    index("instagram_link_clicks_link").on(t.trackedLinkId),
  ],
);

/**
 * Per-trigger execution & delivery ledger for Instagram DM automation (`comment`, `message`, `postback`,
 * `read_fallback`, `follow_up`). Deduplicated on `(campaign_id, external_id)` so retries, reconciler sweeps and
 * cross-campaign private-reply limits remain idempotent.
 */
export const instagramDmLogs = pgTable(
  "instagram_dm_logs",
  {
    id: uuid().primaryKey().defaultRandom(),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    campaignId: uuid()
      .notNull()
      .references(() => instagramDmCampaigns.id, { onDelete: "cascade" }),
    accountId: uuid()
      .notNull()
      .references(() => instagramAccounts.id, { onDelete: "cascade" }),
    triggerKind: text().notNull(),
    externalId: text().notNull(),
    recipientId: text().notNull(),
    recipientUsername: text(),
    triggerText: text().notNull().default(""),
    matchedKeyword: text(),
    status: text().notNull().default("pending"),
    attempts: integer().notNull().default(0),
    dmSentAt: timestamp({ withTimezone: true }),
    dmDeliveryUnconfirmed: boolean().notNull().default(false),
    errorMessage: text(),
    publicReplySentAt: timestamp({ withTimezone: true }),
    publicReplyDeliveryUnconfirmed: boolean().notNull().default(false),
    publicReplyError: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("instagram_dm_logs_campaign_ext").on(t.campaignId, t.externalId),
    index("instagram_dm_logs_org_created").on(t.orgId, t.createdAt),
    index("instagram_dm_logs_campaign_status").on(t.campaignId, t.status),
    index("instagram_dm_logs_account_sent").on(t.accountId, t.dmSentAt),
    index("instagram_dm_logs_account_recipient").on(t.accountId, t.recipientId),
  ],
);

/** Durable idempotency claims for button postbacks and delayed follow-ups, independent of outbox retention. */
export const instagramDmClaims = pgTable(
  "instagram_dm_claims",
  {
    id: text().primaryKey(),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("instagram_dm_claims_org").on(t.orgId), index("instagram_dm_claims_created").on(t.createdAt)],
);
