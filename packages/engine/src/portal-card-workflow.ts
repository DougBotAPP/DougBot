import type { ApprovalPortal, PortalCard, PortalCardState, PortalItem, PortalStatus } from "@dougbot/adapters";
import {
  and,
  asc,
  type Database,
  eq,
  inArray,
  type PortalApprovalChannel,
  type PortalCardEventKind,
  type PortalPolicy,
  schema,
} from "@dougbot/db";
import { PORTAL_COLUMNS, type PortalColumn, portalColumnOf } from "./approval-portal";
import { cardStage } from "./approval-portal-plan";
import { cardReviews } from "./approval-portal-reviews";
import { recordAudit } from "./audit";
import { actingFor } from "./audit-chain";
import { NotFoundError, ValidationError } from "./errors";
import { recordPostEvent } from "./portal-client-page";

const { portalCardEvents, portalCardWorkflow, portalClientSettings, portalPosts, users } = schema;

export type { PortalApprovalChannel, PortalCardEventKind, PortalPolicy };

/** Allowed per-client portal policies: `optional` allows manual moves off-portal; `required` gates past production. */
export const PORTAL_POLICIES = ["optional", "required"] as const satisfies readonly PortalPolicy[];

/** External approval channels recorded when a client approves outside the portal. */
export const PORTAL_APPROVAL_CHANNELS = [
  "whatsapp",
  "email",
  "in_person",
  "phone",
  "other",
] as const satisfies readonly PortalApprovalChannel[];

/** Structured event kinds stored in `portal_card_events`. */
export const PORTAL_CARD_EVENT_KINDS = [
  "stage_changed",
  "external_approved",
  "delivered",
  "sent_to_portal",
] as const satisfies readonly PortalCardEventKind[];

/** Maximum length for an optional movement or approval note. */
export const PORTAL_WORKFLOW_NOTE_MAX = 500;

/** Per-card manual workflow snapshot hydrated with user names. */
export interface CardWorkflow {
  cardId: string;
  client: string;
  stage: PortalColumn;
  approvalChannel: PortalApprovalChannel | null;
  approvalNote: string | null;
  approvedBy: string | null;
  approvedByName: string | null;
  approvedAt: string | null;
  deliveredBy: string | null;
  deliveredByName: string | null;
  deliveredAt: string | null;
  updatedBy: string | null;
  updatedAt: string;
}

/** Reader binding `cardWorkflowsOf` to one workspace. */
export type WorkflowsOf = (cards: PortalCard[]) => Promise<Map<string, CardWorkflow>>;

export const noWorkflows: WorkflowsOf = async () => new Map();

/** One chronological entry from `portal_card_events`, with the actor's display name resolved. */
export interface PortalCardEventView {
  id: string;
  cardId: string;
  client: string;
  kind: PortalCardEventKind;
  fromStage: PortalColumn | null;
  toStage: PortalColumn | null;
  channel: PortalApprovalChannel | null;
  note: string | null;
  byUserId: string | null;
  byName: string | null;
  createdAt: string;
}

const isColumn = (value: string | null | undefined): value is PortalColumn =>
  typeof value === "string" && (PORTAL_COLUMNS as readonly string[]).includes(value);

const isApprovalChannel = (value: string | null | undefined): value is PortalApprovalChannel =>
  typeof value === "string" && (PORTAL_APPROVAL_CHANNELS as readonly string[]).includes(value);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Resolves a client's portal policy; clients without an explicit setting default to `optional`. */
export async function portalPolicyOf(db: Database, orgId: string, client: string): Promise<PortalPolicy> {
  const [row] = await db
    .select({ portalPolicy: portalClientSettings.portalPolicy })
    .from(portalClientSettings)
    .where(and(eq(portalClientSettings.orgId, orgId), eq(portalClientSettings.client, client)));
  return row?.portalPolicy === "required" ? "required" : "optional";
}

