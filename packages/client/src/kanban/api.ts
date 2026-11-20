import { enc, type Requester } from "../api/http";
import type {
  CreateKanbanBoardInput,
  CreateKanbanCardInput,
  KanbanBoard,
  KanbanBoardSummary,
  KanbanCard,
  KanbanCardPatch,
  KanbanList,
  UpdateKanbanBoardInput,
} from "./types";

/** Boards (docs/adr/doug-0050-boards.md), `/api/app/organizations/{orgId}/kanban…`. */
export interface KanbanApi {
  list(orgId: string): Promise<{ boards: KanbanBoardSummary[] }>;
  get(orgId: string, boardId: string): Promise<KanbanBoard>;
  create(orgId: string, input: CreateKanbanBoardInput): Promise<KanbanBoard>;
  update(orgId: string, boardId: string, patch: UpdateKanbanBoardInput): Promise<KanbanBoard>;
  remove(orgId: string, boardId: string): Promise<void>;
  createList(orgId: string, boardId: string, input: { name: string; position?: number }): Promise<KanbanList>;
  updateList(orgId: string, listId: string, patch: { name?: string; position?: number }): Promise<void>;
  removeList(orgId: string, listId: string): Promise<void>;
  createCard(orgId: string, boardId: string, input: CreateKanbanCardInput): Promise<KanbanCard>;
  card(orgId: string, cardId: string): Promise<KanbanCard>;
  updateCard(orgId: string, cardId: string, patch: KanbanCardPatch): Promise<KanbanCard>;
  removeCard(orgId: string, cardId: string): Promise<void>;
  comment(orgId: string, cardId: string, text: string): Promise<KanbanCard>;
  removeComment(orgId: string, cardId: string, commentId: string): Promise<KanbanCard>;
}

const org = (orgId: string) => `/api/app/organizations/${enc(orgId)}`;

export function createKanbanApi(request: Requester): KanbanApi {
  const board = (orgId: string, id: string) => `${org(orgId)}/kanban/${enc(id)}`;
  const list = (orgId: string, id: string) => `${org(orgId)}/kanban-lists/${enc(id)}`;
  const card = (orgId: string, id: string) => `${org(orgId)}/kanban-cards/${enc(id)}`;
  return {
    list: (orgId) => request<{ boards: KanbanBoardSummary[] }>(`${org(orgId)}/kanban`),
    get: (orgId, id) => request<KanbanBoard>(board(orgId, id)),
    create: (orgId, input) => request<KanbanBoard>(`${org(orgId)}/kanban`, { json: input }),
    update: (orgId, id, patch) => request<KanbanBoard>(board(orgId, id), { method: "PATCH", json: patch }),
    remove: (orgId, id) => request<void>(board(orgId, id), { method: "DELETE" }),
    createList: (orgId, boardId, input) => request<KanbanList>(`${board(orgId, boardId)}/lists`, { json: input }),
    updateList: (orgId, id, patch) => request<void>(list(orgId, id), { method: "PATCH", json: patch }),
    removeList: (orgId, id) => request<void>(list(orgId, id), { method: "DELETE" }),
    createCard: (orgId, boardId, input) => request<KanbanCard>(`${board(orgId, boardId)}/cards`, { json: input }),
    card: (orgId, id) => request<KanbanCard>(card(orgId, id)),
    updateCard: (orgId, id, patch) => request<KanbanCard>(card(orgId, id), { method: "PATCH", json: patch }),
    removeCard: (orgId, id) => request<void>(card(orgId, id), { method: "DELETE" }),
    comment: (orgId, id, text) => request<KanbanCard>(`${card(orgId, id)}/comments`, { json: { text } }),
    removeComment: (orgId, id, commentId) =>
      request<KanbanCard>(`${card(orgId, id)}/comments/${enc(commentId)}`, { method: "DELETE" }),
  };
}
