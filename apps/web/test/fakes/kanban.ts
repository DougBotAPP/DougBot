/**
 * Test fake — boards (Quadros, docs/adr/doug-0050-boards.md), the same shapes as the server's `…/kanban*`,
 * `…/kanban-lists/*` and `…/kanban-cards/*` routes. Empty until a test adds a board (`fake.addBoard`) or the app makes
 * one. Writes are logged (`log`); reads are not. Positions are renumbered as the server does: a card moved to
 * `position` lands at that index among the list's other cards, the end when absent.
 */
import type {
  ApiClient,
  KanbanAuthor,
  KanbanBoard,
  KanbanBoardSummary,
  KanbanCard,
  KanbanCardPatch,
  KanbanList,
} from "@dougbot/client";
import { ApiError } from "@dougbot/client";
import { clone, mockId } from "./context";

export interface FakeKanban {
  client: ApiClient["kanban"];
  boards: KanbanBoard[];
  /** A board with its lists (names) and cards (each `[listIndex, partial card]`). */
  addBoard(input: {
    id?: string;
    name: string;
    description?: string;
    lists?: string[];
    labels?: { id?: string; name: string; color: string }[];
    cards?: [number, Partial<KanbanCard> & { title: string }][];
  }): KanbanBoard;
}

const notFound = () => new ApiError(404, "kanban.not_found", "Not found");

