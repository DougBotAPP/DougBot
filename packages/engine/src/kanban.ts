import type { PubSub } from "@dougbot/adapters";
import { and, asc, type Database, eq, inArray, schema, sql } from "@dougbot/db";
import { recordAudit } from "./audit";
import { ForbiddenError, NotFoundError, ValidationError } from "./errors";
import { publishListChanged } from "./events";
import { fireKanbanCardCreated, fireKanbanCardUpdated } from "./kanban-events";
import { can, requireActiveMembership } from "./organizations";

/**
 * Boards (Quadros, docs/adr/doug-0050-boards.md): a workspace's own Trello-like boards. Every member who may post sees
 * and edits every board (a strategic schedule, an action board: the team's shared plan, not anyone's private list),
 * and so does every agent of the workspace through its tools. Lists and cards keep a `position`; a move rewrites the
 * positions of the list it lands in, so the order is always 0..n-1 there.
 */

const { kanbanBoards, kanbanLists, kanbanCards, agents } = schema;

type KanbanLabel = schema.KanbanLabel;
type KanbanMember = schema.KanbanMember;
type KanbanCheckItem = schema.KanbanCheckItem;
type KanbanComment = schema.KanbanComment;

export const KANBAN_LIMITS = {
  boards: 500,
  lists: 60,
  cards: 3000,
  name: 120,
  title: 500,
  description: 20_000,
  labels: 30,
  checklist: 200,
  checkText: 500,
  comments: 1000,
  comment: 5000,
  members: 50,
} as const;

/** The kit's label colors (`packages/ui` tones), the only ones a board stores. */
export const KANBAN_COLORS = ["gray", "red", "orange", "yellow", "green", "teal", "blue", "purple", "pink"] as const;

export type KanbanActor = { type: "person"; userId: string } | { type: "agent"; agentId: string };

export interface KanbanDeps {
  db: Database;
  pubsub?: PubSub;
}

export interface KanbanAuthor {
  type: "person" | "agent";
  id: string;
}

export interface KanbanCardView {
  id: string;
  boardId: string;
  listId: string;
  title: string;
  description: string;
  position: number;
  due: string | null;
  labels: string[];
  members: KanbanMember[];
  checklist: KanbanCheckItem[];
  comments: KanbanComment[];
  done: boolean;
  createdBy: KanbanAuthor;
  createdAt: string;
  updatedAt: string;
}

export interface KanbanListView {
  id: string;
  name: string;
  position: number;
  cards: KanbanCardView[];
}

export interface KanbanBoardSummary {
  id: string;
  name: string;
  description: string;
  lists: number;
  cards: number;
  done: number;
  createdBy: KanbanAuthor;
  createdAt: string;
  updatedAt: string;
}

export interface KanbanBoardView extends Omit<KanbanBoardSummary, "lists" | "cards" | "done"> {
  labels: KanbanLabel[];
  lists: KanbanListView[];
}

type CardRow = typeof kanbanCards.$inferSelect;
type BoardRow = typeof kanbanBoards.$inferSelect;

const authorOf = (actor: KanbanActor): KanbanAuthor =>
  actor.type === "person" ? { type: "person", id: actor.userId } : { type: "agent", id: actor.agentId };

const cardView = (c: CardRow): KanbanCardView => ({
  id: c.id,
  boardId: c.boardId,
  listId: c.listId,
  title: c.title,
  description: c.description,
  position: c.position,
  due: c.due,
  labels: c.labels,
  members: c.members,
  checklist: c.checklist,
  comments: c.comments,
  done: c.done,
  createdBy: { type: c.createdByType, id: c.createdById },
  createdAt: c.createdAt.toISOString(),
  updatedAt: c.updatedAt.toISOString(),
});

