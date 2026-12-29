import {
  addCardComment,
  createBoard,
  createCard,
  createList,
  deleteBoard,
  deleteCard,
  deleteCardComment,
  deleteList,
  exportBoardCsv,
  getBoard,
  getCard,
  importBoardCsv,
  KANBAN_AUDIENCE_MAX,
  KANBAN_AUDIENCE_MODES,
  KANBAN_BOARD_KINDS,
  KANBAN_COLORS,
  KANBAN_FIELD_TYPES,
  KANBAN_LIMITS,
  KANBAN_LINK_KINDS,
  KANBAN_STAGE_KINDS,
  type KanbanActor,
  type KanbanDeps,
  listBoards,
  listCardActivity,
  searchBoardCards,
  updateBoard,
  updateCard,
  updateList,
  ValidationError,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import {
  type AppDeps,
  body,
  described,
  errors,
  OrgParams,
  objectBody,
  organizationRoutes,
  returns,
  scalar,
} from "./context";

/**
 * Boards & Flexible CRM (Quadros, docs/adr/doug-0050-boards.md, docs/adr/doug-0088-flexible-crm-boards.md).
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

const Author = z.object({ type: z.enum(["person", "agent"]), id: scalar.text });
const Label = z.object({ id: scalar.text, name: scalar.text, color: scalar.text });
const CheckItem = z.object({ id: scalar.text, text: scalar.text, done: scalar.boolean });
const Comment = z.object({ id: scalar.text, by: Author, text: scalar.text, at: scalar.number });
const FieldOption = z.object({ id: scalar.text, label: scalar.text, color: scalar.optionalText });
const FieldDef = z.object({
  id: scalar.text,
  name: scalar.text,
  type: z.enum(KANBAN_FIELD_TYPES),
  options: z.array(FieldOption).optional(),
  currency: scalar.optionalText,
  required: scalar.optionalBoolean,
  showOnCard: scalar.optionalBoolean,
});
const ViewDef = z.object({
  id: scalar.text,
  name: scalar.text,
  kind: z.enum(["board", "table", "calendar"]),
  filters: z.record(scalar.text, z.unknown()).optional(),
  sort: z.object({ field: scalar.text, dir: z.enum(["asc", "desc"]) }).optional(),
  columns: z.array(scalar.text).optional(),
});
const Audience = z.object({
  mode: z.enum(KANBAN_AUDIENCE_MODES),
  userIds: z.array(scalar.text),
  roleIds: z.array(scalar.text),
});
const CardLink = z.object({
  kind: z.enum(KANBAN_LINK_KINDS),
  id: scalar.text,
  label: scalar.optionalText,
});
const CardValue = z.union([scalar.text, scalar.number, scalar.boolean, z.array(scalar.text), z.null()]);
const CardContactSummary = z.object({
  id: scalar.text,
  name: scalar.text,
  email: scalar.nullableText,
  phone: scalar.nullableText,
  companyId: scalar.nullableText,
  companyName: scalar.nullableText,
});
const CardCompanySummary = z.object({
  id: scalar.text,
  name: scalar.text,
  domain: scalar.nullableText,
});

const Card = z
  .object({
    id: scalar.text,
    boardId: scalar.text,
    listId: scalar.text,
    title: scalar.text,
    description: scalar.text,
    position: scalar.integer,
    due: described.nullableText("YYYY-MM-DD"),
    labels: z.array(scalar.text).openapi({ description: "Ids of the board's labels." }),
    members: z.array(Author),
    checklist: z.array(CheckItem),
    comments: z.array(Comment),
    done: scalar.boolean,
    values: z.record(scalar.text, CardValue),
    stageEnteredAt: scalar.text,
    archivedAt: scalar.nullableText,
    contactId: scalar.nullableText,
    companyId: scalar.nullableText,
    links: z.array(CardLink),
    contact: CardContactSummary.nullable().optional(),
    company: CardCompanySummary.nullable().optional(),
    createdBy: Author,
    createdAt: scalar.text,
    updatedAt: scalar.text,
  })
  .openapi("KanbanCard");

const List = z
  .object({
    id: scalar.text,
    name: scalar.text,
    position: scalar.integer,
    stageKind: z.enum(KANBAN_STAGE_KINDS).nullable(),
    wipLimit: scalar.nullableInteger,
    staleAfterHours: scalar.nullableInteger,
    cardCount: scalar.integer,
    cards: z.array(Card),
  })
  .openapi("KanbanList");

const FieldMetric = z.object({ sum: scalar.number, avg: scalar.nullableNumber, count: scalar.integer });
const ListAggregation = z.object({
  listId: scalar.text,
  count: scalar.integer,
  doneCount: scalar.integer,
  staleCount: scalar.integer,
  wipExceeded: scalar.boolean,
  fields: z.record(scalar.text, FieldMetric),
});
const StageKindTotal = z.object({ count: scalar.integer, fields: z.record(scalar.text, scalar.number) });
const FieldAggregation = z.object({
  fieldId: scalar.text,
  fieldName: scalar.text,
  type: z.enum(["currency", "number"]),
  currency: scalar.optionalText,
  sum: scalar.number,
  avg: scalar.nullableNumber,
  count: scalar.integer,
});
const BoardAggregations = z.object({
  totalCards: scalar.integer,
  archivedCount: scalar.integer,
  staleCount: scalar.integer,
  byList: z.record(scalar.text, ListAggregation),
  byStageKind: z.object({ open: StageKindTotal, won: StageKindTotal, lost: StageKindTotal }),
  fields: z.array(FieldAggregation),
});

const Board = z
  .object({
    id: scalar.text,
    name: scalar.text,
    description: scalar.text,
    kind: z.enum(KANBAN_BOARD_KINDS),
    labels: z.array(Label),
    fields: z.array(FieldDef),
    views: z.array(ViewDef),
    audience: Audience,
    canManageAccess: scalar.boolean,
    aggregations: BoardAggregations,
    lists: z.array(List),
    createdBy: Author,
    createdAt: scalar.text,
    updatedAt: scalar.text,
  })
  .openapi("KanbanBoard");

const BoardSummary = z
  .object({
    id: scalar.text,
    name: scalar.text,
    description: scalar.text,
    kind: z.enum(KANBAN_BOARD_KINDS),
    fields: z.array(FieldDef),
    views: z.array(ViewDef),
    audience: Audience,
    canManageAccess: scalar.boolean,
    lists: scalar.integer,
    cards: scalar.integer,
    done: scalar.integer,
    createdBy: Author,
    createdAt: scalar.text,
    updatedAt: scalar.text,
  })
  .openapi("KanbanBoardSummary");

const CardActivity = z
  .object({
    id: scalar.text,
    boardId: scalar.text,
    cardId: scalar.text,
    actorType: z.enum(["person", "agent", "system"]),
    actorId: scalar.text,
    kind: scalar.text,
    diff: z.record(scalar.text, z.unknown()),
    createdAt: scalar.text,
  })
  .openapi("KanbanCardActivity");

const name = z.string().min(1).max(400);
const LabelInput = z.object({
  id: z.string().max(64).optional(),
  name: z.string().max(200),
  color: z.enum(KANBAN_COLORS),
});
const FieldInput = z.object({
  id: z.string().max(64).optional(),
  name: z.string().min(1).max(160),
  type: z.enum(KANBAN_FIELD_TYPES),
  options: z
    .array(
      z.object({ id: z.string().max(64).optional(), label: z.string().min(1).max(160), color: scalar.optionalText }),
    )
    .max(KANBAN_LIMITS.fieldOptions)
    .optional(),
  currency: z.string().max(8).optional(),
  required: scalar.optionalBoolean,
  showOnCard: scalar.optionalBoolean,
});
const ViewInput = z.object({
  id: z.string().max(64),
  name: z.string().min(1).max(160),
  kind: z.enum(["board", "table", "calendar"]),
  filters: z.record(scalar.text, z.unknown()).optional(),
  sort: z.object({ field: scalar.text, dir: z.enum(["asc", "desc"]) }).optional(),
  columns: z.array(scalar.text).max(50).optional(),
});
const AudienceInput = z.object({
  mode: z.enum(KANBAN_AUDIENCE_MODES),
  userIds: z.array(z.string().max(120)).max(KANBAN_AUDIENCE_MAX).optional(),
  roleIds: z.array(scalar.uuid).max(KANBAN_AUDIENCE_MAX).optional(),
});
const stageSettings = {
  stageKind: z.enum(KANBAN_STAGE_KINDS).nullable().optional(),
  wipLimit: z.number().int().min(1).max(1000).nullable().optional(),
  staleAfterHours: z
    .number()
    .int()
    .min(1)
    .max(24 * 365)
    .nullable()
    .optional(),
};
const ListInput = z.union([name, z.object({ name, ...stageSettings })]);
const listFields = { position: z.number().int().min(0).optional(), ...stageSettings };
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
    .array(z.object({ id: z.string().max(64).optional(), text: z.string().max(2000), done: scalar.optionalBoolean }))
    .max(KANBAN_LIMITS.checklist)
    .optional(),
  done: scalar.optionalBoolean,
  listId: scalar.optionalUuid,
  position: z.number().int().min(0).optional(),
  values: z.record(scalar.text, z.unknown()).optional(),
  contactId: z.uuid().nullable().optional(),
  companyId: z.uuid().nullable().optional(),
  links: z
    .array(
      z.object({
        kind: z.enum(KANBAN_LINK_KINDS),
        id: z.string().min(1).max(2048),
        label: z.string().max(200).optional(),
      }),
    )
    .max(KANBAN_LIMITS.links)
    .optional(),
  archived: scalar.optionalBoolean,
});

const boolQuery = z
  .enum(["true", "false"])
  .transform((v) => v === "true")
  .optional();

export function kanbanRoutes(deps: AppDeps) {
  const { app, workspace } = organizationRoutes(deps, tags);
  const { db } = deps;
  const kd: KanbanDeps = { db, pubsub: deps.adapters.pubsub };
  const me = (userId: string): KanbanActor => ({ type: "person", userId });

  workspace.get(
    "/kanban",
    {
      summary: "The workspace's visible boards, the last changed first",
      responses: returns.object({ boards: z.array(BoardSummary) }),
    },
    async (c, { orgId }, userId) => c.json({ boards: await listBoards(db, me(userId), orgId) }, 200),
  );

  workspace.post(
    "/kanban",
    {
      summary: "Make a board or CRM pipeline, with the lists and fields it starts with",
      body: objectBody({
        name,
        description: z
          .string()
          .max(KANBAN_LIMITS.description * 2)
          .optional(),
        kind: z.enum(KANBAN_BOARD_KINDS).optional(),
        lists: z.array(ListInput).max(KANBAN_LIMITS.lists).optional(),
        labels: z.array(LabelInput).max(KANBAN_LIMITS.labels).optional(),
        fields: z.array(FieldInput).max(KANBAN_LIMITS.fields).optional(),
        views: z.array(ViewInput).max(KANBAN_LIMITS.views).optional(),
        audience: AudienceInput.optional(),
      }),
      responses: returns.created(Board),
    },
    async (c, { orgId }, userId) => c.json(await createBoard(kd, me(userId), orgId, c.req.valid("json")), 201),
  );

  workspace.get(
    "/kanban/{boardId}",
    {
      summary: "A board with its lists, custom fields, aggregations and cards",
      params: BoardParams,
      query: z.object({ includeArchived: boolQuery }),
      responses: returns.ok(Board),
    },
    async (c, { orgId, boardId }, userId) =>
      c.json(await getBoard(db, me(userId), orgId, boardId, c.req.valid("query")), 200),
  );

  workspace.patch(
    "/kanban/{boardId}",
    {
      summary: "Update board metadata, labels, custom fields, saved views, or access audience",
      params: BoardParams,
      body: objectBody({
        name: name.optional(),
        description: z
          .string()
          .max(KANBAN_LIMITS.description * 2)
          .optional(),
        kind: z.enum(KANBAN_BOARD_KINDS).optional(),
        labels: z.array(LabelInput).max(KANBAN_LIMITS.labels).optional(),
        fields: z.array(FieldInput).max(KANBAN_LIMITS.fields).optional(),
        views: z.array(ViewInput).max(KANBAN_LIMITS.views).optional(),
        audience: AudienceInput.optional(),
      }),
      responses: returns.ok(Board),
    },
    async (c, { orgId, boardId }, userId) =>
      c.json(await updateBoard(kd, me(userId), orgId, boardId, c.req.valid("json")), 200),
  );

  workspace.delete(
    "/kanban/{boardId}",
    {
      summary: "Delete a board with its lists and cards",
      params: BoardParams,
      responses: returns.done,
    },
    async (c, { orgId, boardId }, userId) => {
      await deleteBoard(kd, me(userId), orgId, boardId);
      return c.body(null, 204);
    },
  );

  workspace.get(
    "/kanban/{boardId}/cards",
    {
      summary: "Search, filter, and sort cards on a board with pagination",
      params: BoardParams,
      query: z.object({
        q: z.string().max(200).optional(),
        listId: scalar.optionalUuid,
        label: z.string().max(64).optional(),
        memberId: z.string().max(120).optional(),
        done: boolQuery,
        archived: boolQuery,
        staleOnly: boolQuery,
        contactId: scalar.optionalUuid,
        companyId: scalar.optionalUuid,
        fieldFilters: z.string().max(4000).optional(),
        sortBy: z.string().max(80).optional(),
        sortDir: z.enum(["asc", "desc"]).optional(),
        limit: z.coerce.number().int().min(1).max(200).optional(),
        offset: z.coerce.number().int().min(0).optional(),
      }),
      responses: returns.object({ cards: z.array(Card), total: scalar.integer, hasMore: scalar.boolean }),
    },
    async (c, { orgId, boardId }, userId) => {
      const raw = c.req.valid("query");
      let parsedFilters: Record<string, string> | undefined;
      if (raw.fieldFilters) {
        try {
          const obj = JSON.parse(raw.fieldFilters);
          if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            parsedFilters = Object.fromEntries(
              Object.entries(obj as Record<string, unknown>).map(([k, v]) => [k, String(v ?? "")]),
            );
          }
        } catch {
          throw new ValidationError("fieldFilters must be JSON object", "kanban.field_filters");
        }
      }
      return c.json(
        await searchBoardCards(db, me(userId), orgId, boardId, {
          ...raw,
          fieldFilters: parsedFilters,
        }),
        200,
      );
    },
  );

  workspace.get(
    "/kanban/{boardId}/export.csv",
    {
      summary: "Export board cards to CSV",
      params: BoardParams,
      query: z.object({ includeArchived: boolQuery }),
      responses: {
        200: {
          description: "CSV export",
          content: { "text/csv": { schema: scalar.text } },
        },
        ...errors,
      },
    },
    async (c, { orgId, boardId }, userId) => {
      const { filename, csv } = await exportBoardCsv(db, me(userId), orgId, boardId, c.req.valid("query"));
      c.header("Content-Type", "text/csv; charset=utf-8");
      c.header("Content-Disposition", `attachment; filename="${filename}"`);
      return c.body(csv, 200);
    },
  );

  workspace.post(
    "/kanban/{boardId}/import-csv",
    {
      summary: "Import cards from CSV into a board",
      params: BoardParams,
      body: objectBody({
        csv: z.string().min(1).max(2_000_000),
        listId: scalar.optionalUuid,
        mapping: z.record(scalar.text, scalar.text).optional(),
      }),
      responses: returns.object({
        created: scalar.integer,
        errors: z.array(z.object({ row: scalar.integer, message: scalar.text })),
      }),
    },
    async (c, { orgId, boardId }, userId) =>
      c.json(await importBoardCsv(kd, me(userId), orgId, boardId, c.req.valid("json")), 200),
  );

  workspace.post(
    "/kanban/{boardId}/lists",
    {
      summary: "Add a list or funnel stage (at the end, or at `position`)",
      params: BoardParams,
      body: objectBody({
        name,
        ...listFields,
      }),
      responses: returns.created(List),
    },
    async (c, { orgId, boardId }, userId) =>
      c.json(await createList(kd, me(userId), orgId, boardId, c.req.valid("json")), 201),
  );

  workspace.patch(
    "/kanban-lists/{listId}",
    {
      summary: "Rename, reorder, or configure stage settings of a list",
      params: ListParams,
      body: objectBody({
        name: name.optional(),
        ...listFields,
      }),
      responses: returns.done,
    },
    async (c, { orgId, listId }, userId) => {
      await updateList(kd, me(userId), orgId, listId, c.req.valid("json"));
      return c.body(null, 204);
    },
  );

  workspace.delete(
    "/kanban-lists/{listId}",
    {
      summary: "Delete a list with its cards",
      params: ListParams,
      responses: returns.done,
    },
    async (c, { orgId, listId }, userId) => {
      await deleteList(kd, me(userId), orgId, listId);
      return c.body(null, 204);
    },
  );

  workspace.post(
    "/kanban/{boardId}/cards",
    {
      summary: "Add a card to one of the board's lists",
      params: BoardParams,
      body: body(CardPatch.extend({ title: z.string().min(1).max(2000), listId: scalar.uuid })),
      responses: returns.created(Card),
    },
    async (c, { orgId, boardId }, userId) =>
      c.json(await createCard(kd, me(userId), orgId, boardId, c.req.valid("json")), 201),
  );

  workspace.get(
    "/kanban-cards/{cardId}",
    {
      summary: "A card",
      params: CardParams,
      responses: returns.ok(Card),
    },
    async (c, { orgId, cardId }, userId) => c.json(await getCard(db, me(userId), orgId, cardId), 200),
  );

  workspace.get(
    "/kanban-cards/{cardId}/activity",
    {
      summary: "Immutable activity timeline for a card",
      params: CardParams,
      query: z.object({
        limit: z.coerce.number().int().min(1).max(200).optional(),
        offset: z.coerce.number().int().min(0).optional(),
      }),
      responses: returns.object({ items: z.array(CardActivity), total: scalar.integer }),
    },
    async (c, { orgId, cardId }, userId) =>
      c.json(await listCardActivity(db, me(userId), orgId, cardId, c.req.valid("query")), 200),
  );

  workspace.patch(
    "/kanban-cards/{cardId}",
    {
      summary: "Change a card, archive/restore it, or move it (`listId`, `position`)",
      params: CardParams,
      body: body(CardPatch),
      responses: returns.ok(Card),
    },
    async (c, { orgId, cardId }, userId) =>
      c.json(await updateCard(kd, me(userId), orgId, cardId, c.req.valid("json")), 200),
  );

  workspace.delete(
    "/kanban-cards/{cardId}",
    {
      summary: "Delete a card",
      params: CardParams,
      responses: returns.done,
    },
    async (c, { orgId, cardId }, userId) => {
      await deleteCard(kd, me(userId), orgId, cardId);
      return c.body(null, 204);
    },
  );

  workspace.post(
    "/kanban-cards/{cardId}/comments",
    {
      summary: "Comment on a card",
      params: CardParams,
      body: objectBody({
        text: z
          .string()
          .min(1)
          .max(KANBAN_LIMITS.comment * 2),
      }),
      responses: returns.created(Card),
    },
    async (c, { orgId, cardId }, userId) =>
      c.json(await addCardComment(kd, me(userId), orgId, cardId, c.req.valid("json").text), 201),
  );

  workspace.delete(
    "/kanban-cards/{cardId}/comments/{commentId}",
    {
      summary: "Take back one of my comments",
      params: CommentParams,
      responses: returns.ok(Card),
    },
    async (c, { orgId, cardId, commentId }, userId) =>
      c.json(await deleteCardComment(kd, me(userId), orgId, cardId, commentId), 200),
  );

  return app;
}
