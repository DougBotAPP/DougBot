# doug-0099: Native Google Workspace connector (Gmail, Calendar and Drive)

Status: accepted (2026-11-29) · This instance's own

## Context

Google Workspace services (Gmail, Google Calendar, Google Drive, Docs and Sheets) previously ran exclusively through Composio (or the DougBot connector relay). Self-hosted deployments and workspaces wanting direct Google OAuth without third-party middleware, incremental API scope control, or direct Cloud Pub/Sub push notifications needed a first-party connector that still coexists cleanly with existing Composio connections and DougBot's unified mailbox model.

## Decision

1. **Direct Google OAuth 2.0 (`google-workspace`)**:
   - Implemented as a native catalog connector in `packages/engine/src/connectors/catalog.ts` (`toolPrefix: "google"`, `native: true`) and configured via `CONNECTOR_GOOGLE_CLIENT_ID`, `CONNECTOR_GOOGLE_CLIENT_SECRET`, `CONNECTOR_GOOGLE_BUNDLES`, `CONNECTOR_GOOGLE_PUBSUB_TOPIC`, and `CONNECTOR_GOOGLE_WEBHOOK_AUDIENCE` in `packages/config`.
   - Never uses `GOOGLE_RELAY` (login identity stays strictly separated from workspace API integrations). Uses `access_type=offline`, `prompt=consent select_account`, and `include_granted_scopes=true`, preserving existing encrypted refresh tokens on re-consent for the same Google account when Google omits `refresh_token`.
   - Supports operator-configured and user-selectable scope bundles (`calendar`, `drive`, `drive_file`, `gmail`), recording granted Google OAuth scopes in `oauth_states.oauth_scopes` and `connector_connections.oauth_scopes` (`packages/db/src/client.ts` `EXTRA_COLUMNS`).
   - Reuses `connector_sign_ins` (`carry.ts`) and `KeyWrapper` encryption, guarding `revoke` behind `signInShared` so disconnecting from one workspace never revokes a shared Google sign-in across other workspaces.

2. **Gmail Privacy Isolation**:
   - `isPrivateConnectorScope` in `packages/engine/src/tools/scopes.ts` marks `google-workspace:gmail.*` scopes as private.
   - Wildcard grants (`*` / `ALL_TOOLS`), whole-connector grants (`connector:*` / `CONNECTOR_ALL`), initial auto-granting (`grantToEveryAgent`), and whole-connector access level updates (`packages/client/src/lib/access-levels.ts`) never grant or overwrite Gmail scopes.
   - Calendar and Drive tools (`google_calendar_*`, `google_drive_*`) follow standard connector access levels, while `google_gmail_*` scopes require explicit per-agent grants via either `AccessTab`'s separate Gmail toggle or DougBot's mailbox policy UI (`MailAccessCard`).

3. **Unified Gmail Mailbox (`via = "google"`) & Push Notifications**:
   - When a `google-workspace` connection includes the `gmail` bundle, `syncGoogleWorkspaceMailbox` (`packages/engine/src/mail/google-sync.ts`) links or creates a `mail_accounts` row (`via = "google"`, `connector_connection_id`) while leaving active Composio Gmail accounts on the same address untouched until the administrator or owner triggers explicit migration (`migrateComposioGmailToGoogle`).
   - `createGoogleMailAdapter` (`packages/adapters/src/google-mail.ts`) implements `MailConnector`, `MailPoller` (using `users.history.list` with persistent `mail_watches.cursor` and `404` expired-`historyId` baseline recovery), and `watch` renewal.
   - All 13 `google_gmail_*` tools honor `mail_agent_policies` (allowed senders/recipients, subject/domain filters, daily send caps) and wrap untrusted email bodies with `wrapUntrusted`.
   - When `CONNECTOR_GOOGLE_PUBSUB_TOPIC` is configured, `POST /api/webhooks/google/gmail` verifies Google Cloud Pub/Sub OIDC RS256 JWTs against Google's JWKS endpoint (checking issuer, expiry, and optional `CONNECTOR_GOOGLE_WEBHOOK_AUDIENCE`) and triggers immediate delta polling, while workers renew active Gmail watches every 6 hours ahead of Google's 7-day expiry.