const oneLine = (raw: string, max: number, what: string) => {
  const text = raw
    .replace(/[\p{Cc}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max)
    .trim();
  if (!text) throw new ValidationError(`Give the ${what} a name`, "kanban.name");
  return text;
};

const longText = (raw: string, max: number) => raw.replace(/\r\n?/g, "\n").slice(0, max);

const DUE = /^\d{4}-\d{2}-\d{2}$/;
function cleanDue(due: string | null | undefined): string | null {
  if (due === null || due === undefined || due === "") return null;
  if (!DUE.test(due) || Number.isNaN(Date.parse(`${due}T00:00:00Z`)))
    throw new ValidationError("A due date is a day, YYYY-MM-DD", "kanban.due");
  return due;
}

const newId = () => Bun.randomUUIDv7();

/** Who may read: any active member, or an agent of this workspace. */
async function mayRead(db: Database, actor: KanbanActor, orgId: string) {
  if (actor.type === "person") {
    await requireActiveMembership(db, actor.userId, orgId);
    return;
  }
  const [agent] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.id, actor.agentId), eq(agents.orgId, orgId)));
  if (!agent) throw new ForbiddenError();
}

/** Who may change: a member who may post (a read-only guest only looks), or an agent of this workspace. */
async function mayChange(db: Database, actor: KanbanActor, orgId: string) {
  if (actor.type === "person") {
    const membership = await requireActiveMembership(db, actor.userId, orgId);
    if (!can(membership, "post")) throw new ForbiddenError();
    return;
  }
  await mayRead(db, actor, orgId);
}

async function boardRow(db: Database, orgId: string, boardId: string): Promise<BoardRow> {
  const [row] = await db
    .select()
    .from(kanbanBoards)
    .where(and(eq(kanbanBoards.id, boardId), eq(kanbanBoards.orgId, orgId)));
  if (!row) throw new NotFoundError("Board not found", "kanban.not_found");
  return row;
}

async function touched(deps: KanbanDeps, orgId: string, boardId: string) {
  await deps.db.update(kanbanBoards).set({ updatedAt: new Date() }).where(eq(kanbanBoards.id, boardId));
  await publishListChanged(deps.pubsub, orgId, "kanban");
}

// ── Boards ────────────────────────────────────────────────────────────────────────────────────────────────────────

export async function listBoards(db: Database, actor: KanbanActor, orgId: string): Promise<KanbanBoardSummary[]> {
  await mayRead(db, actor, orgId);
  const rows = await db
    .select({
      board: kanbanBoards,
      // Named in full: Drizzle writes a lone table's columns without it, which the subquery would read as its own.
      lists: sql<number>`(select count(*)::int from "kanban_lists" l where l.board_id = "kanban_boards"."id")`,
      cards: sql<number>`(select count(*)::int from "kanban_cards" c where c.board_id = "kanban_boards"."id")`,
      done: sql<number>`(select count(*)::int from "kanban_cards" c where c.board_id = "kanban_boards"."id" and c.done)`,
    })
    .from(kanbanBoards)
    .where(eq(kanbanBoards.orgId, orgId))
    .orderBy(sql`${kanbanBoards.updatedAt} desc`);
  return rows.map(({ board: b, lists, cards, done }) => ({
    id: b.id,
    name: b.name,
    description: b.description,
    lists: Number(lists),
    cards: Number(cards),
    done: Number(done),
    createdBy: { type: b.createdByType, id: b.createdById },
    createdAt: b.createdAt.toISOString(),
    updatedAt: b.updatedAt.toISOString(),
  }));
}

export async function getBoard(
  db: Database,
  actor: KanbanActor,
  orgId: string,
  boardId: string,
): Promise<KanbanBoardView> {
  await mayRead(db, actor, orgId);
  const board = await boardRow(db, orgId, boardId);
  const [lists, cards] = await Promise.all([
    db
      .select()
      .from(kanbanLists)
      .where(eq(kanbanLists.boardId, boardId))
      .orderBy(asc(kanbanLists.position), asc(kanbanLists.createdAt)),
    db
      .select()
      .from(kanbanCards)
      .where(eq(kanbanCards.boardId, boardId))
      .orderBy(asc(kanbanCards.position), asc(kanbanCards.createdAt)),
  ]);
  return {
    id: board.id,
    name: board.name,
    description: board.description,
    labels: board.labels,
    createdBy: { type: board.createdByType, id: board.createdById },
    createdAt: board.createdAt.toISOString(),
    updatedAt: board.updatedAt.toISOString(),
    lists: lists.map((l) => ({
      id: l.id,
      name: l.name,
      position: l.position,
      cards: cards.filter((c) => c.listId === l.id).map(cardView),
    })),
  };
}

export interface CreateBoardInput {
  name: string;
  description?: string;
  /** The lists it starts with, in order (a template's, named in the person's language by the app). */
  lists?: string[];
  labels?: { name: string; color: string }[];
}