/** Reads every client's configured portal policy in the workspace. */
export async function portalPoliciesOf(db: Database, orgId: string): Promise<Map<string, PortalPolicy>> {
  const rows = await db
    .select({ client: portalClientSettings.client, portalPolicy: portalClientSettings.portalPolicy })
    .from(portalClientSettings)
    .where(eq(portalClientSettings.orgId, orgId));
  return new Map(rows.map((r) => [r.client, r.portalPolicy === "required" ? "required" : "optional"]));
}

/** Updates a client's portal policy (`optional` or `required`) in `portal_client_settings`, audited. */
export async function setPortalClientPolicy(
  db: Database,
  orgId: string,
  client: string,
  policy: PortalPolicy,
  userId: string,
): Promise<PortalPolicy> {
  if (!(PORTAL_POLICIES as readonly string[]).includes(policy)) {
    throw new ValidationError("Invalid portal policy");
  }
  const before = await portalPolicyOf(db, orgId, client);
  await db
    .insert(portalClientSettings)
    .values({ orgId, client, portalPolicy: policy, updatedBy: userId })
    .onConflictDoUpdate({
      target: [portalClientSettings.orgId, portalClientSettings.client],
      set: { portalPolicy: policy, updatedBy: userId, updatedAt: new Date() },
    });
  if (before !== policy) {
    await recordAudit(db, {
      orgId,
      ...actingFor(userId),
      action: "portal.client_policy_set",
      target: { type: "portal_client", id: client },
      details: { client, from: before, to: policy },
    });
  }
  return policy;
}

async function userNamesOf(
  db: Database,
  userIds: readonly (string | null | undefined)[],
): Promise<Map<string, string>> {
  const unique = [...new Set(userIds.filter((id): id is string => Boolean(id)))];
  if (unique.length === 0) return new Map();
  const rows = await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, unique));
  return new Map(rows.map((r) => [r.id, r.name]));
}

