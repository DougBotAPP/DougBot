import { and, type Database, eq, inArray, schema, sql } from "@dougbot/db";
import { runAuthorityById } from "./authority";
import type { KanbanActor, KanbanCardView } from "./kanban";
import { kanbanSignals } from "./kanban-signals";
import { RONDA_DUE_SOON_MS, RONDA_KANBAN_STALE_HOURS } from "./ronda-changes";
import { fireRoutineEvent } from "./routines";

const { routineRuns, routines } = schema;

async function isUnattendedAgentChange(
  db: Database,
  orgId: string,
  actor: KanbanActor & { runId?: string },
): Promise<boolean> {
  if (actor.type === "person") return false;
  if (actor.runId) {
    const auth = await runAuthorityById(db, orgId, actor.runId).catch(() => null);
    return auth?.kind !== "person";
  }
  const [activeRoutine] = await db
    .select({ id: routineRuns.id })
    .from(routineRuns)
    .innerJoin(routines, eq(routines.id, routineRuns.routineId))
    .where(
      and(
        eq(routineRuns.orgId, orgId),
        eq(routines.agentId, actor.agentId),
        inArray(routineRuns.status, ["starting", "started"]),
      ),
    )
    .limit(1);
  return Boolean(activeRoutine);
}

type CreatedCard = Pick<KanbanCardView, "id" | "boardId" | "listId" | "title" | "due">;

/**
 * Fires `kanban.card_created` when a card is created by a person (or a person-backed agent run).
 * Isolated in `kanban-events.ts` to keep `kanban.ts` conflict-free.
 */
export async function fireKanbanCardCreated(
  deps: { db: Database },
  actor: KanbanActor & { runId?: string },
  orgId: string,
  created: CreatedCard | CreatedCard[],
): Promise<number> {
  if (await isUnattendedAgentChange(deps.db, orgId, actor)) return 0;
  const cards = Array.isArray(created) ? created : [created];
  // Imports with no subscriber need one lookup. Otherwise keep per-card delivery and deduplication.
  if (cards.length > 1) {
    const listeners = await deps.db
      .select({ id: routines.id })
      .from(routines)
      .where(
        and(
          eq(routines.orgId, orgId),
          eq(routines.active, true),
          sql`${routines.deletedAt} is null`,
          eq(routines.triggerType, "event"),
          eq(routines.event, "kanban.card_created"),
        ),
      )
      .limit(1)
      .catch(() => null);
    if (listeners?.length === 0) return 0;
  }
  let fired = 0;
  for (const card of cards)
    fired += await fireRoutineEvent(
      deps,
      orgId,
      "kanban.card_created",
      {
        summary: `New Kanban card "${card.title}" (card ${card.id}, board ${card.boardId}, list ${card.listId})`,
        cardId: card.id,
        boardId: card.boardId,
        listId: card.listId,
        title: card.title,
        due: card.due,
      },
      { dedupeKey: `kanban.card_created:${card.id}` },
    ).catch(() => 0);
  return fired;
}

/**
 * Fires `kanban.card_moved` when a card moves to another list, and `kanban.card_updated` when its content changes.
 */
export async function fireKanbanCardUpdated(
  deps: { db: Database },
  actor: KanbanActor & { runId?: string },
  orgId: string,
  before: {
    id: string;
    boardId: string;
    listId: string;
    title: string;
    description: string;
    due: string | null;
    done: boolean;
  },
  after: KanbanCardView,
): Promise<number> {
  if (await isUnattendedAgentChange(deps.db, orgId, actor)) return 0;
  let fired = 0;
  const moved = before.listId !== after.listId;
  if (moved) {
    fired += await fireRoutineEvent(
      deps,
      orgId,
      "kanban.card_moved",
      {
        summary: `Kanban card "${after.title}" moved from list ${before.listId} to ${after.listId} (card ${after.id})`,
        cardId: after.id,
        boardId: after.boardId,
        fromListId: before.listId,
        toListId: after.listId,
        title: after.title,
        due: after.due,
      },
      { dedupeKey: `kanban.card_moved:${after.id}:${after.listId}:${after.updatedAt}` },
    ).catch(() => 0);
  }
  const contentChanged =
    before.title !== after.title ||
    before.description !== after.description ||
    before.due !== after.due ||
    before.done !== after.done ||
    !moved;
  if (contentChanged) {
    fired += await fireRoutineEvent(
      deps,
      orgId,
      "kanban.card_updated",
      {
        summary: `Kanban card "${after.title}" updated (card ${after.id}, board ${after.boardId})`,
        cardId: after.id,
        boardId: after.boardId,
        listId: after.listId,
        title: after.title,
        due: after.due,
        done: after.done,
      },
      { dedupeKey: `kanban.card_updated:${after.id}:${after.updatedAt}` },
    ).catch(() => 0);
  }
  return fired;
}