export async function createBoard(
  deps: KanbanDeps,
  actor: KanbanActor,
  orgId: string,
  input: CreateBoardInput,
): Promise<KanbanBoardView> {
  const { db } = deps;
  await mayChange(db, actor, orgId);
  const [count] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(kanbanBoards)
    .where(eq(kanbanBoards.orgId, orgId));
  if (Number(count?.n ?? 0) >= KANBAN_LIMITS.boards)
    throw new ValidationError("This workspace has too many boards", "kanban.limit");
  const author = authorOf(actor);
  const id = newId();
  const lists = (input.lists ?? []).slice(0, KANBAN_LIMITS.lists).map((n) => oneLine(n, KANBAN_LIMITS.name, "list"));
  await db.transaction(async (tx) => {
    await tx.insert(kanbanBoards).values({
      id,
      orgId,
      name: oneLine(input.name, KANBAN_LIMITS.name, "board"),
      description: longText(input.description ?? "", KANBAN_LIMITS.description),
      labels: cleanLabels(input.labels ?? []),
      createdByType: author.type,
      createdById: author.id,
    });
    if (lists.length)
      await tx
        .insert(kanbanLists)
        .values(lists.map((name, position) => ({ id: newId(), orgId, boardId: id, name, position })));
    await recordAudit(tx, {
      orgId,
      actor: author,
      action: "kanban.board_created",
      target: { type: "kanban_board", id },
    });
  });
  await publishListChanged(deps.pubsub, orgId, "kanban");
  return getBoard(db, actor, orgId, id);
}

function cleanLabels(labels: { id?: string; name: string; color: string }[]): KanbanLabel[] {
  return labels.slice(0, KANBAN_LIMITS.labels).map((l) => ({
    id: l.id && /^[\w-]{1,64}$/.test(l.id) ? l.id : newId(),
    name: l.name.replace(/\s+/g, " ").trim().slice(0, 60),
    color: (KANBAN_COLORS as readonly string[]).includes(l.color) ? l.color : "gray",
  }));
}

export async function updateBoard(
  deps: KanbanDeps,
  actor: KanbanActor,
  orgId: string,
  boardId: string,
  patch: { name?: string; description?: string; labels?: { id?: string; name: string; color: string }[] },
): Promise<KanbanBoardView> {
  const { db } = deps;
  await mayChange(db, actor, orgId);
  const board = await boardRow(db, orgId, boardId);
  const labels = patch.labels === undefined ? undefined : cleanLabels(patch.labels);
  await db
    .update(kanbanBoards)
    .set({
      ...(patch.name !== undefined && { name: oneLine(patch.name, KANBAN_LIMITS.name, "board") }),
      ...(patch.description !== undefined && {
        description: longText(patch.description, KANBAN_LIMITS.description),
      }),
      ...(labels !== undefined && { labels }),
      updatedAt: new Date(),
    })
    .where(eq(kanbanBoards.id, board.id));
  // A label taken off the board leaves its cards too.
  if (labels !== undefined) {
    const kept = new Set(labels.map((l) => l.id));
    const gone = board.labels.filter((l) => !kept.has(l.id)).map((l) => l.id);
    for (const id of gone)
      await db
        .update(kanbanCards)
        .set({ labels: sql`${kanbanCards.labels} - ${id}::text` })
        .where(and(eq(kanbanCards.boardId, board.id), sql`${kanbanCards.labels} ? ${id}::text`));
  }
  await publishListChanged(deps.pubsub, orgId, "kanban");
  return getBoard(db, actor, orgId, boardId);
}

export async function deleteBoard(deps: KanbanDeps, actor: KanbanActor, orgId: string, boardId: string) {
  const { db } = deps;
  await mayChange(db, actor, orgId);
  const board = await boardRow(db, orgId, boardId);
  await db.transaction(async (tx) => {
    await tx.delete(kanbanBoards).where(eq(kanbanBoards.id, board.id));
    await recordAudit(tx, {
      orgId,
      actor: authorOf(actor),
      action: "kanban.board_deleted",
      target: { type: "kanban_board", id: board.id },
      details: { name: board.name },
    });
  });
  await publishListChanged(deps.pubsub, orgId, "kanban");
}

