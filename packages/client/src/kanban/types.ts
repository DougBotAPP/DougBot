/** Boards (Quadros, docs/adr/doug-0050-boards.md): the workspace's own Trello-like boards. */

export type KanbanColor = "gray" | "red" | "orange" | "yellow" | "green" | "teal" | "blue" | "purple" | "pink";

export const KANBAN_COLORS: readonly KanbanColor[] = [
  "gray",
  "red",
  "orange",
  "yellow",
  "green",
  "teal",
  "blue",
  "purple",
  "pink",
];

export interface KanbanAuthor {
  type: "person" | "agent";
  id: string;
}

export interface KanbanLabel {
  id: string;
  name: string;
  color: KanbanColor | string;
}

export interface KanbanCheckItem {
  id: string;
  text: string;
  done: boolean;
}

export interface KanbanComment {
  id: string;
  by: KanbanAuthor;
  text: string;
  /** Epoch milliseconds. */
  at: number;
}

export interface KanbanCard {
  id: string;
  boardId: string;
  listId: string;
  title: string;
  description: string;
  position: number;
  /** `YYYY-MM-DD`. */
  due: string | null;
  /** Ids of the board's labels. */
  labels: string[];
  members: KanbanAuthor[];
  checklist: KanbanCheckItem[];
  comments: KanbanComment[];
  done: boolean;
  createdBy: KanbanAuthor;
  createdAt: string;
  updatedAt: string;
}

export interface KanbanList {
  id: string;
  name: string;
  position: number;
  cards: KanbanCard[];
}

export interface KanbanBoard {
  id: string;
  name: string;
  description: string;
  labels: KanbanLabel[];
  lists: KanbanList[];
  createdBy: KanbanAuthor;
  createdAt: string;
  updatedAt: string;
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

export interface KanbanLabelInput {
  id?: string;
  name: string;
  color: KanbanColor;
}

export interface CreateKanbanBoardInput {
  name: string;
  description?: string;
  /** The lists it starts with, in order. */
  lists?: string[];
  labels?: KanbanLabelInput[];
}

export interface UpdateKanbanBoardInput {
  name?: string;
  description?: string;
  labels?: KanbanLabelInput[];
}

export interface KanbanCardPatch {
  title?: string;
  description?: string;
  due?: string | null;
  labels?: string[];
  members?: KanbanAuthor[];
  checklist?: { id?: string; text: string; done?: boolean }[];
  done?: boolean;
  /** Moves it to this list of the same board. */
  listId?: string;
  /** Its place in its (new) list, 0 first; absent on a move: the end. */
  position?: number;
}

export interface CreateKanbanCardInput extends KanbanCardPatch {
  title: string;
  listId: string;
}
