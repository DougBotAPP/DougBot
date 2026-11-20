import {
  addCardComment,
  createBoard,
  createCard,
  createList,
  deleteBoard,
  deleteCard,
  deleteCardComment,
  deleteList,
  getBoard,
  getCard,
  KANBAN_COLORS,
  KANBAN_LIMITS,
  type KanbanActor,
  type KanbanDeps,
  listBoards,
  updateBoard,
  updateCard,
  updateList,
} from "@dougbot/engine";
import { createRoute, z } from "@hono/zod-openapi";
import {
  type AppDeps,
  body,
  createAppRouter,
  errors,
  json,
  noContent,
  OrgParams,
  requireSession,
  security,
} from "./context";

/**
 * Boards (Quadros, docs/adr/doug-0050-boards.md): the workspace's own Trello-like boards, which every member who may
 * post sees and edits.
 */
const tags = ["Boards"];

const id = (name: string) => z.uuid().openapi({ param: { name, in: "path" } });
const BoardParams = OrgParams.extend({ boardId: id("boardId") });
const ListParams = OrgParams.extend({ listId: id("listId") });
const CardParams = OrgParams.extend({ cardId: id("cardId") });
const CommentParams = CardParams.extend({
  commentId: z
    .string()
    .regex(/^[\w-]{1,64}$/)
    .openapi({ param: { name: "commentId", in: "path" } }),
});

const Author = z.object({ type: z.enum(["person", "agent"]), id: z.string() });
const Label = z.object({ id: z.string(), name: z.string(), color: z.string() });
const CheckItem = z.object({ id: z.string(), text: z.string(), done: z.boolean() });
const Comment = z.object({ id: z.string(), by: Author, text: z.string(), at: z.number() });

