# doug-0146: Native Instagram connector via Meta Unified Login and foundation for DM automation

- Status: Accepted (Phase 1 and Phase 2 implemented; Phase 3 queued next)
- Date: 2026-12-07
- Extends: ADR 0016 (connectors in two layers), ADR 0107 (Composio fallback), ADR 0170 (social connectors of our own), doug-0140 (post and direct message draft cards)
- Scope: this instance's own (Doug)

## Context

Instagram business and creator accounts originally connected through Composio (`MCP_PRESETS.instagram` in `packages/engine/src/connectors/presets.ts`). While adequate for basic ad-hoc reads or drafted posts, Composio cannot support native Instagram Comment-to-DM and inbox automation for four structural reasons:

1. **Zero managed triggers:** Composio's Instagram toolkit (`20261125_00`) exposes 0 triggers; `INSTAGRAM_ENABLE_WEBHOOK_SUBSCRIPTIONS` only enables account delivery against a Meta app whose callback URL and Business Verification you already own.
2. **No `comment_id` Private Reply or button templates:** `INSTAGRAM_SEND_TEXT_MESSAGE` requires an existing DM thread (`recipient_id` IGSID within the 24h window) and cannot initiate a Private Reply from a public comment (`recipient: { comment_id }`), send `postback`/`web_url` button templates, or query `is_user_follow_business` for follow-gating.
3. **Missing comment-management scope on Composio's managed app:** Composio documents that comment actions can fail on its managed OAuth app without bringing your own Meta app.
4. **Per-call limits and product boundaries:** Viral comment campaigns produce bursts unsuitable for monthly Composio call caps (`composio.ts`), and `presets.ts` reserves services requiring an owned developer app for native connectors (ADR 0170).

Meanwhile, newer Meta apps (from October 2026 onward) no longer receive standalone "API setup with Instagram Login"; Meta provides **Unified Login** (Facebook Login for Business with a `config_id`, issuing system-user tokens against `graph.facebook.com`, granting one or more Instagram accounts via `GET /me/assigned_instagram_accounts`, requiring `business_management` in the same configuration).

## Decision

Build native Instagram support in three phases, reusing DougBot's catalog connector, envelope encryption, draft cards (`doug-0140`), PostgreSQL outbox (ADR 0005 — no Redis/BullMQ), and Drizzle schema conventions (`EXTRA_COLUMNS`):

### Phase 1 — Native Unified Login connector + `/api/webhooks/instagram` (implemented here)

1. **Opt-in override with automatic Composio fallback.**
   - Environment variables (`packages/config/src/schema.ts`, `connectors.ts`): `CONNECTOR_INSTAGRAM_APP_ID`, `CONNECTOR_INSTAGRAM_APP_SECRET`, `CONNECTOR_INSTAGRAM_CONFIG_ID` and `CONNECTOR_INSTAGRAM_WEBHOOK_VERIFY_TOKEN`.
   - `CONNECTOR_CATALOG.instagram` is marked `native: true` with Facebook Login for Business (`config_id`, `override_default_response_type=true`, `prompt=login`, no PKCE). Because `offersCatalog("instagram", oauthApps)` enables the catalog entry only when `oauthApps.instagram` is configured, deployments without these variables keep using Composio's `instagram` preset unchanged.

2. **Multi-account Unified Login (`instagram_accounts`).**
   - One Unified Login sign-in can grant multiple Instagram professional accounts (`GET /me/assigned_instagram_accounts`, requiring `business_management` on the login configuration).
   - `exchange` queries `GET /debug_token` best-effort so non-expiring system-user tokens store `tokenExpiresAt: null` and time-limited tokens store their real expiry.
   - `completeOAuth` calls `syncInstagramAccounts` (`packages/engine/src/connectors/native/instagram.ts`) to upsert active rows in `instagram_accounts` (keyed by `(org_id, instagram_id)`), soft-revoke removed accounts, and best-effort subscribe each account (`POST /{igId}/subscribed_apps` for `["comments", "messages"]`) without failing OAuth if the webhook callback is not yet live in Meta's dashboard.
   - Disconnecting or Meta deauthorize/data-deletion callbacks (`META_CONNECTORS` in `native/index.ts`, `dropVendorAccount` in `connections.ts`) revoke both the `connector_connections` row and linked `instagram_accounts`, matching by either Meta portfolio user ID or `instagram_id`.

3. **Native tools (`packages/engine/src/connectors/native/instagram.ts`).**
   - Scopes: `posts.read`, `posts.write`, `dm.read`, `dm.write`.
   - 11 tools (`list_accounts`, `get_profile`, `get_my_posts`, `get_insights`, `get_comments`, `list_conversations`, `read_messages`, `create_post`, `create_comment_reply`, `delete_comment`, `send_message`), with `create_post` and `send_message` (supporting both `to` IGSID and `comment_id` Private Reply) marked `drafts: true` (`post-drafts.ts`, `doug-0140`), `create_comment_reply` and `delete_comment` marked `sensitive: true`, and automatic multi-account resolution/disambiguation via `account`.