// ── Lists ─────────────────────────────────────────────────────────────────────────────────────────────────────────

async function listRow(db: Database, orgId: string, listId: string) {
  const [row] = await db
    .select()
    .from(kanbanLists)
    .where(and(eq(kanbanLists.id, listId), eq(kanbanLists.orgId, orgId)));
  if (!row) throw new NotFoundError("List not found", "kanban.not_found");
  return row;
}

/** Puts `id` at `index` among `ids` (clamped) and returns the new order. */
function placed(ids: string[], id: string, index: number | undefined): string[] {
  const rest = ids.filter((x) => x !== id);
  const at = index === undefined ? rest.length : Math.max(0, Math.min(rest.length, Math.floor(index)));
  return [...rest.slice(0, at), id, ...rest.slice(at)];
}

export async function createList(
  deps: KanbanDeps,
  actor: KanbanActor,
  orgId: string,
  boardId: string,
  input: { name: string; position?: number },
): Promise<KanbanListView> {
  const { db } = deps;
  await mayChange(db, actor, orgId);
  await boardRow(db, orgId, boardId);
  const existing = await db
    .select({ id: kanbanLists.id })
    .from(kanbanLists)
    .where(eq(kanbanLists.boardId, boardId))
    .orderBy(asc(kanbanLists.position), asc(kanbanLists.createdAt));
  if (existing.length >= KANBAN_LIMITS.lists)
    throw new ValidationError("This board has too many lists", "kanban.limit");
  const id = newId();
  const name = oneLine(input.name, KANBAN_LIMITS.name, "list");
  const order = placed(
    existing.map((l) => l.id),
    id,
    input.position,
  );
  await db.transaction(async (tx) => {
    await tx.insert(kanbanLists).values({ id, orgId, boardId, name, position: order.indexOf(id) });
    await renumber(tx, kanbanLists, order, id);
  });
  await touched(deps, orgId, boardId);
  return { id, name, position: order.indexOf(id), cards: [] };
}

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** Writes positions 0..n-1 in `order` (skipping `except`, written already). */
async function renumber(tx: Tx, table: typeof kanbanLists | typeof kanbanCards, order: string[], except?: string) {
  for (const [position, id] of order.entries())
    if (id !== except) await tx.update(table).set({ position }).where(eq(table.id, id));
}

export async function updateList(
  deps: KanbanDeps,
  actor: KanbanActor,
  orgId: string,
  listId: string,
  patch: { name?: string; position?: number },
) {
  const { db } = deps;
  await mayChange(db, actor, orgId);
  const list = await listRow(db, orgId, listId);
  await db.transaction(async (tx) => {
    if (patch.name !== undefined)
      await tx
        .update(kanbanLists)
        .set({ name: oneLine(patch.name, KANBAN_LIMITS.name, "list") })
        .where(eq(kanbanLists.id, list.id));
    if (patch.position !== undefined) {
      const ids = await tx
        .select({ id: kanbanLists.id })
        .from(kanbanLists)
        .where(eq(kanbanLists.boardId, list.boardId))
        .orderBy(asc(kanbanLists.position), asc(kanbanLists.createdAt));
      await renumber(
        tx,
        kanbanLists,
        placed(
          ids.map((l) => l.id),
          list.id,
          patch.position,
        ),
      );
    }
  });
  await touched(deps, orgId, list.boardId);
}

/** Deletes a list and its cards. */
export async function deleteList(deps: KanbanDeps, actor: KanbanActor, orgId: string, listId: string) {
  const { db } = deps;
  await mayChange(db, actor, orgId);
  const list = await listRow(db, orgId, listId);
  await db.delete(kanbanLists).where(eq(kanbanLists.id, list.id));
  await touched(deps, orgId, list.boardId);
}

// ── Cards ─────────────────────────────────────────────────────────────────────────────────────────────────────────

async function cardRow(db: Database, orgId: string, cardId: string) {
  const [row] = await db
    .select()
    .from(kanbanCards)
    .where(and(eq(kanbanCards.id, cardId), eq(kanbanCards.orgId, orgId)));
  if (!row) throw new NotFoundError("Card not found", "kanban.not_found");
  return row;
}