function hydrateWorkflow(row: typeof portalCardWorkflow.$inferSelect, names: Map<string, string>): CardWorkflow | null {
  if (!isColumn(row.stage)) return null;
  return {
    cardId: row.cardId,
    client: row.client,
    stage: row.stage,
    approvalChannel: isApprovalChannel(row.approvalChannel) ? row.approvalChannel : null,
    approvalNote: row.approvalNote ?? null,
    approvedBy: row.approvedByUserId ?? null,
    approvedByName: row.approvedByUserId ? (names.get(row.approvedByUserId) ?? null) : null,
    approvedAt: row.approvedAt ? row.approvedAt.toISOString() : null,
    deliveredBy: row.deliveredByUserId ?? null,
    deliveredByName: row.deliveredByUserId ? (names.get(row.deliveredByUserId) ?? null) : null,
    deliveredAt: row.deliveredAt ? row.deliveredAt.toISOString() : null,
    updatedBy: row.updatedByUserId ?? null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Loads manual workflow state for a set of cards, batched with user display names. */
export async function cardWorkflowsOf(
  db: Database,
  orgId: string,
  cards: readonly Pick<PortalCard, "id">[],
): Promise<Map<string, CardWorkflow>> {
  const ids = [...new Set(cards.map((c) => c.id).filter(Boolean))];
  if (ids.length === 0) return new Map();
  const rows = await db
    .select()
    .from(portalCardWorkflow)
    .where(and(eq(portalCardWorkflow.orgId, orgId), inArray(portalCardWorkflow.cardId, ids)));
  if (rows.length === 0) return new Map();
  const names = await userNamesOf(
    db,
    rows.flatMap((r) => [r.approvedByUserId, r.deliveredByUserId]),
  );
  const out = new Map<string, CardWorkflow>();
  for (const row of rows) {
    const view = hydrateWorkflow(row, names);
    if (view) out.set(row.cardId, view);
  }
  return out;
}

/** Binds `cardWorkflowsOf` to a single workspace for board/plan/overview readers. */
export const cardWorkflowsForOrg =
  (db: Database, orgId: string): WorkflowsOf =>
  (cards) =>
    cardWorkflowsOf(db, orgId, cards);

/** Reads one card's manual workflow row, if any. */
export async function cardWorkflowById(db: Database, orgId: string, cardId: string): Promise<CardWorkflow | null> {
  const map = await cardWorkflowsOf(db, orgId, [{ id: cardId }]);
  return map.get(cardId) ?? null;
}

/** Records one structured workflow event for a card. */
export async function recordPortalCardEvent(
  db: Database,
  input: {
    orgId: string;
    client: string;
    cardId: string;
    kind: PortalCardEventKind;
    fromStage?: PortalColumn | null;
    toStage?: PortalColumn | null;
    channel?: PortalApprovalChannel | null;
    note?: string | null;
    byUserId?: string | null;
    createdAt?: Date;
  },
): Promise<void> {
  await db.insert(portalCardEvents).values({
    orgId: input.orgId,
    client: input.client,
    cardId: input.cardId,
    kind: input.kind,
    fromStage: input.fromStage ?? null,
    toStage: input.toStage ?? null,
    channel: input.channel ?? null,
    note: input.note?.trim().slice(0, PORTAL_WORKFLOW_NOTE_MAX) || null,
    byUserId: input.byUserId ?? null,
    ...(input.createdAt ? { createdAt: input.createdAt } : {}),
  });
}

/** Lists a card's chronological movement, external approval, delivery, and portal-send history. */
export async function listPortalCardEvents(
  db: Database,
  orgId: string,
  cardId: string,
): Promise<PortalCardEventView[]> {
  const rows = await db
    .select()
    .from(portalCardEvents)
    .where(and(eq(portalCardEvents.orgId, orgId), eq(portalCardEvents.cardId, cardId)))
    .orderBy(asc(portalCardEvents.createdAt), asc(portalCardEvents.id));
  if (rows.length === 0) return [];
  const names = await userNamesOf(
    db,
    rows.map((r) => r.byUserId),
  );
  return rows.map((row) => ({
    id: row.id,
    cardId: row.cardId,
    client: row.client,
    kind: row.kind,
    fromStage: isColumn(row.fromStage) ? row.fromStage : null,
    toStage: isColumn(row.toStage) ? row.toStage : null,
    channel: isApprovalChannel(row.channel) ? row.channel : null,
    note: row.note ?? null,
    byUserId: row.byUserId ?? null,
    byName: row.byUserId ? (names.get(row.byUserId) ?? null) : null,
    createdAt: row.createdAt.toISOString(),
  }));
}

/**
 * Clears any manual workflow override once a card is explicitly sent to the approval portal, so the automated portal
 * lifecycle takes over cleanly, and records a `sent_to_portal` event in the card's history.
 */
export async function clearCardManualWorkflowOnSend(
  db: Database,
  orgId: string,
  input: {
    cardId: string;
    client: string;
    fromStage?: PortalColumn | null;
    userId?: string | null;
    note?: string | null;
  },
): Promise<void> {
  const existing = await cardWorkflowById(db, orgId, input.cardId);
  await db
    .delete(portalCardWorkflow)
    .where(and(eq(portalCardWorkflow.orgId, orgId), eq(portalCardWorkflow.cardId, input.cardId)));
  await recordPortalCardEvent(db, {
    orgId,
    client: input.client,
    cardId: input.cardId,
    kind: "sent_to_portal",
    fromStage: existing?.stage ?? input.fromStage ?? null,
    toStage: "approval",
    byUserId: input.userId ?? null,
    note: input.note ?? null,
  });
}

export interface MovePortalCardStageInput {
  cardId: string;
  client?: string;
  stage: PortalColumn;
  approvalChannel?: PortalApprovalChannel | null;
  note?: string | null;
  userId: string;
  userName: string;
}

export interface MovePortalCardStageResult {
  card: PortalCard;
  fromStage: PortalColumn;
  stage: PortalColumn;
  workflow: CardWorkflow;
}

const POST_STATUS_FOR_STAGE: Partial<Record<PortalColumn, PortalStatus>> = {
  approval: "sent",
  adjusting: "adjusting",
  approved: "approved",
  scheduled: "scheduled",
  posted: "published",
};

/**
 * Reconciles an embedded `portal_posts` row when a card that already has a portal post is moved manually under an
 * `optional` client policy. Never enqueues `portal.notify` so manual board adjustments stay silent to the client.
 */
async function reconcileEmbeddedPostStage(
  db: Database,
  portal: ApprovalPortal,
  orgId: string,
  card: PortalCard,
  item: PortalItem | undefined,
  stage: PortalColumn,
  now: Date,
  userId: string,
): Promise<void> {
  if (!card.item) return;
  const targetStatus = POST_STATUS_FOR_STAGE[stage];
  if (!targetStatus) return;

  // Prefer the portal adapter when it supports the transition cleanly (works on both embedded and bridge).
  if (stage === "posted" && item?.status === "scheduled") {
    await portal.markPublished(card.client, card.item, { at: now.toISOString() }, userId).catch(() => undefined);
    return;
  }
  if (stage === "approved" && item && portalColumnOf(item) === "approval") {
    await portal.editItem(card.client, card.item, { status: "approved" }, userId).catch(() => undefined);
    return;
  }
  if (!UUID_RE.test(card.item)) return;

  const [post] = await db
    .select()
    .from(portalPosts)
    .where(and(eq(portalPosts.orgId, orgId), eq(portalPosts.client, card.client), eq(portalPosts.id, card.item)));
  if (!post || post.status === targetStatus) return;

  const scheduledFor =
    stage === "scheduled"
      ? (post.scheduledFor ?? (card.date && !Number.isNaN(Date.parse(card.date)) ? new Date(card.date) : null))
      : post.scheduledFor;

  await db
    .update(portalPosts)
    .set({
      status: targetStatus,
      released: stage === "scheduled" || stage === "posted",
      ...(stage === "scheduled" && scheduledFor ? { scheduledFor } : {}),
      publishedAt: stage === "posted" ? (post.publishedAt ?? now) : null,
      updatedAt: now,
    })
    .where(eq(portalPosts.id, post.id));

  if (stage === "approved" || stage === "scheduled" || stage === "posted") {
    const kind = stage === "posted" ? "published" : stage;
    await recordPostEvent(db, {
      orgId,
      postId: post.id,
      client: card.client,
      kind,
      version: post.version,
    }).catch(() => undefined);
  }
}

/**
 * Moves a portal card to any of the 7 stages (`todo`..`posted`), enforcing the client's `portal_policy`,
 * keeping underlying `portal_cards.state`/`done` (and embedded `portal_posts` when applicable) synced,
 * recording external approval channel + optional note, and appending a structured `portal_card_events` entry.
 */
export async function movePortalCardStage(
  deps: { db: Database; portal: ApprovalPortal },
  orgId: string,
  input: MovePortalCardStageInput,
): Promise<MovePortalCardStageResult> {
  const { db, portal } = deps;
  if (!isColumn(input.stage)) throw new ValidationError("Invalid stage");
  if (
    input.approvalChannel !== undefined &&
    input.approvalChannel !== null &&
    !isApprovalChannel(input.approvalChannel)
  ) {
    throw new ValidationError("Invalid approval channel");
  }

  const cards = input.client ? await portal.cards(input.client) : await portal.cards();
  const card = cards.find((c) => c.id === input.cardId);
  if (!card) throw new NotFoundError("Card not found");
  if (card.material || card.finance) {
    throw new ValidationError(
      "Reference and finance cards cannot be moved across workflow stages",
      "portal.card_not_movable",
    );
  }

  const policy = await portalPolicyOf(db, orgId, card.client);
  const prePortalOnly = input.stage === "todo" || input.stage === "doing";
  if (policy === "required") {
    if (!card.item && (!prePortalOnly || input.approvalChannel)) {
      throw new ValidationError(
        "This client requires sending to the approval portal before moving past production",
        "portal.portal_required",
      );
    }
    if (card.item) {
      throw new ValidationError(
        "This client's post stage is controlled by the approval portal",
        "portal.portal_required",
      );
    }
  }

  const [items, existingWorkflow, reviews] = await Promise.all([
    card.item ? portal.items() : Promise.resolve([] as PortalItem[]),
    cardWorkflowById(db, orgId, card.id),
    cardReviews(db, orgId, [card]),
  ]);
  const item = card.item ? items.find((i) => i.client === card.client && i.id === card.item) : undefined;
  const fromStage = cardStage(card, item, reviews.get(card.id) ?? null, existingWorkflow);
  const note = input.note?.trim().slice(0, PORTAL_WORKFLOW_NOTE_MAX) || null;
  const channel = input.approvalChannel ?? null;
  const now = new Date();

  const nextState: PortalCardState = input.stage === "todo" ? "todo" : "doing";
  const nextDone = input.stage === "posted";
  let updatedCard = card;
  if (card.state !== nextState || card.done !== nextDone) {
    updatedCard = await portal.updateCard(card.id, { state: nextState, done: nextDone }, input.userId);
  }

  if (card.item) {
    await reconcileEmbeddedPostStage(db, portal, orgId, updatedCard, item, input.stage, now, input.userId);
  }

  const isPostApprovalStage = input.stage === "approved" || input.stage === "scheduled" || input.stage === "posted";
  const isRecordingApproval = input.stage === "approved" || Boolean(channel);

  let approvalChannel: PortalApprovalChannel | null = existingWorkflow?.approvalChannel ?? null;
  let approvalNote: string | null = existingWorkflow?.approvalNote ?? null;
  let approvedByUserId: string | null = existingWorkflow?.approvedBy ?? null;
  let approvedAt: Date | null = existingWorkflow?.approvedAt ? new Date(existingWorkflow.approvedAt) : null;

  if (!isPostApprovalStage) {
    approvalChannel = null;
    approvalNote = null;
    approvedByUserId = null;
    approvedAt = null;
  } else if (isRecordingApproval) {
    approvalChannel = channel ?? (input.stage === "approved" ? approvalChannel : null);
    approvalNote = note ?? (input.stage === "approved" ? approvalNote : null);
    approvedByUserId = input.userId;
    approvedAt = now;
  }

  const deliveredByUserId = input.stage === "posted" ? input.userId : null;
  const deliveredAt = input.stage === "posted" ? now : null;

  await db
    .insert(portalCardWorkflow)
    .values({
      orgId,
      client: card.client,
      cardId: card.id,
      stage: input.stage,
      approvalChannel,
      approvalNote,
      approvedByUserId,
      approvedAt,
      deliveredByUserId,
      deliveredAt,
      updatedByUserId: input.userId,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [portalCardWorkflow.orgId, portalCardWorkflow.cardId],
      set: {
        client: card.client,
        stage: input.stage,
        approvalChannel,
        approvalNote,
        approvedByUserId,
        approvedAt,
        deliveredByUserId,
        deliveredAt,
        updatedByUserId: input.userId,
        updatedAt: now,
      },
    });

  const movedIntoApproval =
    input.stage === "approved" &&
    (Boolean(channel) || (fromStage !== "approved" && fromStage !== "scheduled" && fromStage !== "posted"));
  const eventKind: PortalCardEventKind =
    input.stage === "posted" ? "delivered" : movedIntoApproval ? "external_approved" : "stage_changed";

  await recordPortalCardEvent(db, {
    orgId,
    client: card.client,
    cardId: card.id,
    kind: eventKind,
    fromStage,
    toStage: input.stage,
    channel,
    note,
    byUserId: input.userId,
    createdAt: now,
  });

  const auditAction =
    eventKind === "delivered"
      ? "portal.card_delivered"
      : eventKind === "external_approved"
        ? "portal.card_external_approved"
        : "portal.card_stage_moved";
  await recordAudit(db, {
    orgId,
    ...actingFor(input.userId),
    action: auditAction,
    target: { type: "portal_card", id: card.id },
    details: {
      client: card.client,
      cardId: card.id,
      from: fromStage,
      to: input.stage,
      ...(channel ? { channel } : {}),
      ...(note ? { note } : {}),
    },
  });

  const workflow = (await cardWorkflowById(db, orgId, card.id)) ?? {
    cardId: card.id,
    client: card.client,
    stage: input.stage,
    approvalChannel,
    approvalNote,
    approvedBy: approvedByUserId,
    approvedByName: approvedByUserId === input.userId ? input.userName : null,
    approvedAt: approvedAt ? approvedAt.toISOString() : null,
    deliveredBy: deliveredByUserId,
    deliveredByName: deliveredByUserId === input.userId ? input.userName : null,
    deliveredAt: deliveredAt ? deliveredAt.toISOString() : null,
    updatedBy: input.userId,
    updatedAt: now.toISOString(),
  };

  return { card: updatedCard, fromStage, stage: input.stage, workflow };
}

/**
 * Keeps `portal_card_workflow` and `portal_card_events` consistent when legacy `PATCH /portal/cards/{cardId}` toggles
 * `done` or `state` directly (for example, the Done checkbox in a card's header).
 */
export async function syncPortalWorkflowOnCardPatch(
  db: Database,
  orgId: string,
  input: {
    before: PortalCard;
    after: PortalCard;
    patchState?: PortalCardState;
    patchDone?: boolean;
    userId: string;
  },
): Promise<void> {
  const { before, after, patchState, patchDone, userId } = input;
  if (before.material || before.finance) return;
  const doneChanged = patchDone !== undefined && patchDone !== before.done;
  const stateChanged = patchState !== undefined && patchState !== before.state;
  if (!doneChanged && !stateChanged) return;

  const existing = await cardWorkflowById(db, orgId, after.id);
  const fromStage: PortalColumn = existing?.stage ?? (before.done ? "posted" : before.state);
  const toStage: PortalColumn = doneChanged ? (patchDone ? "posted" : after.state) : after.state;
  const now = new Date();

  if (toStage === "posted") {
    await db
      .insert(portalCardWorkflow)
      .values({
        orgId,
        client: after.client,
        cardId: after.id,
        stage: "posted",
        approvalChannel: existing?.approvalChannel ?? null,
        approvalNote: existing?.approvalNote ?? null,
        approvedByUserId: existing?.approvedBy ?? null,
        approvedAt: existing?.approvedAt ? new Date(existing.approvedAt) : null,
        deliveredByUserId: userId,
        deliveredAt: now,
        updatedByUserId: userId,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [portalCardWorkflow.orgId, portalCardWorkflow.cardId],
        set: {
          stage: "posted",
          deliveredByUserId: userId,
          deliveredAt: now,
          updatedByUserId: userId,
          updatedAt: now,
        },
      });
  } else if (existing) {
    await db
      .update(portalCardWorkflow)
      .set({
        stage: toStage,
        deliveredByUserId: null,
        deliveredAt: null,
        updatedByUserId: userId,
        updatedAt: now,
      })
      .where(and(eq(portalCardWorkflow.orgId, orgId), eq(portalCardWorkflow.cardId, after.id)));
  }

  await recordPortalCardEvent(db, {
    orgId,
    client: after.client,
    cardId: after.id,
    kind: toStage === "posted" ? "delivered" : "stage_changed",
    fromStage,
    toStage,
    byUserId: userId,
    createdAt: now,
  });
}
