# doug-0202: Manual stage movement and optional client portal policy in Gestão de projetos

Status: accepted, 2026-12-18. This instance's own. Extends [ADR 9001](9001-approval-portal.md) and
[doug-0031](doug-0031-embedded-approval-portal.md).

## Context

Marketing agencies track all client deliverables in Gestão de projetos (`portal`), including pieces approved outside
the client portal (WhatsApp, email, in person, phone) and non-social work such as print materials or presentations.
Previously, cards without a linked portal post (`card.item`) could only move between `todo` and `doing`; every stage
past production (`approval`, `adjusting`, `approved`, `scheduled`, `posted`) required uploading files to the approval
portal. Teams needed full manual progression, structured external approval recording with channel and optional note,
manual completion/delivery visible in the Posted/Delivered view, movement history per card, and a per-client toggle to
keep Portal submission mandatory where desired.

## Decision

1. **Store per-client policy and per-card workflow state in this server's Postgres.**
   External bridge portals only represent `state: "todo" | "doing"` and `done: boolean`. Keeping the new state on this
   server ensures identical behavior for both embedded and bridge portals:
   - `portal_client_settings.portal_policy` (`"optional" | "required"`, default `"optional"`).
   - `portal_card_workflow` (keyed by `(org_id, card_id)`): stores manual `stage`, `approval_channel`,
     `approval_note`, `approved_by_user_id`, `approved_at`, `delivered_by_user_id`, `delivered_at`, `updated_by_user_id`,
     and `updated_at`.
   - `portal_card_events` (indexed by `(org_id, card_id, created_at)`): append-only chronological log of
     `stage_changed`, `external_approved`, `delivered`, and `sent_to_portal` events with `from_stage`, `to_stage`,
     `channel`, `note`, `by_user_id`, and `created_at`.
   - Both new tables carry `org_id` with `ON DELETE CASCADE` and are registered in `RESET_ERASES` in
     `packages/engine/src/workspace-reset.ts` (`portal_client_settings` remains in `RESET_KEEPS`).

2. **Single source of truth for card stage across all views and task sync.**
   - `cardStage` resolves manual workflow stages alongside portal items and internal team reviews. Off-portal cards
     follow their `portal_card_workflow.stage`; cards explicitly sent via `POST .../portal/send` (or `portal_send`)
     clear any manual workflow override and append a `sent_to_portal` event so the automated portal flow takes over
     cleanly.
   - `portalBoard` exposes all 7 columns under `board.cards` (`todo`, `doing`, `approval`, `adjusting`, `approved`,
     `scheduled`, `posted`) while keeping `todo` and `doing` backwards-compatible. Manually delivered cards appear in
     `board.cards.posted` and are rendered alongside `board.items.posted` in the Posted/Delivered view on Web and
     Mobile.
   - `movePortalCardStage` keeps underlying `portal_cards.state` (`todo` vs `doing`) and `done` (`stage === "posted"`)
     synced, reconciles embedded `portal_posts` without firing `portal.notify` when an `optional` client moves a card
     that already has a post, records a `portal_card_events` row and audit log entry, and syncs the linked workspace
     task via `syncPortalTasks`.
   - `syncPortalTasks` saves the card's resolved stage (including manual workflow stage) into `source.synced.card.stage`
     instead of falling back to `card.state`, preventing repeated 20s stage-change announcements, and `announcePortalStages`
     uses manual/external wording when a transition occurred off-portal.

3. **Per-client policy enforcement and permissions.**
   - All stage moves, external approvals, and client policy updates require `assign_work` and pass through
     `withoutFinance` so finance lists remain invisible and untouchable to non-administrators.
   - When `portalPolicy === "required"`, moving a card without a portal post past `doing`, recording off-portal
     approval, or overriding a portal-backed card's stage is rejected with HTTP `400` (`portal.portal_required`), and
     the board gates columns past `doing` with a clear explanation pointing to sending via Portal or changing the client
     setting.
   - When `portalPolicy === "optional"`, authorized users can drag cards across all board columns (with equivalent
     card-menu actions on Web and action-sheet options on Mobile), record external approval with channel
     (`whatsapp`, `email`, `in_person`, `phone`, `other`) + optional note, mark cards delivered manually, and view full
     movement history in `CardDetailDialog` and `CardScreen`.

## Consequences

- Agencies can manage off-portal and non-social deliverables end-to-end inside Gestão de projetos without breaking the
  automated approval portal workflow for clients that use it.
- Clients that require strict portal approval keep the exact gated behavior by switching their client policy to
  `required` from the client menu or Settings.
- Verified by `packages/engine/test/portal-manual-stages.test.ts`, `apps/server/test/portal-manual-stages.test.ts`,
  `apps/web/test/portal-manual-stages.test.tsx`, `apps/mobile/test/features/portal.test.ts`,
  `packages/db/test/schema.test.ts`, `packages/engine/test/workspace-reset.test.ts`, and
  `packages/i18n/test/locales.test.ts`.