/** Sweep subscribed workspaces only. The due day or stage entry scopes each dedupe key. */
export async function sweepKanbanRoutineEvents(
  deps: { db: Database },
  options: { now?: Date; defaultStaleHours?: number } = {},
): Promise<{ dueSoon: number; stale: number }> {
  const now = options.now ?? new Date();
  const defaultStaleHours = options.defaultStaleHours ?? RONDA_KANBAN_STALE_HOURS;

  const activeOrgs = await deps.db
    .selectDistinct({ orgId: routines.orgId, event: routines.event })
    .from(routines)
    .where(
      and(
        eq(routines.active, true),
        sql`${routines.deletedAt} is null`,
        eq(routines.triggerType, "event"),
        inArray(routines.event, ["kanban.card_due_soon", "kanban.card_stale"]),
      ),
    );
  if (activeOrgs.length === 0) return { dueSoon: 0, stale: 0 };

  const orgIds = [...new Set(activeOrgs.map((r) => r.orgId))];
  const wantsDueSoon = new Set(activeOrgs.filter((r) => r.event === "kanban.card_due_soon").map((r) => r.orgId));
  const wantsStale = new Set(activeOrgs.filter((r) => r.event === "kanban.card_stale").map((r) => r.orgId));

  const cards = await kanbanSignals(deps.db, { orgs: orgIds });

  let dueSoon = 0;
  let stale = 0;
  const nowMs = now.getTime();

  for (const c of cards) {
    const details = {
      cardId: c.id,
      boardId: c.board_id,
      boardName: c.board_name,
      listId: c.list_id,
      listName: c.list_name,
      title: c.title,
    };
    if (wantsDueSoon.has(c.org_id) && c.due) {
      const dueEnd = Date.parse(`${c.due}T23:59:59Z`);
      if (dueEnd >= nowMs && dueEnd <= nowMs + RONDA_DUE_SOON_MS) {
        dueSoon += await fireRoutineEvent(
          deps,
          c.org_id,
          "kanban.card_due_soon",
          {
            summary: `Kanban card "${c.title}" in [${c.board_name} / ${c.list_name}] is due on ${c.due} (card ${c.id})`,
            ...details,
            due: c.due,
          },
          { dedupeKey: `kanban.card_due_soon:${c.id}:${c.due}` },
        ).catch(() => 0);
      }
    }
    if (wantsStale.has(c.org_id)) {
      const stageAt =
        c.stage_entered_at instanceof Date ? c.stage_entered_at.getTime() : new Date(c.stage_entered_at).getTime();
      const hours =
        c.stale_after_hours !== null && Number(c.stale_after_hours) > 0
          ? Number(c.stale_after_hours)
          : defaultStaleHours;
      if (nowMs - stageAt >= hours * 3_600_000) {
        const stageWindow = Math.floor(stageAt / 1000);
        stale += await fireRoutineEvent(
          deps,
          c.org_id,
          "kanban.card_stale",
          {
            summary: `Kanban card "${c.title}" in [${c.board_name} / ${c.list_name}] has been stalled for over ${hours}h (card ${c.id})`,
            ...details,
            staleHours: hours,
          },
          { dedupeKey: `kanban.card_stale:${c.id}:${c.list_id}:${stageWindow}` },
        ).catch(() => 0);
      }
    }
  }

  return { dueSoon, stale };
}
