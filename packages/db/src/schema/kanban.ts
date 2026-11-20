import { boolean, index, integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { organizations } from "./tenancy";

/**
 * Boards (Quadros, docs/adr/doug-0050-boards.md): a workspace's own Trello-like boards, lists of cards that every member
 * and agent of it sees and edits, for a strategic schedule, an action board or whatever the team needs. Created by
 * `EXTRA_COLUMNS` (`packages/db/src/client.ts`), outside the numbered migrations, as every table of this instance's
 * own features.
 */

/** A label of a board's: a name and one of the kit's colors. */
export interface KanbanLabel {
  id: string;
  name: string;
  color: string;
}

/** Who a card is with: a person or an agent of the workspace. */
export interface KanbanMember {
  type: "person" | "agent";
  id: string;
}

export interface KanbanCheckItem {
  id: string;
  text: string;
  done: boolean;
}

export interface KanbanComment {
  id: string;
  by: KanbanMember;
  text: string;
  /** Epoch milliseconds. */
  at: number;
}

export const kanbanBoards = pgTable(
  "kanban_boards",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text().notNull(),
    description: text().notNull().default(""),
    labels: jsonb().$type<KanbanLabel[]>().notNull().default([]),
    createdByType: text().$type<"person" | "agent">().notNull(),
    createdById: text().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("kanban_boards_org").on(t.orgId, t.updatedAt)],
);

export const kanbanLists = pgTable(
  "kanban_lists",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    boardId: uuid()
      .notNull()
      .references(() => kanbanBoards.id, { onDelete: "cascade" }),
    name: text().notNull(),
    /** Its place on the board: lower first. */
    position: integer().notNull().default(0),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("kanban_lists_board").on(t.boardId, t.position)],
);

export const kanbanCards = pgTable(
  "kanban_cards",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    boardId: uuid()
      .notNull()
      .references(() => kanbanBoards.id, { onDelete: "cascade" }),
    listId: uuid()
      .notNull()
      .references(() => kanbanLists.id, { onDelete: "cascade" }),
    title: text().notNull(),
    description: text().notNull().default(""),
    /** Its place in the list: lower first. */
    position: integer().notNull().default(0),
    /** The day it is due (`YYYY-MM-DD`). */
    due: text(),
    /** Ids of the board's labels. */
    labels: jsonb().$type<string[]>().notNull().default([]),
    members: jsonb().$type<KanbanMember[]>().notNull().default([]),
    checklist: jsonb().$type<KanbanCheckItem[]>().notNull().default([]),
    comments: jsonb().$type<KanbanComment[]>().notNull().default([]),
    done: boolean().notNull().default(false),
    createdByType: text().$type<"person" | "agent">().notNull(),
    createdById: text().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("kanban_cards_list").on(t.listId, t.position), index("kanban_cards_board").on(t.boardId)],
);
