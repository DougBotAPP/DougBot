import type { KanbanBoard, KanbanCard, KanbanCardPatch, KanbanColor } from "./types";

/**
 * Pure rules of boards (docs/adr/doug-0050-boards.md), the same for the web and the phone: the templates a new board
 * starts from and what a move looks like before the server answers.
 */

/** A new board's starting point; each list's words are the app's (`kanban.templates.<id>.<list>`). */
export interface KanbanTemplate {
  id: "schedule" | "actions" | "content" | "blank";
  /** Keys of its lists, in order. */
  lists: readonly string[];
  /** Keys of its labels and their colors. */
  labels: readonly { key: string; color: KanbanColor }[];
}

export const KANBAN_TEMPLATES: readonly KanbanTemplate[] = [
  {
    id: "schedule",
    lists: ["week1", "week2", "week3", "week4"],
    labels: [
      { key: "priority", color: "red" },
      { key: "meeting", color: "blue" },
      { key: "delivery", color: "green" },
    ],
  },
  {
    id: "actions",
    lists: ["todo", "doing", "done"],
    labels: [
      { key: "urgent", color: "red" },
      { key: "waiting", color: "yellow" },
    ],
  },
  {
    id: "content",
    lists: ["ideas", "making", "approval", "scheduled", "posted"],
    labels: [
      { key: "reel", color: "purple" },
      { key: "carousel", color: "blue" },
      { key: "story", color: "orange" },
    ],
  },
  { id: "blank", lists: [], labels: [] },
];

/** The board with one card moved to `listId` at `index` (the end when absent), positions renumbered. */
export function moveCardIn(board: KanbanBoard, cardId: string, listId: string, index?: number): KanbanBoard {
  let card: KanbanCard | undefined;
  for (const l of board.lists) card ??= l.cards.find((c) => c.id === cardId);
  if (!card || !board.lists.some((l) => l.id === listId)) return board;
  const moved = { ...card, listId };
  return {
    ...board,
    lists: board.lists.map((l) => {
      const rest = l.cards.filter((c) => c.id !== cardId);
      if (l.id !== listId) return rest.length === l.cards.length ? l : { ...l, cards: renumber(rest) };
      const at = index === undefined ? rest.length : Math.max(0, Math.min(rest.length, index));
      return { ...l, cards: renumber([...rest.slice(0, at), moved, ...rest.slice(at)]) };
    }),
  };
}

/** The board with one list moved to `index`. */
export function moveListIn(board: KanbanBoard, listId: string, index: number): KanbanBoard {
  const list = board.lists.find((l) => l.id === listId);
  if (!list) return board;
  const rest = board.lists.filter((l) => l.id !== listId);
  const at = Math.max(0, Math.min(rest.length, index));
  return { ...board, lists: renumber([...rest.slice(0, at), list, ...rest.slice(at)]) };
}

/** The board with a card's fields changed in place (a move goes through `moveCardIn`). */
export function patchCardIn(board: KanbanBoard, cardId: string, patch: KanbanCardPatch): KanbanBoard {
  const { listId, position, checklist, ...rest } = patch;
  let next: KanbanBoard = {
    ...board,
    lists: board.lists.map((l) => ({
      ...l,
      cards: l.cards.map((c) =>
        c.id === cardId
          ? {
              ...c,
              ...rest,
              ...(checklist && {
                checklist: checklist.map((i, n) => ({ id: i.id ?? `new-${n}`, text: i.text, done: i.done === true })),
              }),
            }
          : c,
      ),
    })),
  };
  if (listId !== undefined || position !== undefined) {
    const current = board.lists.find((l) => l.cards.some((c) => c.id === cardId));
    next = moveCardIn(next, cardId, listId ?? current?.id ?? "", position);
  }
  return next;
}

/** A card wherever it is on the board. */
export function cardOf(board: KanbanBoard | undefined, cardId: string): KanbanCard | undefined {
  for (const l of board?.lists ?? []) {
    const card = l.cards.find((c) => c.id === cardId);
    if (card) return card;
  }
  return undefined;
}

/** "3/5" of a checklist, or null when it has none. */
export function checklistCount(card: Pick<KanbanCard, "checklist">): { done: number; total: number } | null {
  if (!card.checklist.length) return null;
  return { done: card.checklist.filter((i) => i.done).length, total: card.checklist.length };
}

/** Whether a due day is past (`late`), today or tomorrow (`soon`), in the viewer's own day. */
export function dueState(due: string | null, done: boolean, now = new Date()): "late" | "soon" | "later" | null {
  if (!due) return null;
  if (done) return "later";
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const next = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, "0")}-${String(tomorrow.getDate()).padStart(2, "0")}`;
  if (due < today) return "late";
  if (due === today || due === next) return "soon";
  return "later";
}

function renumber<T extends { position: number }>(items: T[]): T[] {
  return items.map((item, position) => (item.position === position ? item : { ...item, position }));
}
