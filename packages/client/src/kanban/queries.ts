import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useApiMutation, useApiQuery } from "../api/api-hooks";
import type { ApiClient } from "../api/client";
import { useApi } from "../api/context";
import { crmKeys } from "../crm/queries";
import { moveCardIn, moveListIn, patchCardIn } from "./lib";
import type {
  CreateKanbanBoardInput,
  CreateKanbanCardInput,
  KanbanBoard,
  KanbanCard,
  KanbanCardPatch,
  KanbanStageKind,
  SearchKanbanCardsQuery,
  UpdateKanbanBoardInput,
} from "./types";

/**
 * React Query hooks for boards & flexible CRM (docs/adr/doug-0050-boards.md, doug-0088).
 */

export const kanbanKeys = {
  all: (orgId: string) => ["org", orgId, "kanban"] as const,
  list: (orgId: string) => ["org", orgId, "kanban", "list"] as const,
  board: (orgId: string, boardId: string, includeArchived = false) =>
    ["org", orgId, "kanban", "board", boardId, ...(includeArchived ? ["archived"] : [])] as const,
  search: (orgId: string, boardId: string, query?: SearchKanbanCardsQuery) =>
    ["org", orgId, "kanban", "search", boardId, query ?? {}] as const,
  activity: (orgId: string, cardId: string) => ["org", orgId, "kanban", "activity", cardId] as const,
};

/** `kanban.changed`: someone changed a board; every board read here is read again. */
export function applyKanbanEvent(qc: QueryClient, orgId: string, event: { type: string }) {
  if (event.type !== "kanban.changed") return false;
  void qc.invalidateQueries({ queryKey: kanbanKeys.all(orgId) });
  return true;
}

export function useKanbanBoards(orgId: string, enabled = true) {
  return useApiQuery(kanbanKeys.list(orgId), async (api) => (await api.kanban.list(orgId)).boards, {
    enabled,
    staleTime: 15_000,
  });
}

export function useKanbanBoard(
  orgId: string,
  boardId: string | null | undefined,
  options?: { includeArchived?: boolean },
) {
  const api = useApi();
  const includeArchived = Boolean(options?.includeArchived);
  return useQuery({
    queryKey: kanbanKeys.board(orgId, boardId ?? "", includeArchived),
    queryFn: () => api.kanban.get(orgId, boardId ?? "", includeArchived ? { includeArchived: true } : undefined),
    enabled: Boolean(boardId),
    staleTime: 15_000,
  });
}

export function useKanbanCardActivity(orgId: string, cardId: string | null | undefined, enabled = true) {
  return useApiQuery(kanbanKeys.activity(orgId, cardId ?? ""), (api) => api.kanban.cardActivity(orgId, cardId ?? ""), {
    enabled: Boolean(cardId) && enabled,
    staleTime: 10_000,
  });
}

export interface KanbanChangeScope {
  cardId?: string;
  removeCardActivity?: boolean;
  contactIds?: readonly string[];
  companyIds?: readonly string[];
  crmWhatsapp?: boolean;
}

/** Refreshes only the changed board, its search, the board list, optional card activity, and any linked CRM entities. */
export function invalidateKanbanBoardChange(
  qc: QueryClient,
  orgId: string,
  boardId: string,
  scope: KanbanChangeScope = {},
) {
  const tasks: Promise<void>[] = [
    qc.invalidateQueries({ queryKey: kanbanKeys.board(orgId, boardId) }),
    qc.invalidateQueries({ queryKey: kanbanKeys.list(orgId) }),
    qc.invalidateQueries({ queryKey: ["org", orgId, "kanban", "search", boardId] }),
  ];
  if (scope.cardId) {
    if (scope.removeCardActivity) qc.removeQueries({ queryKey: kanbanKeys.activity(orgId, scope.cardId) });
    else tasks.push(qc.invalidateQueries({ queryKey: kanbanKeys.activity(orgId, scope.cardId) }));
  }
  if (scope.contactIds && scope.contactIds.length > 0) {
    tasks.push(qc.invalidateQueries({ queryKey: ["org", orgId, "crm", "contacts"] }));
    for (const id of new Set(scope.contactIds)) {
      tasks.push(qc.invalidateQueries({ queryKey: crmKeys.contact(orgId, id) }));
    }
  }
  if (scope.companyIds && scope.companyIds.length > 0) {
    tasks.push(qc.invalidateQueries({ queryKey: ["org", orgId, "crm", "companies"] }));
    for (const id of new Set(scope.companyIds)) {
      tasks.push(qc.invalidateQueries({ queryKey: crmKeys.company(orgId, id) }));
    }
  }
  if (scope.crmWhatsapp) tasks.push(qc.invalidateQueries({ queryKey: ["org", orgId, "crm", "whatsapp"] }));
  return Promise.all(tasks);
}