export interface CardInput {
  title?: string;
  description?: string;
  due?: string | null;
  labels?: string[];
  members?: KanbanMember[];
  checklist?: { id?: string; text: string; done?: boolean }[];
  done?: boolean;
  /** Moves it to this list (of the same board). */
  listId?: string;
  /** Its place in its (new) list; absent on a move: the end. */
  position?: number;
}

function cleanChecklist(items: { id?: string; text: string; done?: boolean }[]): KanbanCheckItem[] {
  return items.slice(0, KANBAN_LIMITS.checklist).flatMap((i) => {
    const text = i.text.replace(/\s+/g, " ").trim().slice(0, KANBAN_LIMITS.checkText);
    return text ? [{ id: i.id && /^[\w-]{1,64}$/.test(i.id) ? i.id : newId(), text, done: i.done === true }] : [];
  });
}

async function cleanMembers(db: Database, orgId: string, members: KanbanMember[]): Promise<KanbanMember[]> {
  const unique = members
    .filter((m, i) => members.findIndex((o) => o.type === m.type && o.id === m.id) === i)
    .slice(0, KANBAN_LIMITS.members);
  const people = unique.filter((m) => m.type === "person").map((m) => m.id);
  const bots = unique.filter((m) => m.type === "agent").map((m) => m.id);
  const [okPeople, okAgents] = await Promise.all([
    people.length
      ? db
          .select({ id: schema.organizationMembers.userId })
          .from(schema.organizationMembers)
          .where(and(eq(schema.organizationMembers.orgId, orgId), inArray(schema.organizationMembers.userId, people)))
      : [],
    bots.length
      ? db
          .select({ id: agents.id })
          .from(agents)
          .where(
            and(
              eq(agents.orgId, orgId),
              inArray(
                agents.id,
                bots.filter((b) => /^[0-9a-f-]{36}$/i.test(b)),
              ),
            ),
          )
      : [],
  ]);
  const ok = new Set([...okPeople.map((p) => `person:${p.id}`), ...okAgents.map((a) => `agent:${a.id}`)]);
  return unique.filter((m) => ok.has(`${m.type}:${m.id}`));
}

async function cardFields(db: Database, orgId: string, board: BoardRow, input: CardInput) {
  const known = new Set(board.labels.map((l) => l.id));
  return {
    ...(input.title !== undefined && { title: oneLine(input.title, KANBAN_LIMITS.title, "card") }),
    ...(input.description !== undefined && { description: longText(input.description, KANBAN_LIMITS.description) }),
    ...(input.due !== undefined && { due: cleanDue(input.due) }),
    ...(input.labels !== undefined && { labels: [...new Set(input.labels.filter((l) => known.has(l)))] }),
    ...(input.members !== undefined && { members: await cleanMembers(db, orgId, input.members) }),
    ...(input.checklist !== undefined && { checklist: cleanChecklist(input.checklist) }),
    ...(input.done !== undefined && { done: input.done }),
  };
}

async function cardIdsOf(tx: Tx, listId: string) {
  const rows = await tx
    .select({ id: kanbanCards.id })
    .from(kanbanCards)
    .where(eq(kanbanCards.listId, listId))
    .orderBy(asc(kanbanCards.position), asc(kanbanCards.createdAt));
  return rows.map((r) => r.id);
}

export async function createCard(
  deps: KanbanDeps,
  actor: KanbanActor,
  orgId: string,
  boardId: string,
  input: CardInput & { title: string; listId: string },
): Promise<KanbanCardView> {
  const { db } = deps;
  await mayChange(db, actor, orgId);
  const board = await boardRow(db, orgId, boardId);
  const list = await listRow(db, orgId, input.listId);
  if (list.boardId !== board.id) throw new ValidationError("That list is on another board", "kanban.list");
  const [count] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(kanbanCards)
    .where(eq(kanbanCards.boardId, board.id));
  if (Number(count?.n ?? 0) >= KANBAN_LIMITS.cards)
    throw new ValidationError("This board has too many cards", "kanban.limit");
  const author = authorOf(actor);
  const id = newId();
  const fields = await cardFields(db, orgId, board, input);
  await db.transaction(async (tx) => {
    const order = placed(await cardIdsOf(tx, list.id), id, input.position);
    await tx.insert(kanbanCards).values({
      id,
      orgId,
      boardId: board.id,
      listId: list.id,
      title: oneLine(input.title, KANBAN_LIMITS.title, "card"),
      ...fields,
      position: order.indexOf(id),
      createdByType: author.type,
      createdById: author.id,
    });
    await renumber(tx, kanbanCards, order, id);
  });
  await touched(deps, orgId, board.id);
  const view = cardView(await cardRow(db, orgId, id));
  await fireKanbanCardCreated(deps, actor, orgId, view);
  return view;
}