export function createFakeKanban(
  log: (method: string, ...args: unknown[]) => void,
  now: () => Date,
  me: () => string | null,
): FakeKanban {
  const boards: KanbanBoard[] = [];
  const by = (): KanbanAuthor => ({ type: "person", id: me() ?? "u-me" });
  const stamp = () => now().toISOString();
  const boardOf = (id: string) => {
    const board = boards.find((b) => b.id === id);
    if (!board) throw notFound();
    return board;
  };
  const listOf = (id: string) => {
    for (const b of boards) {
      const list = b.lists.find((l) => l.id === id);
      if (list) return { board: b, list };
    }
    throw notFound();
  };
  const cardOf = (id: string) => {
    for (const b of boards)
      for (const l of b.lists) {
        const card = l.cards.find((c) => c.id === id);
        if (card) return { board: b, list: l, card };
      }
    throw notFound();
  };
  const renumber = <T extends { position: number }>(items: T[]) =>
    items.forEach((item, i) => {
      item.position = i;
    });
  const touch = (b: KanbanBoard) => {
    b.updatedAt = stamp();
  };
  const summary = (b: KanbanBoard): KanbanBoardSummary => {
    const cards = b.lists.flatMap((l) => l.cards);
    return {
      id: b.id,
      name: b.name,
      description: b.description,
      lists: b.lists.length,
      cards: cards.length,
      done: cards.filter((c) => c.done).length,
      createdBy: b.createdBy,
      createdAt: b.createdAt,
      updatedAt: b.updatedAt,
    };
  };
  const newCard = (board: KanbanBoard, list: KanbanList, fields: Partial<KanbanCard> & { title: string }) => {
    const card: KanbanCard = {
      id: mockId("kcard"),
      boardId: board.id,
      listId: list.id,
      description: "",
      position: list.cards.length,
      due: null,
      labels: [],
      members: [],
      checklist: [],
      comments: [],
      done: false,
      createdBy: by(),
      createdAt: stamp(),
      updatedAt: stamp(),
      ...fields,
    };
    list.cards.push(card);
    return card;
  };
  const patchCard = (cardId: string, patch: KanbanCardPatch) => {
    const { board, list, card } = cardOf(cardId);
    const { listId, position, checklist, ...rest } = patch;
    Object.assign(card, rest);
    if (checklist)
      card.checklist = checklist.map((i) => ({ id: i.id ?? mockId("kcheck"), text: i.text, done: i.done === true }));
    if (listId !== undefined || position !== undefined) {
      const to = listId ? board.lists.find((l) => l.id === listId) : list;
      if (!to) throw new ApiError(400, "kanban.list", "That list is on another board");
      list.cards = list.cards.filter((c) => c.id !== card.id);
      renumber(list.cards);
      const at = position === undefined ? to.cards.length : Math.max(0, Math.min(to.cards.length, position));
      card.listId = to.id;
      to.cards.splice(at, 0, card);
      renumber(to.cards);
    }
    card.updatedAt = stamp();
    touch(board);
    return clone(card);
  };

  const fake: FakeKanban = {
    boards,
    addBoard(input) {
      const board: KanbanBoard = {
        id: input.id ?? mockId("kboard"),
        name: input.name,
        description: input.description ?? "",
        labels: (input.labels ?? []).map((l) => ({ id: l.id ?? mockId("klabel"), name: l.name, color: l.color })),
        lists: [],
        createdBy: by(),
        createdAt: stamp(),
        updatedAt: stamp(),
      };
      board.lists = (input.lists ?? []).map((name, position) => ({ id: mockId("klist"), name, position, cards: [] }));
      for (const [at, fields] of input.cards ?? []) {
        const list = board.lists[at];
        if (list) newCard(board, list, fields);
      }
      boards.push(board);
      return board;
    },
    client: {
      list: async () => ({ boards: boards.map(summary) }),
      get: async (_orgId, id) => clone(boardOf(id)),
      create: async (orgId, input) => {
        log("kanban.create", orgId, input);
        return clone(fake.addBoard({ name: input.name, lists: input.lists, labels: input.labels }));
      },
      update: async (orgId, id, patch) => {
        log("kanban.update", orgId, id, patch);
        const board = boardOf(id);
        if (patch.name !== undefined) board.name = patch.name;
        if (patch.description !== undefined) board.description = patch.description;
        if (patch.labels !== undefined) {
          board.labels = patch.labels.map((l) => ({ id: l.id ?? mockId("klabel"), name: l.name, color: l.color }));
          const kept = new Set(board.labels.map((l) => l.id));
          for (const c of board.lists.flatMap((l) => l.cards)) c.labels = c.labels.filter((l) => kept.has(l));
        }
        touch(board);
        return clone(board);
      },
      remove: async (orgId, id) => {
        log("kanban.remove", orgId, id);
        const at = boards.findIndex((b) => b.id === id);
        if (at < 0) throw notFound();
        boards.splice(at, 1);
      },
      createList: async (orgId, boardId, input) => {
        log("kanban.createList", orgId, boardId, input);
        const board = boardOf(boardId);
        const list: KanbanList = { id: mockId("klist"), name: input.name, position: 0, cards: [] };
        const at = input.position === undefined ? board.lists.length : input.position;
        board.lists.splice(at, 0, list);
        renumber(board.lists);
        touch(board);
        return clone(list);
      },
      updateList: async (orgId, listId, patch) => {
        log("kanban.updateList", orgId, listId, patch);
        const { board, list } = listOf(listId);
        if (patch.name !== undefined) list.name = patch.name;
        if (patch.position !== undefined) {
          const rest = board.lists.filter((l) => l.id !== listId);
          rest.splice(Math.max(0, Math.min(rest.length, patch.position)), 0, list);
          board.lists = rest;
          renumber(board.lists);
        }
        touch(board);
      },
      removeList: async (orgId, listId) => {
        log("kanban.removeList", orgId, listId);
        const { board } = listOf(listId);
        board.lists = board.lists.filter((l) => l.id !== listId);
        renumber(board.lists);
        touch(board);
      },
      createCard: async (orgId, boardId, input) => {
        log("kanban.createCard", orgId, boardId, input);
        const board = boardOf(boardId);
        const list = board.lists.find((l) => l.id === input.listId);
        if (!list) throw new ApiError(400, "kanban.list", "That list is on another board");
        const { listId: _list, position: _position, checklist, ...fields } = input;
        const card = newCard(board, list, {
          ...fields,
          ...(checklist && {
            checklist: checklist.map((i) => ({ id: i.id ?? mockId("kcheck"), text: i.text, done: i.done === true })),
          }),
        });
        touch(board);
        return clone(card);
      },
      card: async (_orgId, cardId) => clone(cardOf(cardId).card),
      updateCard: async (orgId, cardId, patch) => {
        log("kanban.updateCard", orgId, cardId, patch);
        return patchCard(cardId, patch);
      },
      removeCard: async (orgId, cardId) => {
        log("kanban.removeCard", orgId, cardId);
        const { board, list } = cardOf(cardId);
        list.cards = list.cards.filter((c) => c.id !== cardId);
        renumber(list.cards);
        touch(board);
      },
      comment: async (orgId, cardId, text) => {
        log("kanban.comment", orgId, cardId, text);
        const { card } = cardOf(cardId);
        card.comments.push({ id: mockId("kcomment"), by: by(), text, at: now().getTime() });
        return clone(card);
      },
      removeComment: async (orgId, cardId, commentId) => {
        log("kanban.removeComment", orgId, cardId, commentId);
        const { card } = cardOf(cardId);
        card.comments = card.comments.filter((c) => c.id !== commentId);
        return clone(card);
      },
    },
  };
  return fake;
}