4. **Calendar & Drive Semantics**:
   - `calendar_create_event` and `calendar_update_event` evaluate `asksNobody` dynamically: events without attendees or with same-domain attendees only run without approval cards and do not count as external `team_actions`, whereas external attendees require approval and record `team_actions`.
   - `packages/engine/src/sector-cards/google-calendar.ts` reads native `google-workspace` REST events first and falls back to Composio MCP when no native Calendar connection is present.
   - `drive_read_file` exports Google Workspace MIME types (Docs to Markdown, Sheets to CSV, Slides/Drawings to plain text/PDF) and downloads binary files directly into DougBot Drive via `NativeCall.saveFile`; `drive_create_file` and `drive_update_file` support chunked resumable uploads from DougBot Drive artifacts; `drive_share_file` enforces `askAlways: true`.

## Consequences

- Workspaces gain zero-middleware access to Gmail, Google Calendar, and Google Drive with granular per-app OAuth consent and private-by-default email isolation.
- Internal Google Workspace OAuth apps avoid Google's external verification flow for workspace members, while self-hosted instances without `CONNECTOR_GOOGLE_*` configured continue using Composio seamlessly with zero behavioral changes.
- Additional schema columns (`oauth_scopes`, `connector_connection_id`, `cursor`, `push_expires_at`) are managed through `EXTRA_COLUMNS` alongside Drizzle schema definitions so upgrades apply cleanly on boot.

## Addendum 2026-12-17: ask Google for the least

A sign-in asked Google for the whole calendar, Drive and Gmail's modify, compose and send at once, whatever the person was about to do. Google showed all of it on the consent screen, and every connection held more than its agents used.

- **Read-only bundles.** `calendar_read` (`calendar.readonly`) and `gmail_read` (`gmail.readonly`) join `calendar`, `drive_file`, `drive` and `gmail`. One module holds the bundles, their scopes, what a wider one covers and which bundle each access needs: `packages/ui/src/connectors/google-bundles.ts` (`@dougbot/ui/google-bundles`), read by the engine and by both apps. An operator who offers an area in `CONNECTOR_GOOGLE_BUNDLES` offers reading it alone too (`parseGoogleBundles`, `offeredGoogleBundles`); Drive stays `drive_file` or `drive`.
- **The least by default.** The catalog's `oauth.scopes` is identity alone; a sign-in with no bundle picked asks for the agenda read-only (`defaultGoogleBundles` in `resolveRequestedOAuthScopes`). The picker opens with what the sign-in already has plus what the card asks for, one bundle per area (`initialGoogleBundles`, `toggleGoogleBundle`). Connecting a mailbox asks for `gmail` alone (`startGoogleMailConnect`). Because the flow keeps `include_granted_scopes=true`, every later sign-in adds to what was granted and never takes back.
- **Tools follow the grant.** Reading tools take either scope (`requiredOAuthScopes`: list and read events with `calendar` or `calendar.readonly`, search and read mail with `gmail.modify` or `gmail.readonly`); writing ones need the full scope. An access key is offered to agents only when the grant covers it (`googleAccessAllowed` in `access.ts`). The agenda's sector card reads with a read-only grant. The mailbox (`syncGoogleWorkspaceMailbox`) and the meetings hub, which also write, still need `gmail` and `calendar`.
- **Widening in the chat.** When a task needs more than the sign-in allows, the agent calls `request_connection` with `access` (`calendar.read`, `calendar.write`, `drive.read`, `drive.write`, `gmail.read`, `gmail.write`), or just names the service. The narrowest offered bundle that covers it goes on the Connect card (`params.bundles`, with `connectionId` for the sign-in being widened) and in `connection_requests.bundles` (`EXTRA_COLUMNS`). The card opens Google with that bundle checked; `settleConnectionRequests` resumes the task only once the new grant covers it (`lacksBundles`), and the card shows done only then (`connectAppDone`). A Composio Google app (`gmail`, `google-calendar`, `drive`) the agent doesn't hold is asked as the native connector when it is offered. A sign-in that already covers the task posts nothing, and the agent is told what its grant allows.
- **Old connections.** Nothing reconnects. A connection with every scope keeps every tool; one with no recorded scopes reads as all bundles. `missingOAuthScopes` no longer reports bundle connectors, since a narrower grant is now a choice, not a gap.

Left out: Drive has no read-only bundle (`drive.readonly` would let an agent read every file without editing any, and nothing asks for that yet).