export async function getCard(db: Database, actor: KanbanActor, orgId: string, cardId: string) {
  await mayRead(db, actor, orgId);
  return cardView(await cardRow(db, orgId, cardId));
}

export async function updateCard(
  deps: KanbanDeps,
  actor: KanbanActor,
  orgId: string,
  cardId: string,
  patch: CardInput,
): Promise<KanbanCardView> {
  const { db } = deps;
  await mayChange(db, actor, orgId);
  const card = await cardRow(db, orgId, cardId);
  const board = await boardRow(db, orgId, card.boardId);
  const fields = await cardFields(db, orgId, board, patch);
  const target = patch.listId ?? card.listId;
  if (target !== card.listId) {
    const list = await listRow(db, orgId, target);
    if (list.boardId !== board.id) throw new ValidationError("That list is on another board", "kanban.list");
  }
  const moves = target !== card.listId || patch.position !== undefined;
  await db.transaction(async (tx) => {
    await tx
      .update(kanbanCards)
      .set({ ...fields, listId: target, updatedAt: new Date() })
      .where(eq(kanbanCards.id, card.id));
    if (moves) {
      const order = placed(await cardIdsOf(tx, target), card.id, patch.position);
      await renumber(tx, kanbanCards, order);
      if (target !== card.listId) await renumber(tx, kanbanCards, await cardIdsOf(tx, card.listId));
    }
  });
  await touched(deps, orgId, board.id);
  const view = cardView(await cardRow(db, orgId, card.id));
  await fireKanbanCardUpdated(deps, actor, orgId, card, view);
  return view;
}

export async function deleteCard(deps: KanbanDeps, actor: KanbanActor, orgId: string, cardId: string) {
  const { db } = deps;
  await mayChange(db, actor, orgId);
  const card = await cardRow(db, orgId, cardId);
  await db.delete(kanbanCards).where(eq(kanbanCards.id, card.id));
  await touched(deps, orgId, card.boardId);
}

export async function addCardComment(
  deps: KanbanDeps,
  actor: KanbanActor,
  orgId: string,
  cardId: string,
  text: string,
): Promise<KanbanCardView> {
  const { db } = deps;
  await mayChange(db, actor, orgId);
  const card = await cardRow(db, orgId, cardId);
  const body = longText(text, KANBAN_LIMITS.comment).trim();
  if (!body) throw new ValidationError("Write something", "kanban.comment");
  if (card.comments.length >= KANBAN_LIMITS.comments)
    throw new ValidationError("This card has too many comments", "kanban.limit");
  const comment: KanbanComment = { id: newId(), by: authorOf(actor), text: body, at: Date.now() };
  await db
    .update(kanbanCards)
    .set({ comments: sql`${kanbanCards.comments} || ${JSON.stringify([comment])}::jsonb`, updatedAt: new Date() })
    .where(eq(kanbanCards.id, card.id));
  await touched(deps, orgId, card.boardId);
  return cardView(await cardRow(db, orgId, card.id));
}

/** Only its author takes a comment back. */
export async function deleteCardComment(
  deps: KanbanDeps,
  actor: KanbanActor,
  orgId: string,
  cardId: string,
  commentId: string,
): Promise<KanbanCardView> {
  const { db } = deps;
  await mayChange(db, actor, orgId);
  const card = await cardRow(db, orgId, cardId);
  const comment = card.comments.find((c) => c.id === commentId);
  if (!comment) throw new NotFoundError("Comment not found", "kanban.not_found");
  const me = authorOf(actor);
  if (comment.by.type !== me.type || comment.by.id !== me.id) throw new ForbiddenError();
  await db
    .update(kanbanCards)
    .set({ comments: card.comments.filter((c) => c.id !== commentId), updatedAt: new Date() })
    .where(eq(kanbanCards.id, card.id));
  await touched(deps, orgId, card.boardId);
  return cardView(await cardRow(db, orgId, card.id));
}