const Card = z
  .object({
    id: z.string(),
    boardId: z.string(),
    listId: z.string(),
    title: z.string(),
    description: z.string(),
    position: z.number().int(),
    due: z.string().nullable().openapi({ description: "YYYY-MM-DD" }),
    labels: z.array(z.string()).openapi({ description: "Ids of the board's labels." }),
    members: z.array(Author),
    checklist: z.array(CheckItem),
    comments: z.array(Comment),
    done: z.boolean(),
    createdBy: Author,
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi("KanbanCard");

const List = z
  .object({ id: z.string(), name: z.string(), position: z.number().int(), cards: z.array(Card) })
  .openapi("KanbanList");

const Board = z
  .object({
    id: z.string(),
    name: z.string(),
    description: z.string(),
    labels: z.array(Label),
    lists: z.array(List),
    createdBy: Author,
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi("KanbanBoard");

const BoardSummary = z
  .object({
    id: z.string(),
    name: z.string(),
    description: z.string(),
    lists: z.number().int(),
    cards: z.number().int(),
    done: z.number().int(),
    createdBy: Author,
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi("KanbanBoardSummary");

const name = z.string().min(1).max(400);
const LabelInput = z.object({
  id: z.string().max(64).optional(),
  name: z.string().max(200),
  color: z.enum(KANBAN_COLORS),
});
const CardPatch = z.object({
  title: z.string().min(1).max(2000).optional(),
  description: z
    .string()
    .max(KANBAN_LIMITS.description * 2)
    .optional(),
  due: z.string().max(10).nullable().optional(),
  labels: z.array(z.string().max(64)).max(KANBAN_LIMITS.labels).optional(),
  members: z
    .array(z.object({ type: z.enum(["person", "agent"]), id: z.string().max(64) }))
    .max(KANBAN_LIMITS.members)
    .optional(),
  checklist: z
    .array(z.object({ id: z.string().max(64).optional(), text: z.string().max(2000), done: z.boolean().optional() }))
    .max(KANBAN_LIMITS.checklist)
    .optional(),
  done: z.boolean().optional(),
  listId: z.uuid().optional(),
  position: z.number().int().min(0).optional(),
});

export function kanbanRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  app.use("/organizations/*", requireSession(deps.auth));
  const { db } = deps;
  const kd: KanbanDeps = { db, pubsub: deps.adapters.pubsub };
  const me = (userId: string): KanbanActor => ({ type: "person", userId });

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/kanban",
      tags,
      security,
      summary: "The workspace's boards, the last changed first",
      request: { params: OrgParams },
      responses: { 200: json(z.object({ boards: z.array(BoardSummary) })), ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      return c.json({ boards: await listBoards(db, me(c.get("user").id), orgId) }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/kanban",
      tags,
      security,
      summary: "Make a board, with the lists it starts with",
      request: {
        params: OrgParams,
        body: body(
          z.object({
            name,
            description: z
              .string()
              .max(KANBAN_LIMITS.description * 2)
              .optional(),
            lists: z.array(name).max(KANBAN_LIMITS.lists).optional(),
            labels: z.array(LabelInput).max(KANBAN_LIMITS.labels).optional(),
          }),
        ),
      },
      responses: { 201: json(Board, "Created"), ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      return c.json(await createBoard(kd, me(c.get("user").id), orgId, c.req.valid("json")), 201);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/kanban/{boardId}",
      tags,
      security,
      summary: "A board with its lists and cards",
      request: { params: BoardParams },
      responses: { 200: json(Board), ...errors },
    }),
    async (c) => {
      const { orgId, boardId } = c.req.valid("param");
      return c.json(await getBoard(db, me(c.get("user").id), orgId, boardId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "patch",
      path: "/organizations/{orgId}/kanban/{boardId}",
      tags,
      security,
      summary: "Rename a board, change its description or its labels",
      request: {
        params: BoardParams,
        body: body(
          z.object({
            name: name.optional(),
            description: z
              .string()
              .max(KANBAN_LIMITS.description * 2)
              .optional(),
            labels: z.array(LabelInput).max(KANBAN_LIMITS.labels).optional(),
          }),
        ),
      },
      responses: { 200: json(Board), ...errors },
    }),
    async (c) => {
      const { orgId, boardId } = c.req.valid("param");
      return c.json(await updateBoard(kd, me(c.get("user").id), orgId, boardId, c.req.valid("json")), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/organizations/{orgId}/kanban/{boardId}",
      tags,
      security,
      summary: "Delete a board with its lists and cards",
      request: { params: BoardParams },
      responses: { 204: noContent[204], ...errors },
    }),
    async (c) => {
      const { orgId, boardId } = c.req.valid("param");
      await deleteBoard(kd, me(c.get("user").id), orgId, boardId);
      return c.body(null, 204);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/kanban/{boardId}/lists",
      tags,
      security,
      summary: "Add a list (at the end, or at `position`)",
      request: {
        params: BoardParams,
        body: body(z.object({ name, position: z.number().int().min(0).optional() })),
      },
      responses: { 201: json(List, "Created"), ...errors },
    }),
    async (c) => {
      const { orgId, boardId } = c.req.valid("param");
      return c.json(await createList(kd, me(c.get("user").id), orgId, boardId, c.req.valid("json")), 201);
    },
  );

  app.openapi(
    createRoute({
      method: "patch",
      path: "/organizations/{orgId}/kanban-lists/{listId}",
      tags,
      security,
      summary: "Rename a list or move it to another place on its board",
      request: {
        params: ListParams,
        body: body(z.object({ name: name.optional(), position: z.number().int().min(0).optional() })),
      },
      responses: { 204: noContent[204], ...errors },
    }),
    async (c) => {
      const { orgId, listId } = c.req.valid("param");
      await updateList(kd, me(c.get("user").id), orgId, listId, c.req.valid("json"));
      return c.body(null, 204);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/organizations/{orgId}/kanban-lists/{listId}",
      tags,
      security,
      summary: "Delete a list with its cards",
      request: { params: ListParams },
      responses: { 204: noContent[204], ...errors },
    }),
    async (c) => {
      const { orgId, listId } = c.req.valid("param");
      await deleteList(kd, me(c.get("user").id), orgId, listId);
      return c.body(null, 204);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/kanban/{boardId}/cards",
      tags,
      security,
      summary: "Add a card to one of the board's lists",
      request: {
        params: BoardParams,
        body: body(CardPatch.extend({ title: z.string().min(1).max(2000), listId: z.uuid() })),
      },
      responses: { 201: json(Card, "Created"), ...errors },
    }),
    async (c) => {
      const { orgId, boardId } = c.req.valid("param");
      return c.json(await createCard(kd, me(c.get("user").id), orgId, boardId, c.req.valid("json")), 201);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/kanban-cards/{cardId}",
      tags,
      security,
      summary: "A card",
      request: { params: CardParams },
      responses: { 200: json(Card), ...errors },
    }),
    async (c) => {
      const { orgId, cardId } = c.req.valid("param");
      return c.json(await getCard(db, me(c.get("user").id), orgId, cardId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "patch",
      path: "/organizations/{orgId}/kanban-cards/{cardId}",
      tags,
      security,
      summary: "Change a card, or move it (`listId`, `position`)",
      request: { params: CardParams, body: body(CardPatch) },
      responses: { 200: json(Card), ...errors },
    }),
    async (c) => {
      const { orgId, cardId } = c.req.valid("param");
      return c.json(await updateCard(kd, me(c.get("user").id), orgId, cardId, c.req.valid("json")), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/organizations/{orgId}/kanban-cards/{cardId}",
      tags,
      security,
      summary: "Delete a card",
      request: { params: CardParams },
      responses: { 204: noContent[204], ...errors },
    }),
    async (c) => {
      const { orgId, cardId } = c.req.valid("param");
      await deleteCard(kd, me(c.get("user").id), orgId, cardId);
      return c.body(null, 204);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/kanban-cards/{cardId}/comments",
      tags,
      security,
      summary: "Comment on a card",
      request: {
        params: CardParams,
        body: body(
          z.object({
            text: z
              .string()
              .min(1)
              .max(KANBAN_LIMITS.comment * 2),
          }),
        ),
      },
      responses: { 201: json(Card, "Created"), ...errors },
    }),
    async (c) => {
      const { orgId, cardId } = c.req.valid("param");
      return c.json(await addCardComment(kd, me(c.get("user").id), orgId, cardId, c.req.valid("json").text), 201);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/organizations/{orgId}/kanban-cards/{cardId}/comments/{commentId}",
      tags,
      security,
      summary: "Take back one of my comments",
      request: { params: CommentParams },
      responses: { 200: json(Card), ...errors },
    }),
    async (c) => {
      const { orgId, cardId, commentId } = c.req.valid("param");
      return c.json(await deleteCardComment(kd, me(c.get("user").id), orgId, cardId, commentId), 200);
    },
  );

  return app;
}