4. **Webhook receiver (`apps/server/src/routes/webhooks.ts`, `instagram-webhook.ts`).**
   - `GET /api/webhooks/instagram`: IP rate-limited, returns `404` when `CONNECTOR_INSTAGRAM_WEBHOOK_VERIFY_TOKEN` is unset, checks `hub.mode === "subscribe"` and constant-time `hub.verify_token`, returning `hub.challenge` (`403` on mismatch).
   - `POST /api/webhooks/instagram`: IP rate-limited, returns `404` when `CONNECTOR_INSTAGRAM_APP_SECRET` is unset, reads raw bytes under `META_EVENT_MAX`, verifies HMAC-SHA256 `x-hub-signature-256` in constant time (`403` on invalid), parses `comments` (preserving `original_media_id` for boosted posts and skipping self-comments), `messages` (skipping echoes, deletions and unsupported messages), `messaging_postbacks` and `messaging_seen` read receipts, and persists deduplicated rows in `instagram_webhook_events` (`UNIQUE(org_id, instagram_id, kind, external_id)`), purged after 30 days by the worker's `instagramPurge` tick.

5. **Workspace reset (`workspace-reset.ts`).**
   - `instagram_accounts` stays in `RESET_KEEPS` alongside `connector_connections`; `instagram_webhook_events` is in `RESET_ERASES` alongside `telegram_updates`.

### Phase 2 — Deterministic DM automation engine, tracked links, API & Web UI (implemented here)

1. **PostgreSQL tables (`packages/db/src/schema/instagram-dm.ts`, `EXTRA_COLUMNS`, `workspace-reset.ts`).**
   - `instagram_dm_campaigns`, `instagram_tracked_links`, `instagram_link_clicks`, `instagram_dm_logs`, and `instagram_dm_claims` (all carrying `org_id` with cascade delete, registered in `RESET_ERASES` in child-before-parent order) plus Postgres-backed pacing/pause columns on `instagram_accounts` (`pause_reason`, `next_slot_at`, `refusal_burst_ids`).

2. **Webhook-to-Outbox and periodic maintenance (`packages/engine/src/instagram-dm/*`).**
   - `handleInstagramWebhook` persists events in `instagram_webhook_events` and enqueues `instagram_dm.comment`, `instagram_dm.message`, `instagram_dm.postback`, and delayed 5-minute `instagram_dm.postback` read-fallback jobs into Postgres Outbox (`packages/engine/src/outbox.ts`), waking workers immediately.
   - `keywords.ts` performs Unicode-normalized matching (NFD accent stripping, Arabic/Persian character folding, alphanumeric O/0 homoglyph folding, whole-word/partial bounds without dynamic RegExp).
   - `worker.ts` implements decoupled public comment replies (random variations), cross-campaign one-private-reply-per-comment deduplication, boosted ad `original_media_id` matching, two-step Opening DM + `postback` reveal, Follow Gate (`is_user_follow_business`: fail-closed on comment/DM trigger, fail-open on button tap, delayed rechecks via `INSTAGRAM_DM_FOLLOW_RECHECK_MS`), template-rejection fallback to plain-text inline tracked URLs, delivery-uncertainty flagging (`dm_delivery_unconfirmed` / `PermanentJobError`), and delayed appreciation follow-ups (`followUpDelayMinutes`).
   - `rate-limit.ts` enforces Meta's 750/hour cap, optional per-account pacing (`INSTAGRAM_DM_MAX_PER_HOUR`), 15-minute throttle pauses on HTTP 429 / codes 368/613, and 30-minute account-block pauses after 3 distinct commenters trigger subcode `2534001` within 10 minutes.
   - `reconciler.ts` (`runInstagramDmMaintenance` on the 5-minute `instagramReconcile` worker tick) auto-attaches `pending_next_reel` campaigns to newly published reels and polls recent comments (`INSTAGRAM_DM_POLL_LOOKBACK_HOURS`, `INSTAGRAM_DM_POLL_MAX_PER_SWEEP`) including boosted ad copies observed in `instagram_webhook_events`.

3. **Tracked short links, workspace API & Web UI.**
   - `GET /r/:slug` (`apps/server/src/routes/instagram-redirect.ts`) is mounted before SPA routing, records keyed HMAC (`instagram-tracking` HKDF purpose) click telemetry (`recipientHash`, `ipHash`, user agent, referrer), and responds with `302` (`cache-control: no-store`, `referrer-policy: no-referrer`, `x-robots-tag: noindex`).
   - `apps/server/src/routes/app/instagram-dm.ts` exposes `/api/app/organizations/{orgId}/instagram/{overview,accounts/{id}/media,accounts/{id}/resume,campaigns,logs}` with `manage_connectors` write guards and slug preservation on campaign edits.
   - `@dougbot/client` hooks/types (`packages/client/src/instagram-dm/*`) and Web UI (`apps/web/src/routes/org.$orgId.instagram.tsx`, `InstagramPage.tsx`, `InstagramCampaignEditor.tsx`, `InstagramPhonePreview.tsx`) deliver a ManyChat-style automations list and split-screen editor with a live Post / Comments / DM Instagram phone preview, visual media selection, KPI cards, pause controls, and activity logs using `@dougbot/ui`.

### Remaining follow-up

- **Phase 3 (Inbox & AI agent handoff):** Unified Instagram DM inbox and optional agent handoff (`untrustedBlock` wrapping external text) alongside the workspace's channel/agent permissions.

## Consequences

- DougBot Cloud and self-hosted deployments with their own Meta app gain 1-click Unified Login OAuth for multiple Instagram accounts and verified Meta webhooks with zero Redis dependency.
- Workspaces without `CONNECTOR_INSTAGRAM_*` keep using Composio seamlessly with no breaking change to existing presets or tests.
- Reusable low-level Graph helpers (`sendInstagramPrivateReply`, `sendInstagramDirectMessage`, `sendInstagramButtonTemplate`, `getInstagramUserFollowStatus`, `replyToInstagramComment`, `InstagramGraphError` carrying `metaCode`/`metaSubcode`) are already in place for Phase 2.