function findCardIn(board: KanbanBoard | undefined, cardId: string): KanbanCard | undefined {
  if (!board) return undefined;
  for (const list of board.lists) {
    const found = list.cards.find((c) => c.id === cardId);
    if (found) return found;
  }
  return undefined;
}

/** Runs `change` on the cached board at once, puts it back if the server refuses, reads it again after. */
function useBoardChange<V>(
  orgId: string,
  boardId: string,
  run: (v: V) => Promise<unknown>,
  change?: (b: KanbanBoard, v: V) => KanbanBoard,
  scopeOf?: (v: V, before: KanbanBoard | undefined) => KanbanChangeScope,
) {
  const qc = useQueryClient();
  const key = kanbanKeys.board(orgId, boardId);
  return useMutation({
    meta: { silent: true },
    mutationFn: run,
    onMutate: async (v: V) => {
      const before = qc.getQueryData<KanbanBoard>(key);
      if (!change) return { before };
      await qc.cancelQueries({ queryKey: key });
      const current = qc.getQueryData<KanbanBoard>(key);
      if (current) qc.setQueryData(key, change(current, v));
      return { before: current ?? before };
    },
    onError: (_e, _v, ctx) => {
      if (change && ctx?.before) qc.setQueryData(key, ctx.before);
    },
    onSettled: (_data, _error, v, ctx) => {
      void invalidateKanbanBoardChange(qc, orgId, boardId, scopeOf ? scopeOf(v, ctx?.before) : undefined);
    },
  });
}

export function useCreateKanbanBoard(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: (input: CreateKanbanBoardInput) => api.kanban.create(orgId, input),
    onSuccess: (board) => {
      qc.setQueryData(kanbanKeys.board(orgId, board.id), board);
      void qc.invalidateQueries({ queryKey: kanbanKeys.list(orgId) });
    },
  }));
}

export function useUpdateKanbanBoard(orgId: string, boardId: string) {
  const api = useApi();
  return useBoardChange<UpdateKanbanBoardInput>(
    orgId,
    boardId,
    (patch) => api.kanban.update(orgId, boardId, patch),
    (b, patch) => ({
      ...b,
      ...(patch.name !== undefined && { name: patch.name }),
      ...(patch.description !== undefined && { description: patch.description }),
      ...(patch.kind !== undefined && { kind: patch.kind }),
      ...(patch.labels !== undefined && { labels: patch.labels.map((l, n) => ({ ...l, id: l.id ?? `new-${n}` })) }),
    }),
  );
}

export function useDeleteKanbanBoard(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: (boardId: string) => api.kanban.remove(orgId, boardId),
    onSuccess: (_r, boardId) => {
      qc.removeQueries({ queryKey: kanbanKeys.board(orgId, boardId) });
      void qc.invalidateQueries({ queryKey: kanbanKeys.list(orgId) });
    },
  }));
}

