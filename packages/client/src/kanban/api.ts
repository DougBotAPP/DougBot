import { enc, type FileRequester, type Requester } from "../api/http";
import type {
  CreateKanbanBoardInput,
  CreateKanbanCardInput,
  CreateKanbanListInput,
  KanbanBoard,
  KanbanBoardSummary,
  KanbanCard,
  KanbanCardActivity,
  KanbanCardPatch,
  KanbanList,
  KanbanListPatch,
  SearchKanbanCardsQuery,
  UpdateKanbanBoardInput,
} from "./types";

/** Boards & Flexible CRM (docs/adr/doug-0050-boards.md, doug-0088), `/api/app/organizations/{orgId}/kanban…`. */
export interface KanbanApi {
  list(orgId: string): Promise<{ boards: KanbanBoardSummary[] }>;
  get(orgId: string, boardId: string, options?: { includeArchived?: boolean }): Promise<KanbanBoard>;
  create(orgId: string, input: CreateKanbanBoardInput): Promise<KanbanBoard>;
  update(orgId: string, boardId: string, patch: UpdateKanbanBoardInput): Promise<KanbanBoard>;
  remove(orgId: string, boardId: string): Promise<void>;
  createList(orgId: string, boardId: string, input: CreateKanbanListInput): Promise<KanbanList>;
  updateList(orgId: string, listId: string, patch: KanbanListPatch): Promise<void>;
  removeList(orgId: string, listId: string): Promise<void>;
  createCard(orgId: string, boardId: string, input: CreateKanbanCardInput): Promise<KanbanCard>;
  card(orgId: string, cardId: string): Promise<KanbanCard>;
  updateCard(orgId: string, cardId: string, patch: KanbanCardPatch): Promise<KanbanCard>;
  removeCard(orgId: string, cardId: string): Promise<void>;
  comment(orgId: string, cardId: string, text: string): Promise<KanbanCard>;
  removeComment(orgId: string, cardId: string, commentId: string): Promise<KanbanCard>;
  searchCards(
    orgId: string,
    boardId: string,
    query?: SearchKanbanCardsQuery,
  ): Promise<{ cards: KanbanCard[]; total: number; hasMore: boolean }>;
  cardActivity(
    orgId: string,
    cardId: string,
    query?: { limit?: number; offset?: number },
  ): Promise<{ items: KanbanCardActivity[]; total: number }>;
  exportCsv(orgId: string, boardId: string, options?: { includeArchived?: boolean }): Promise<string>;
  importCsv(
    orgId: string,
    boardId: string,
    input: { csv: string; listId?: string; mapping?: Record<string, string> },
  ): Promise<{ created: number; errors: { row: number; message: string }[] }>;
}

const org = (orgId: string) => `/api/app/organizations/${enc(orgId)}`;

export function createKanbanApi(request: Requester, files?: Pick<FileRequester, "text">): KanbanApi {
  const board = (orgId: string, id: string) => `${org(orgId)}/kanban/${enc(id)}`;
  const list = (orgId: string, id: string) => `${org(orgId)}/kanban-lists/${enc(id)}`;
  const card = (orgId: string, id: string) => `${org(orgId)}/kanban-cards/${enc(id)}`;
  return {
    list: (orgId) => request(`${org(orgId)}/kanban`),
    get: (orgId, id, options) =>
      request(board(orgId, id), { query: { includeArchived: options?.includeArchived?.toString() } }),
    create: (orgId, input) => request(`${org(orgId)}/kanban`, { json: input }),
    update: (orgId, id, patch) => request(board(orgId, id), { method: "PATCH", json: patch }),
    remove: (orgId, id) => request(board(orgId, id), { method: "DELETE" }),
    createList: (orgId, boardId, input) => request(`${board(orgId, boardId)}/lists`, { json: input }),
    updateList: (orgId, id, patch) => request(list(orgId, id), { method: "PATCH", json: patch }),
    removeList: (orgId, id) => request(list(orgId, id), { method: "DELETE" }),
    createCard: (orgId, boardId, input) => request(`${board(orgId, boardId)}/cards`, { json: input }),
    card: (orgId, id) => request(card(orgId, id)),
    updateCard: (orgId, id, patch) => request(card(orgId, id), { method: "PATCH", json: patch }),
    removeCard: (orgId, id) => request(card(orgId, id), { method: "DELETE" }),
    comment: (orgId, id, text) => request(`${card(orgId, id)}/comments`, { json: { text } }),
    removeComment: (orgId, id, commentId) =>
      request(`${card(orgId, id)}/comments/${enc(commentId)}`, { method: "DELETE" }),
    searchCards: (orgId, boardId, query = {}) => {
      const { fieldFilters } = query;
      return request(`${board(orgId, boardId)}/cards`, {
        query: {
          q: query.q,
          listId: query.listId,
          label: query.label,
          memberId: query.memberId,
          done: query.done?.toString(),
          archived: query.archived?.toString(),
          staleOnly: query.staleOnly?.toString(),
          contactId: query.contactId,
          companyId: query.companyId,
          fieldFilters: fieldFilters && Object.keys(fieldFilters).length ? JSON.stringify(fieldFilters) : undefined,
          sortBy: query.sortBy,
          sortDir: query.sortDir,
          limit: query.limit,
          offset: query.offset,
        },
      });
    },
    cardActivity: (orgId, cardId, { limit, offset } = {}) =>
      request(`${card(orgId, cardId)}/activity`, { query: { limit, offset } }),
    exportCsv: (orgId, boardId, options) => {
      if (!files) throw new Error("CSV export requires HTTP file requester");
      return files.text(`${board(orgId, boardId)}/export.csv`, {
        includeArchived: options?.includeArchived?.toString(),
      });
    },
    importCsv: (orgId, boardId, input) =>
      request(`${board(orgId, boardId)}/import-csv`, {
        json: input,
      }),
  };
}