export function useCreateKanbanList(orgId: string, boardId: string) {
  const api = useApi();
  return useBoardChange<{
    name: string;
    position?: number;
    stageKind?: KanbanStageKind | null;
    wipLimit?: number | null;
    staleAfterHours?: number | null;
  }>(
    orgId,
    boardId,
    (input) => api.kanban.createList(orgId, boardId, input),
    (b, input) => {
      const list = {
        id: `pending-list-${b.lists.length}`,
        name: input.name.trim(),
        position: b.lists.length,
        stageKind: input.stageKind ?? null,
        wipLimit: input.wipLimit ?? null,
        staleAfterHours: input.staleAfterHours ?? null,
        cards: [],
      };
      return moveListIn({ ...b, lists: [...b.lists, list] }, list.id, input.position ?? b.lists.length);
    },
  );
}

export function useUpdateKanbanList(orgId: string, boardId: string) {
  const api = useApi();
  return useBoardChange<{
    listId: string;
    name?: string;
    position?: number;
    stageKind?: KanbanStageKind | null;
    wipLimit?: number | null;
    staleAfterHours?: number | null;
  }>(
    orgId,
    boardId,
    ({ listId, ...patch }) => api.kanban.updateList(orgId, listId, patch),
    (b, { listId, name, position, stageKind, wipLimit, staleAfterHours }) => {
      const named = {
        ...b,
        lists: b.lists.map((l) =>
          l.id === listId
            ? {
                ...l,
                ...(name !== undefined && { name }),
                ...(stageKind !== undefined && { stageKind }),
                ...(wipLimit !== undefined && { wipLimit }),
                ...(staleAfterHours !== undefined && { staleAfterHours }),
              }
            : l,
        ),
      };
      return position === undefined ? named : moveListIn(named, listId, position);
    },
  );
}

export function useDeleteKanbanList(orgId: string, boardId: string) {
  const api = useApi();
  return useBoardChange<string>(
    orgId,
    boardId,
    (listId) => api.kanban.removeList(orgId, listId),
    (b, listId) => ({ ...b, lists: b.lists.filter((l) => l.id !== listId) }),
    (listId, before) => {
      const removed = before?.lists.find((l) => l.id === listId);
      if (!removed) return {};
      const contactIds: string[] = [];
      const companyIds: string[] = [];
      let crmWhatsapp = false;
      for (const card of removed.cards) {
        if (card.contactId) {
          contactIds.push(card.contactId);
          crmWhatsapp = true;
        }
        if (card.companyId) companyIds.push(card.companyId);
        if (!crmWhatsapp && card.links?.some((link) => link.kind === "whatsapp")) crmWhatsapp = true;
      }
      return { contactIds, companyIds, crmWhatsapp };
    },
  );
}

export function useCreateKanbanCard(orgId: string, boardId: string) {
  const api = useApi();
  return useBoardChange<CreateKanbanCardInput>(
    orgId,
    boardId,
    (input) => api.kanban.createCard(orgId, boardId, input),
    // Shows at once under a stand-in id; the board read after the answer brings the real card.
    (b, input) => {
      const list = b.lists.find((l) => l.id === input.listId);
      if (!list) return b;
      const now = new Date().toISOString();
      const card: KanbanCard = {
        id: `pending-${list.cards.length}-${now}`,
        boardId,
        listId: list.id,
        title: input.title.trim(),
        description: input.description ?? "",
        position: list.cards.length,
        due: input.due ?? null,
        labels: input.labels ?? [],
        members: input.members ?? [],
        checklist: (input.checklist ?? []).map((i, n) => ({
          id: i.id ?? `new-${n}`,
          text: i.text,
          done: i.done === true,
        })),
        comments: [],
        done: input.done ?? false,
        values: input.values ?? {},
        stageEnteredAt: now,
        archivedAt: null,
        contactId: input.contactId ?? null,
        companyId: input.companyId ?? null,
        links: input.links ?? [],
        createdBy: { type: "person", id: "" },
        createdAt: now,
        updatedAt: now,
      };
      const lists = b.lists.map((l) => (l.id === list.id ? { ...l, cards: [...l.cards, card] } : l));
      return moveCardIn({ ...b, lists }, card.id, list.id, input.position);
    },
    (input) => ({
      contactIds: input.contactId ? [input.contactId] : undefined,
      companyIds: input.companyId ? [input.companyId] : undefined,
      crmWhatsapp: Boolean(input.contactId || input.links?.some((link) => link.kind === "whatsapp")),
    }),
  );
}

/** Edits and moves (`listId`, `position`) alike. */
export function useUpdateKanbanCard(orgId: string, boardId: string) {
  const api = useApi();
  return useBoardChange<{ cardId: string } & KanbanCardPatch>(
    orgId,
    boardId,
    ({ cardId, ...patch }) => api.kanban.updateCard(orgId, cardId, patch),
    (b, { cardId, ...patch }) => patchCardIn(b, cardId, patch),
    (v, before) => {
      const prev = findCardIn(before, v.cardId);
      const contactIds: string[] = [];
      const companyIds: string[] = [];
      if (prev?.contactId) contactIds.push(prev.contactId);
      if (v.contactId) contactIds.push(v.contactId);
      if (prev?.companyId) companyIds.push(prev.companyId);
      if (v.companyId) companyIds.push(v.companyId);
      const crmWhatsapp = Boolean(
        contactIds.length > 0 ||
          prev?.links?.some((link) => link.kind === "whatsapp") ||
          v.links?.some((link) => link.kind === "whatsapp"),
      );
      return { cardId: v.cardId, contactIds, companyIds, crmWhatsapp };
    },
  );
}

export function useDeleteKanbanCard(orgId: string, boardId: string) {
  const api = useApi();
  return useBoardChange<string>(
    orgId,
    boardId,
    (cardId) => api.kanban.removeCard(orgId, cardId),
    (b, cardId) => ({ ...b, lists: b.lists.map((l) => ({ ...l, cards: l.cards.filter((c) => c.id !== cardId) })) }),
    (cardId, before) => {
      const prev = findCardIn(before, cardId);
      return {
        cardId,
        removeCardActivity: true,
        contactIds: prev?.contactId ? [prev.contactId] : undefined,
        companyIds: prev?.companyId ? [prev.companyId] : undefined,
        crmWhatsapp: Boolean(prev?.contactId || prev?.links?.some((link) => link.kind === "whatsapp")),
      };
    },
  );
}

export function useKanbanComment(orgId: string, boardId: string) {
  const api = useApi();
  return useBoardChange<{ cardId: string; text: string }>(
    orgId,
    boardId,
    ({ cardId, text }) => api.kanban.comment(orgId, cardId, text),
    undefined,
    ({ cardId }, before) => {
      const prev = findCardIn(before, cardId);
      return { cardId, contactIds: prev?.contactId ? [prev.contactId] : undefined };
    },
  );
}

export function useRemoveKanbanComment(orgId: string, boardId: string) {
  const api = useApi();
  return useBoardChange<{ cardId: string; commentId: string }>(
    orgId,
    boardId,
    ({ cardId, commentId }) => api.kanban.removeComment(orgId, cardId, commentId),
    (b, { cardId, commentId }) => ({
      ...b,
      lists: b.lists.map((l) => ({
        ...l,
        cards: l.cards.map((c: KanbanCard) =>
          c.id === cardId ? { ...c, comments: c.comments.filter((m) => m.id !== commentId) } : c,
        ),
      })),
    }),
    ({ cardId }, before) => {
      const prev = findCardIn(before, cardId);
      return { cardId, contactIds: prev?.contactId ? [prev.contactId] : undefined };
    },
  );
}

export function useImportKanbanCsv(orgId: string, boardId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: (input: { csv: string; listId?: string; mapping?: Record<string, string> }) =>
      api.kanban.importCsv(orgId, boardId, input),
    onSuccess: () => {
      void invalidateKanbanBoardChange(qc, orgId, boardId);
    },
  }));
}
