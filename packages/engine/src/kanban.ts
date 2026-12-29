import type { PubSub } from "@dougbot/adapters";
import {
  and,
  asc,
  type Database,
  desc,
  type Executor,
  eq,
  inArray,
  isNotNull,
  isNull,
  or,
  schema,
  sql,
  type Transaction,
} from "@dougbot/db";
import type * as Wire from "@dougbot/ui/kanban";
import {
  compareKanbanValue,
  computeBoardAggregations,
  kanbanField,
  kanbanFieldMatch,
  kanbanPage,
} from "@dougbot/ui/kanban";
import { recordAudit } from "./audit";
import { formatCsv, importedCsvCell, parseCsvRecords } from "./csv";
import { ForbiddenError, NotFoundError, ValidationError } from "./errors";
import { publishListChanged } from "./events";
import { cutText, pgSafeStringify, pgSafeText } from "./format";
import {
  boardAuthor as authorOf,
  type BoardAudience,
  boardAudienceOf,
  boardReadersAmong,
  canManageBoardAccess,
  canSeeBoardRow,
  cleanBoardAudience,
  filterVisibleBoards,
  KANBAN_AUDIENCE_MAX,
  KANBAN_AUDIENCE_MODES,
  type KanbanActor,
  requireKanbanWriter as mayChange,
  requireKanbanReader as mayRead,
  requireBoardAccess,
  requireBoardManageAccess,
  visibleBoardIdsFor,
} from "./kanban-access";
import { fireKanbanCardCreated, fireKanbanCardUpdated } from "./kanban-events";
import { notifyKanbanCardAssigned, notifyKanbanCardComment } from "./notification-producers";
import { can, getMembership } from "./organizations";
import { UUID } from "./uuid";

type KanbanActivityKind = schema.KanbanActivityKind;
type KanbanBoardKind = schema.KanbanBoardKind;
type KanbanCardLink = schema.KanbanCardLink;
type KanbanCardValues = schema.KanbanCardValues;
type KanbanCheckItem = schema.KanbanCheckItem;
type KanbanComment = schema.KanbanComment;
type KanbanFieldDef = schema.KanbanFieldDef;
type KanbanFieldOption = schema.KanbanFieldOption;
type KanbanFieldType = schema.KanbanFieldType;
type KanbanLabel = schema.KanbanLabel;
type KanbanLinkKind = schema.KanbanLinkKind;
type KanbanMember = schema.KanbanMember;
type KanbanStageKind = schema.KanbanStageKind;
type KanbanViewDef = schema.KanbanViewDef;

export {
  type BoardAudience,
  boardReadersAmong,
  canManageBoardAccess,
  canSeeBoardRow,
  KANBAN_AUDIENCE_MAX,
  KANBAN_AUDIENCE_MODES,
  type KanbanActor,
  visibleBoardIdsFor,
};

const {
  agents,
  crmCompanies,
  crmContacts,
  kanbanBoards,
  kanbanCardActivity,
  kanbanCards,
  kanbanLists,
  organizationMembers,
} = schema;

/**
 * Boards & Flexible CRM Engine (`docs/adr/doug-0050-boards.md`, `docs/adr/doug-0088-flexible-crm-boards.md`).
 */

export const KANBAN_LIMITS = {
  boards: 500,
  lists: 60,
  cards: 3000,
  name: 120,
  title: 500,
  description: 20_000,
  labels: 30,
  checklist: 200,
  checkText: 300,
  members: 20,
  comments: 500,
  comment: 4000,
  fields: 40,
  fieldOptions: 40,
  views: 20,
  links: 20,
  textValue: 1000,
  csvRows: 1000,
} as const;

export const KANBAN_COLORS = ["gray", "red", "orange", "yellow", "green", "teal", "blue", "purple", "pink"] as const;
export const KANBAN_BOARD_KINDS: readonly KanbanBoardKind[] = ["board", "crm"];
export const KANBAN_FIELD_TYPES: readonly KanbanFieldType[] = [
  "currency",
  "number",
  "text",
  "select",
  "multi_select",
  "date",
  "datetime",
  "email",
  "phone",
  "url",
  "checkbox",
  "person",
  "contact",
];
export const KANBAN_STAGE_KINDS: readonly KanbanStageKind[] = ["open", "won", "lost"];
export const KANBAN_LINK_KINDS: readonly KanbanLinkKind[] = [
  "whatsapp",
  "issue",
  "artifact",
  "mail",
  "calendar",
  "url",
];

export interface KanbanDeps {
  db: Database;
  pubsub?: PubSub;
}

export type KanbanAuthor = Wire.KanbanAuthor;
export type KanbanCardContactSummary = Wire.KanbanCardContactSummary;
export type KanbanCardCompanySummary = Wire.KanbanCardCompanySummary;
export type KanbanFieldAggregation = Wire.KanbanFieldAggregation;
export type KanbanListAggregation = Wire.KanbanListAggregation;
export type KanbanBoardAggregations = Wire.KanbanBoardAggregations;

// Clients accept older servers. This engine always includes CRM data, except optional relation summaries.
export interface KanbanCardView extends Wire.KanbanCard {
  values: KanbanCardValues;
  stageEnteredAt: string;
  archivedAt: string | null;
  contactId: string | null;
  companyId: string | null;
  links: KanbanCardLink[];
}

export interface KanbanListView extends Required<Wire.KanbanList> {
  cards: KanbanCardView[];
}

export type KanbanBoardSummary = Required<Wire.KanbanBoardSummary>;
export interface KanbanBoardView extends Required<Wire.KanbanBoard> {
  lists: KanbanListView[];
}

export interface KanbanCardActivityView extends Wire.KanbanCardActivity {
  kind: KanbanActivityKind;
}

type CardRow = typeof kanbanCards.$inferSelect;
type ListRow = typeof kanbanLists.$inferSelect;
type BoardRow = typeof kanbanBoards.$inferSelect;
type ActivityRow = typeof kanbanCardActivity.$inferSelect;

const newId = () => Bun.randomUUIDv7();

const shortText = (raw: string, max: number) => cutText(pgSafeText(raw).replace(/\s+/g, " ").trim(), max);

const oneLine = (raw: string, max: number, what: string) => {
  const text = shortText(raw, max);
  if (!text) throw new ValidationError(`Give the ${what} a name`, "kanban.name");
  return text;
};

const longText = (raw: string, max: number) => cutText(pgSafeText(raw).replace(/\r\n?/g, "\n"), max);

const DUE = /^\d{4}-\d{2}-\d{2}$/;
function cleanDue(due: string | null | undefined): string | null {
  if (due === null || due === undefined || due === "") return null;
  const ts = Date.parse(`${due}T00:00:00Z`);
  if (!DUE.test(due) || Number.isNaN(ts) || new Date(ts).toISOString().slice(0, 10) !== due)
    throw new ValidationError("A due date is a day, YYYY-MM-DD", "kanban.due");
  return due;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^[+\d\s().-]{6,32}$/;

function validHttpUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ValidationError("URL must be valid http:// or https://", "kanban.url");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ValidationError("Only http and https URLs are allowed", "kanban.url");
  }
  return url.toString();
}

async function boardRow(db: Database, orgId: string, boardId: string, lock = false): Promise<BoardRow> {
  const query = db
    .select()
    .from(kanbanBoards)
    .where(and(eq(kanbanBoards.id, boardId), eq(kanbanBoards.orgId, orgId)));
  const [row] = await (lock ? query.for("update") : query);
  if (!row) throw new NotFoundError("Board not found", "kanban.not_found");
  return row;
}

async function listRow(db: Database, orgId: string, listId: string): Promise<ListRow> {
  const [row] = await db
    .select()
    .from(kanbanLists)
    .where(and(eq(kanbanLists.id, listId), eq(kanbanLists.orgId, orgId)));
  if (!row) throw new NotFoundError("List not found", "kanban.not_found");
  return row;
}

async function accessibleCard(db: Executor, actor: KanbanActor, orgId: string, cardId: string, lock = false) {
  const query = db
    .select({ card: kanbanCards, board: kanbanBoards, listName: kanbanLists.name })
    .from(kanbanCards)
    .innerJoin(kanbanBoards, and(eq(kanbanBoards.id, kanbanCards.boardId), eq(kanbanBoards.orgId, kanbanCards.orgId)))
    .innerJoin(kanbanLists, and(eq(kanbanLists.id, kanbanCards.listId), eq(kanbanLists.boardId, kanbanBoards.id)))
    .where(and(eq(kanbanCards.id, cardId), eq(kanbanCards.orgId, orgId)));
  const [row] = await (lock ? query.for("update", { of: kanbanCards }) : query);
  if (!row) throw new NotFoundError("Card not found", "kanban.not_found");
  await requireBoardAccess(db, actor, row.board);
  return row;
}

async function touched(deps: KanbanDeps, orgId: string, boardId: string) {
  await deps.db.update(kanbanBoards).set({ updatedAt: new Date() }).where(eq(kanbanBoards.id, boardId));
  await publishListChanged(deps.pubsub, orgId, "kanban");
}

function cleanLabels(labels: { id?: string; name: string; color: string }[]): KanbanLabel[] {
  return labels.slice(0, KANBAN_LIMITS.labels).map((l) => ({
    id: l.id && /^[\w-]{1,64}$/.test(l.id) ? l.id : newId(),
    name: shortText(l.name, 60),
    color: (KANBAN_COLORS as readonly string[]).includes(l.color) ? l.color : "gray",
  }));
}

function cleanBoardKind(kind: KanbanBoardKind | undefined): KanbanBoardKind {
  if (kind === undefined) return "board";
  if (!(KANBAN_BOARD_KINDS as readonly string[]).includes(kind)) {
    throw new ValidationError("Unknown board kind", "kanban.kind");
  }
  return kind;
}

export type BoardFieldInput = Wire.KanbanFieldInput;

function cleanBoardFields(fields: BoardFieldInput[]): KanbanFieldDef[] {
  const seen = new Set<string>();
  const out: KanbanFieldDef[] = [];
  for (const raw of fields.slice(0, KANBAN_LIMITS.fields)) {
    if (!(KANBAN_FIELD_TYPES as readonly string[]).includes(raw.type)) {
      throw new ValidationError(`Unsupported field type: ${raw.type}`, "kanban.field_type");
    }
    const name = oneLine(raw.name, 80, "field");
    let id = raw.id && /^[\w-]{1,64}$/.test(raw.id) ? raw.id : newId();
    while (seen.has(id)) id = newId();
    seen.add(id);

    const def: KanbanFieldDef = {
      id,
      name,
      type: raw.type,
      ...(raw.required !== undefined && { required: raw.required === true }),
      ...(raw.showOnCard !== undefined && { showOnCard: raw.showOnCard === true }),
    };

    if (raw.type === "currency") {
      const currency =
        cutText(
          pgSafeText(raw.currency ?? "BRL")
            .trim()
            .toUpperCase(),
          8,
        ) || "BRL";
      def.currency = currency;
    }

    if (raw.type === "select" || raw.type === "multi_select") {
      const optSeen = new Set<string>();
      const opts: KanbanFieldOption[] = [];
      for (const opt of (raw.options ?? []).slice(0, KANBAN_LIMITS.fieldOptions)) {
        const label = oneLine(opt.label, 80, "option");
        let optId = opt.id && /^[\w-]{1,64}$/.test(opt.id) ? opt.id : newId();
        while (optSeen.has(optId)) optId = newId();
        optSeen.add(optId);
        opts.push({
          id: optId,
          label,
          ...(opt.color && (KANBAN_COLORS as readonly string[]).includes(opt.color) ? { color: opt.color } : {}),
        });
      }
      def.options = opts;
    }

    out.push(def);
  }
  return out;
}

function cleanBoardViews(views: KanbanViewDef[]): KanbanViewDef[] {
  const out: KanbanViewDef[] = [];
  const seen = new Set<string>();
  for (const v of views.slice(0, KANBAN_LIMITS.views)) {
    if (!["board", "table", "calendar"].includes(v.kind)) continue;
    const name = oneLine(v.name, 80, "view");
    let id = v.id && /^[\w-]{1,64}$/.test(v.id) ? v.id : newId();
    while (seen.has(id)) id = newId();
    seen.add(id);
    out.push({
      id,
      name,
      kind: v.kind,
      ...(v.filters ? { filters: v.filters } : {}),
      ...(v.sort ? { sort: v.sort } : {}),
      ...(v.columns ? { columns: v.columns.slice(0, 50) } : {}),
    });
  }
  // Filter keys and sort columns may be field ids. Never silently rename one during cleanup.
  if (pgSafeStringify(out) !== JSON.stringify(out))
    throw new ValidationError("Invalid view text", "kanban.field_value");
  return out;
}

function cleanStageKind(kind: KanbanStageKind | null | undefined): KanbanStageKind | null {
  if (kind === undefined || kind === null) return null;
  if (!(KANBAN_STAGE_KINDS as readonly string[]).includes(kind)) {
    throw new ValidationError("Unknown stage kind", "kanban.stage_kind");
  }
  return kind;
}

function cleanPositiveInt(val: number | null | undefined, max: number, code: string): number | null {
  if (val === undefined || val === null) return null;
  const n = Math.floor(val);
  if (!Number.isFinite(val) || n < 1 || n > max) {
    throw new ValidationError(`Value must be between 1 and ${max}`, code);
  }
  return n;
}

async function cleanLinks(db: Database, orgId: string, links: KanbanCardLink[]): Promise<KanbanCardLink[]> {
  const input = links.slice(0, KANBAN_LIMITS.links);
  const out = new Map<string, KanbanCardLink>();
  const ids = (kind: KanbanLinkKind) =>
    input
      .filter((l) => l.kind === kind)
      .map((l) => l.id.trim())
      .filter((id) => UUID.test(id));
  const [issues, chats] = await Promise.all([
    allowedIds(db, orgId, schema.issues, ids("issue")),
    allowedIds(db, orgId, schema.whatsappChats, ids("whatsapp")),
  ]);
  for (const link of input) {
    if (!(KANBAN_LINK_KINDS as readonly string[]).includes(link.kind)) {
      throw new ValidationError(`Unsupported link kind: ${link.kind}`, "kanban.link");
    }
    if (pgSafeText(link.id) !== link.id || (link.kind !== "url" && link.id.trim().length > 200))
      throw new ValidationError("Invalid link id", "kanban.link");
    const id = link.kind === "url" ? validHttpUrl(link.id) : link.id.trim();
    if (!id) throw new ValidationError("Link id cannot be empty", "kanban.link");
    const key = `${link.kind}:${id}`;
    if (out.has(key)) continue;
    if (link.kind === "issue" || link.kind === "whatsapp") {
      const issue = link.kind === "issue";
      // PostgreSQL accepts other UUID spellings too. Preserve those inputs and the original link text.
      const found = UUID.test(id)
        ? (issue ? issues : chats).has(id.toLowerCase())
        : (await allowedIds(db, orgId, issue ? schema.issues : schema.whatsappChats, [id])).size;
      if (!found)
        throw new ValidationError(`Linked ${issue ? "issue" : "WhatsApp chat"} not found in workspace`, "kanban.link");
    }
    const label = shortText(link.label ?? "", 120);
    out.set(key, { kind: link.kind, id, ...(label ? { label } : {}) });
  }
  return [...out.values()];
}

// Every allowed field id is data, including constructor and __proto__.
const own = <T>(record: Record<string, T> | undefined, key: string) =>
  record && Object.hasOwn(record, key) ? record[key] : undefined;

/** Read only the ids mentioned in this operation, always scoped to its workspace. */
async function allowedIds(
  db: Executor,
  orgId: string,
  table:
    | typeof organizationMembers
    | typeof agents
    | typeof crmContacts
    | typeof schema.issues
    | typeof schema.whatsappChats,
  ids: string[],
) {
  if (!ids.length) return new Set<string>();
  const id = "id" in table ? table.id : table.userId;
  const rows = await db
    .select({ id })
    .from(table)
    .where(and(eq(table.orgId, orgId), inArray(id, [...new Set(ids)])));
  return new Set(rows.map((r) => r.id));
}

function fieldText(raw: unknown, name: string, format: string) {
  if (typeof raw !== "string") throw new ValidationError(`Field "${name}" requires ${format}`, "kanban.field_value");
  return raw;
}

function normalizeValues(
  byId: Map<string, KanbanFieldDef>,
  patchValues: Record<string, unknown>,
  existingValues: KanbanCardValues,
) {
  const result: KanbanCardValues = Object.assign(Object.create(null), existingValues);
  const personIdsToCheck: string[] = [];
  const contactIdsToCheck: string[] = [];

  for (const [key, raw] of Object.entries(patchValues)) {
    const def = byId.get(key);
    if (!def) {
      throw new ValidationError(`Unknown board field: ${key}`, "kanban.field_unknown");
    }
    if (raw === null || raw === undefined || raw === "") {
      delete result[key];
      continue;
    }

    switch (def.type) {
      case "currency":
      case "number": {
        if (typeof raw !== "number" || !Number.isFinite(raw)) {
          throw new ValidationError(`Field "${def.name}" requires a finite number`, "kanban.field_value");
        }
        result[key] = raw;
        break;
      }
      case "text": {
        const text = fieldText(raw, def.name, "text");
        const trimmed = cutText(pgSafeText(text).replace(/\r\n?/g, "\n").trim(), KANBAN_LIMITS.textValue);
        if (!trimmed) delete result[key];
        else result[key] = trimmed;
        break;
      }
      case "select":
      case "multi_select": {
        const single = def.type === "select";
        const items = single ? [fieldText(raw, def.name, "an option id")] : raw;
        if (!Array.isArray(items))
          throw new ValidationError(`Field "${def.name}" requires an array of option ids`, "kanban.field_value");
        const options = def.options ?? [];
        const picked = new Set<string>();
        for (const item of items) {
          const label = typeof item === "string" ? item.trim().toLowerCase() : null;
          const match = options.find((o) => o.id === item) ?? options.find((o) => o.label.toLowerCase() === label);
          if (!match)
            throw new ValidationError(`Invalid option ${single ? "for" : "in"} "${def.name}"`, "kanban.field_value");
          picked.add(match.id);
        }
        const selected = [...picked];
        result[key] = single ? (selected[0] ?? null) : selected;
        break;
      }
      case "date":
        result[key] = cleanDue(fieldText(raw, def.name, "YYYY-MM-DD"));
        break;
      case "datetime": {
        if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(raw.trim())) {
          throw new ValidationError(`Field "${def.name}" requires an ISO datetime`, "kanban.field_value");
        }
        const parsed = Date.parse(raw.trim());
        if (Number.isNaN(parsed)) {
          throw new ValidationError(`Field "${def.name}" has an invalid datetime`, "kanban.field_value");
        }
        result[key] = new Date(parsed).toISOString();
        break;
      }
      case "email": {
        const em = fieldText(raw, def.name, "an email address").trim().toLowerCase();
        if (em.length > 254 || pgSafeText(em) !== em || !EMAIL_RE.test(em)) {
          throw new ValidationError(`Field "${def.name}" must be a valid email`, "kanban.field_value");
        }
        result[key] = em;
        break;
      }
      case "phone": {
        const ph = fieldText(raw, def.name, "a phone number").trim();
        if (!PHONE_RE.test(ph) || ph.replace(/\D/g, "").length < 6) {
          throw new ValidationError(`Field "${def.name}" must be a valid phone number`, "kanban.field_value");
        }
        result[key] = ph;
        break;
      }
      case "url":
        result[key] = validHttpUrl(fieldText(raw, def.name, "a URL"));
        break;
      case "checkbox": {
        if (typeof raw !== "boolean") {
          throw new ValidationError(`Field "${def.name}" requires a boolean`, "kanban.field_value");
        }
        result[key] = raw;
        break;
      }
      case "person":
      case "contact": {
        const person = def.type === "person";
        if (typeof raw !== "string" || !raw.trim() || pgSafeText(raw) !== raw)
          throw new ValidationError(
            `Field "${def.name}" requires a ${person ? "user" : "contact"} id`,
            "kanban.field_value",
          );
        const id = person ? raw.trim() : raw.trim().toLowerCase();
        if (!person && !UUID.test(id))
          throw new ValidationError("Contact field references unknown CRM contact", "kanban.field_value");
        (person ? personIdsToCheck : contactIdsToCheck).push(id);
        result[key] = id;
        break;
      }
    }
  }

  // Spread preserves own keys like __proto__ while giving Drizzle an ordinary object.
  return { values: { ...result }, people: personIdsToCheck, contacts: contactIdsToCheck };
}

/** Defer each row's errors until after its title and capacity checks. Validate only patched references. */
async function checkValues<T>(
  db: Executor,
  orgId: string,
  fields: Map<string, KanbanFieldDef>,
  rows: T[],
  patch: (row: T) => Record<string, unknown>,
  existing: KanbanCardValues = {},
) {
  const people: string[] = [],
    contacts: string[] = [];
  const normalized = rows.map((row) => {
    try {
      const item = normalizeValues(fields, patch(row), existing);
      people.push(...item.people);
      contacts.push(...item.contacts);
      return item;
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      return error;
    }
  });
  const [members, customers] = await Promise.all([
    allowedIds(db, orgId, organizationMembers, people),
    allowedIds(db, orgId, crmContacts, contacts),
  ]);
  return (index: number) => {
    const item = normalized[index];
    if (!item) throw new RangeError("Missing card values");
    if (item instanceof ValidationError) throw item;
    if (item.people.some((id) => !members.has(id)))
      throw new ValidationError("Person field references non-member user", "kanban.field_value");
    if (item.contacts.some((id) => !customers.has(id)))
      throw new ValidationError("Contact field references unknown CRM contact", "kanban.field_value");
    return item.values;
  };
}

export async function validateCardValues(
  db: Database,
  orgId: string,
  boardFields: readonly KanbanFieldDef[],
  patchValues: Record<string, unknown>,
  existingValues: KanbanCardValues = {},
): Promise<KanbanCardValues> {
  const fields = new Map(boardFields.map((f) => [f.id, f]));
  const checked = await checkValues(db, orgId, fields, [patchValues], (row) => row, existingValues);
  return checked(0);
}

async function resolveCardRelations(
  db: Database,
  orgId: string,
  cards: readonly CardRow[],
): Promise<{
  contacts: Map<string, KanbanCardContactSummary>;
  companies: Map<string, KanbanCardCompanySummary>;
}> {
  const contactIds = [...new Set(cards.flatMap((c) => (c.contactId ? [c.contactId] : [])))];
  const companyIds = new Set<string>(cards.flatMap((c) => (c.companyId ? [c.companyId] : [])));
  const { id, name, email, phone, companyId } = crmContacts;

  const contactRows =
    contactIds.length > 0
      ? await db
          .select({ id, name, email, phone, companyId })
          .from(crmContacts)
          .where(and(eq(crmContacts.orgId, orgId), inArray(crmContacts.id, contactIds)))
      : [];
  for (const ct of contactRows) {
    if (ct.companyId) companyIds.add(ct.companyId);
  }
  const allCompanyIds = [...companyIds];
  const companyRows =
    allCompanyIds.length > 0
      ? await db
          .select({ id: crmCompanies.id, name: crmCompanies.name, domain: crmCompanies.domain })
          .from(crmCompanies)
          .where(and(eq(crmCompanies.orgId, orgId), inArray(crmCompanies.id, allCompanyIds)))
      : [];
  const companies = new Map(companyRows.map((co) => [co.id, co]));
  const contacts = new Map(
    contactRows.map((ct) => [
      ct.id,
      { ...ct, companyName: ct.companyId ? (companies.get(ct.companyId)?.name ?? null) : null },
    ]),
  );
  return { contacts, companies };
}

const cardView = (
  c: CardRow,
  rels?: { contacts: Map<string, KanbanCardContactSummary>; companies: Map<string, KanbanCardCompanySummary> },
): KanbanCardView => ({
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
  values: c.values ?? {},
  stageEnteredAt: c.stageEnteredAt.toISOString(),
  archivedAt: c.archivedAt ? c.archivedAt.toISOString() : null,
  contactId: c.contactId ?? null,
  companyId: c.companyId ?? null,
  links: c.links ?? [],
  ...(rels && { contact: c.contactId ? (rels.contacts.get(c.contactId) ?? null) : null }),
  ...(rels && { company: c.companyId ? (rels.companies.get(c.companyId) ?? null) : null }),
  createdBy: { type: c.createdByType, id: c.createdById },
  createdAt: c.createdAt.toISOString(),
  updatedAt: c.updatedAt.toISOString(),
});

const activityView = (r: ActivityRow): KanbanCardActivityView => ({
  id: r.id,
  boardId: r.boardId,
  cardId: r.cardId,
  actorType: r.actorType,
  actorId: r.actorId,
  kind: r.kind,
  diff: r.diff ?? {},
  createdAt: r.createdAt.toISOString(),
});

export { computeBoardAggregations, isCardStale } from "@dougbot/ui/kanban";

type ActivityChange = Pick<ActivityRow, "kind" | "diff">;
async function recordCardActivity(tx: Executor, actor: KanbanActor, card: CardRow, ...changes: ActivityChange[]) {
  if (!changes.length) return;
  const { type: actorType, id: actorId } = authorOf(actor);
  const base = { orgId: card.orgId, boardId: card.boardId, cardId: card.id, actorType, actorId };
  await tx.insert(kanbanCardActivity).values(changes.map((change) => ({ ...base, ...change })));
}

// ── Boards ────────────────────────────────────────────────────────────────────────────────────────────────────────

export async function listBoards(db: Database, actor: KanbanActor, orgId: string): Promise<KanbanBoardSummary[]> {
  await mayRead(db, actor, orgId);
  const rows = await db
    .select({
      board: kanbanBoards,
      // Named in full: Drizzle writes a lone table's columns without it, which the subquery would read as its own.
      lists: sql<number>`(select count(*)::int from "kanban_lists" l where l.board_id = "kanban_boards"."id")`,
      cards: sql<number>`(select count(*)::int from "kanban_cards" c where c.board_id = "kanban_boards"."id" and c.archived_at is null)`,
      done: sql<number>`(select count(*)::int from "kanban_cards" c where c.board_id = "kanban_boards"."id" and c.archived_at is null and c.done)`,
    })
    .from(kanbanBoards)
    .where(eq(kanbanBoards.orgId, orgId))
    .orderBy(desc(kanbanBoards.updatedAt));

  const visibleRows = await filterVisibleBoards(
    db,
    actor,
    orgId,
    rows.map((r) => ({ ...r.board, _meta: r })),
  );

  const uid = actor.type === "person" ? actor.userId : (actor.onBehalfOfUserId ?? null);
  const membership = uid ? await getMembership(db, uid, orgId) : null;
  const isOrgAdmin = membership ? membership.role === "owner" || can(membership, "administrator") : false;

  return visibleRows.map((entry) => {
    const { board, lists, cards, done } = entry._meta;
    const isCreator = Boolean(uid && board.createdByType === "person" && board.createdById === uid);
    return {
      id: board.id,
      name: board.name,
      description: board.description,
      kind: board.kind,
      fields: board.fields ?? [],
      views: board.views ?? [],
      audience: boardAudienceOf(board),
      canManageAccess: Boolean(uid && (isCreator || isOrgAdmin)),
      lists: Number(lists ?? 0),
      cards: Number(cards ?? 0),
      done: Number(done ?? 0),
      createdBy: { type: board.createdByType, id: board.createdById },
      createdAt: board.createdAt.toISOString(),
      updatedAt: board.updatedAt.toISOString(),
    };
  });
}

export async function getBoard(
  db: Database,
  actor: KanbanActor,
  orgId: string,
  boardId: string,
  options: { includeArchived?: boolean } = {},
): Promise<KanbanBoardView> {
  await mayRead(db, actor, orgId);
  const board = await boardRow(db, orgId, boardId);
  await requireBoardAccess(db, actor, board);
  const [lists, allCards, canManageAccess] = await Promise.all([
    db.select().from(kanbanLists).where(eq(kanbanLists.boardId, board.id)).orderBy(asc(kanbanLists.position)),
    db
      .select()
      .from(kanbanCards)
      .where(eq(kanbanCards.boardId, board.id))
      .orderBy(asc(kanbanCards.position), asc(kanbanCards.createdAt), asc(kanbanCards.id)),
    canManageBoardAccess(db, actor, board),
  ]);
  // Older boards can have gaps after deletions. Match the ranks used by reindex before hiding archives.
  const counts = new Map<string, number>();
  for (const card of allCards) {
    card.position = counts.get(card.listId) ?? 0;
    counts.set(card.listId, card.position + 1);
  }
  const cards = options.includeArchived ? allCards : allCards.filter((c) => !c.archivedAt);
  const rels = await resolveCardRelations(db, orgId, cards);
  const byList = new Map<string, KanbanCardView[]>();
  for (const c of cards) {
    const group = byList.get(c.listId) ?? [];
    group.push(cardView(c, rels));
    byList.set(c.listId, group);
  }
  return {
    id: board.id,
    name: board.name,
    description: board.description,
    kind: board.kind,
    labels: board.labels,
    fields: board.fields ?? [],
    views: board.views ?? [],
    audience: boardAudienceOf(board),
    canManageAccess,
    aggregations: computeBoardAggregations(board.fields ?? [], lists, allCards),
    createdBy: { type: board.createdByType, id: board.createdById },
    createdAt: board.createdAt.toISOString(),
    updatedAt: board.updatedAt.toISOString(),
    lists: lists.map((l, position) => ({
      id: l.id,
      name: l.name,
      position,
      cardCount: counts.get(l.id) ?? 0,
      stageKind: l.stageKind ?? null,
      wipLimit: l.wipLimit ?? null,
      staleAfterHours: l.staleAfterHours ?? null,
      cards: byList.get(l.id) ?? [],
    })),
  };
}

export type CreateBoardListInput = Wire.CreateKanbanBoardListInput;
export interface CreateBoardInput extends Omit<Wire.CreateKanbanBoardInput, "labels"> {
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
  const creatorUserId = actor.type === "person" ? actor.userId : (actor.onBehalfOfUserId ?? null);
  const lists = (input.lists ?? []).slice(0, KANBAN_LIMITS.lists).map((item) =>
    typeof item === "string"
      ? {
          name: oneLine(item, KANBAN_LIMITS.name, "list"),
          stageKind: null,
          wipLimit: null,
          staleAfterHours: null,
        }
      : {
          name: oneLine(item.name, KANBAN_LIMITS.name, "list"),
          stageKind: cleanStageKind(item.stageKind),
          wipLimit: cleanPositiveInt(item.wipLimit, 1000, "kanban.wip_limit"),
          staleAfterHours: cleanPositiveInt(item.staleAfterHours, 24 * 365, "kanban.stale_after_hours"),
        },
  );
  const kind = cleanBoardKind(input.kind);
  const fields = cleanBoardFields(input.fields ?? []);
  const views = cleanBoardViews(input.views ?? []);
  const audience = await cleanBoardAudience(
    db,
    orgId,
    input.audience ?? { mode: "everyone", userIds: [], roleIds: [] },
    creatorUserId,
  );
  const labels = cleanLabels(input.labels ?? []);
  const board = await db.transaction(async (tx) => {
    const [created] = await tx
      .insert(kanbanBoards)
      .values({
        orgId,
        name: oneLine(input.name, KANBAN_LIMITS.name, "board"),
        description: longText(input.description ?? "", KANBAN_LIMITS.description),
        kind,
        labels,
        fields,
        views,
        audienceMode: audience.audienceMode,
        audienceUserIds: audience.audienceUserIds,
        audienceRoleIds: audience.audienceRoleIds,
        createdByType: author.type,
        createdById: author.id,
      })
      .returning();
    if (!created) throw new Error("board insert failed");
    if (lists.length) {
      await tx.insert(kanbanLists).values(
        lists.map((l, position) => ({
          orgId,
          boardId: created.id,
          name: l.name,
          position,
          stageKind: l.stageKind,
          wipLimit: l.wipLimit,
          staleAfterHours: l.staleAfterHours,
        })),
      );
    }
    await recordAudit(tx, {
      orgId,
      actor: author,
      action: "kanban.board_created",
      target: { type: "board", id: created.id },
      details: { name: created.name, kind },
    });
    return created;
  });
  await publishListChanged(deps.pubsub, orgId, "kanban");
  return getBoard(db, actor, orgId, board.id);
}

export interface UpdateBoardInput extends Omit<Wire.UpdateKanbanBoardInput, "labels"> {
  labels?: { id?: string; name: string; color: string }[];
}

export async function updateBoard(
  deps: KanbanDeps,
  actor: KanbanActor,
  orgId: string,
  boardId: string,
  patch: UpdateBoardInput,
): Promise<KanbanBoardView> {
  const { db } = deps;
  await mayChange(db, actor, orgId);
  const board = await boardRow(db, orgId, boardId);
  await requireBoardAccess(db, actor, board);
  if (patch.audience !== undefined) {
    await requireBoardManageAccess(db, actor, board);
  }
  const labels = patch.labels === undefined ? undefined : cleanLabels(patch.labels);
  const fields = patch.fields === undefined ? undefined : cleanBoardFields(patch.fields);
  const views = patch.views === undefined ? undefined : cleanBoardViews(patch.views);
  const kind = patch.kind === undefined ? undefined : cleanBoardKind(patch.kind);
  const creatorUserId = board.createdByType === "person" ? board.createdById : null;
  const audience =
    patch.audience === undefined ? undefined : await cleanBoardAudience(db, orgId, patch.audience, creatorUserId);

  await db.transaction(async (tx) => {
    await tx
      .update(kanbanBoards)
      .set({
        ...(patch.name !== undefined && { name: oneLine(patch.name, KANBAN_LIMITS.name, "board") }),
        ...(patch.description !== undefined && {
          description: longText(patch.description, KANBAN_LIMITS.description),
        }),
        ...(kind !== undefined && { kind }),
        ...(labels !== undefined && { labels }),
        ...(fields !== undefined && { fields }),
        ...(views !== undefined && { views }),
        ...(audience !== undefined && {
          audienceMode: audience.audienceMode,
          audienceUserIds: audience.audienceUserIds,
          audienceRoleIds: audience.audienceRoleIds,
        }),
        updatedAt: new Date(),
      })
      .where(eq(kanbanBoards.id, board.id));

    if (labels || fields) {
      // Filter the live row in place, including archived cards. A label may occur more than once.
      const ids = (items: { id: string }[]) => sql`${JSON.stringify(items.map((item) => item.id))}::jsonb`;
      const keepLabels = labels && ids(labels);
      const keepFields = fields && ids(fields);
      const c = kanbanCards;
      await tx
        .update(c)
        .set({
          labels:
            keepLabels &&
            sql`coalesce((select jsonb_agg(item order by ord)
          from jsonb_array_elements_text(${c.labels}) with ordinality as labels(item,ord)
          where ${keepLabels} ? item), '[]'::jsonb)`,
          values:
            keepFields &&
            sql`coalesce((select jsonb_object_agg(key,value)
          from jsonb_each(${c.values}) where ${keepFields} ? key), '{}'::jsonb)`,
        })
        .where(
          and(
            eq(c.orgId, orgId),
            eq(c.boardId, board.id),
            or(
              keepLabels && sql`not (${c.labels} <@ ${keepLabels})`,
              keepFields && sql`exists(select 1 from jsonb_object_keys(${c.values}) k where not (${keepFields} ? k))`,
            ),
          ),
        );
    }

    if (audience) {
      await recordAudit(tx, {
        orgId,
        actor: authorOf(actor),
        action: "kanban.board_audience_changed",
        target: { type: "board", id: board.id },
        details: {
          mode: audience.audienceMode,
          userCount: audience.audienceUserIds.length,
          roleCount: audience.audienceRoleIds.length,
        },
      });
    }
  });
  await publishListChanged(deps.pubsub, orgId, "kanban");
  return getBoard(db, actor, orgId, board.id);
}

export async function deleteBoard(deps: KanbanDeps, actor: KanbanActor, orgId: string, boardId: string) {
  const { db } = deps;
  await mayChange(db, actor, orgId);
  const board = await boardRow(db, orgId, boardId);
  await requireBoardManageAccess(db, actor, board);
  await db.transaction(async (tx) => {
    await tx.delete(kanbanBoards).where(eq(kanbanBoards.id, board.id));
    await recordAudit(tx, {
      orgId,
      actor: authorOf(actor),
      action: "kanban.board_deleted",
      target: { type: "board", id: board.id },
      details: { name: board.name },
    });
  });
  await publishListChanged(deps.pubsub, orgId, "kanban");
}

// ── Lists ─────────────────────────────────────────────────────────────────────────────────────────────────────────

// Take the board lock before reading limits, sibling positions or a card's prior values.
// The board touch commits with the change, and a denied or failed edit rolls it back.
async function editBoardItems<T>(
  deps: KanbanDeps,
  actor: KanbanActor,
  orgId: string,
  target: { boardId: string } | { listId: string } | { cardId: string },
  edit: (tx: Transaction, board: BoardRow) => Promise<T>,
): Promise<T> {
  await mayChange(deps.db, actor, orgId);
  const result = await deps.db.transaction(async (tx) => {
    const boardId =
      "boardId" in target
        ? target.boardId
        : "listId" in target
          ? tx
              .select({ id: kanbanLists.boardId })
              .from(kanbanLists)
              .where(and(eq(kanbanLists.orgId, orgId), eq(kanbanLists.id, target.listId)))
          : tx
              .select({ id: kanbanCards.boardId })
              .from(kanbanCards)
              .where(and(eq(kanbanCards.orgId, orgId), eq(kanbanCards.id, target.cardId)));
    const [board] = await tx
      .update(kanbanBoards)
      .set({ updatedAt: new Date() })
      .where(and(eq(kanbanBoards.orgId, orgId), eq(kanbanBoards.id, boardId)))
      .returning();
    if (!board) {
      const what = "boardId" in target ? "Board" : "listId" in target ? "List" : "Card";
      throw new NotFoundError(`${what} not found`, "kanban.not_found");
    }
    await requireBoardAccess(tx, actor, board);
    return edit(tx, board);
  });
  await publishListChanged(deps.pubsub, orgId, "kanban");
  return result;
}

// Rank the siblings without the moving item, then open a single slot at its clamped position.
// A move out of a list just closes the gap. Unchanged rows are never rewritten.
async function reindex(
  tx: Transaction,
  orgId: string,
  parent: { boardId: string } | { listId: string },
  place?: { id: string; at?: number },
) {
  const table = "boardId" in parent ? kanbanLists : kanbanCards;
  const scope = "boardId" in parent ? eq(kanbanLists.boardId, parent.boardId) : eq(kanbanCards.listId, parent.listId);
  const at = Math.max(0, Math.min(KANBAN_LIMITS.cards, Math.floor(place?.at ?? KANBAN_LIMITS.cards) || 0));
  const moving = place?.id ?? null;
  await tx.execute(sql`
    with siblings as (
      select id, row_number() over (order by position, created_at, id) - 1 as pos
      from ${table} where ${scope} and org_id = ${orgId} and id is distinct from ${moving}::uuid
    ), positions as (
      select id, case when pos >= ${at} then pos + 1 else pos end as pos from siblings
      union all select ${moving}::uuid, least(${at}::bigint, count(*)) from siblings
    )
    update ${table} as dest set position = p.pos from positions p
    where dest.id = p.id and dest.org_id = ${orgId} and dest.position <> p.pos
  `);
}

export async function createList(
  deps: KanbanDeps,
  actor: KanbanActor,
  orgId: string,
  boardId: string,
  input: Wire.CreateKanbanListInput,
): Promise<KanbanListView> {
  const row = await editBoardItems(deps, actor, orgId, { boardId }, async (tx) => {
    const [existing] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(kanbanLists)
      .where(eq(kanbanLists.boardId, boardId));
    const count = Number(existing?.n ?? 0);
    if (count >= KANBAN_LIMITS.lists) throw new ValidationError("This board has too many lists", "kanban.limit");
    const position = Math.max(0, Math.min(count, Math.floor(input.position ?? count) || 0));
    const name = oneLine(input.name, KANBAN_LIMITS.name, "list");
    const stageKind = cleanStageKind(input.stageKind);
    const wipLimit = cleanPositiveInt(input.wipLimit, 1000, "kanban.wip_limit");
    const staleAfterHours = cleanPositiveInt(input.staleAfterHours, 24 * 365, "kanban.stale_after_hours");
    const [created] = await tx
      .insert(kanbanLists)
      .values({
        orgId,
        boardId,
        name,
        position,
        stageKind,
        wipLimit,
        staleAfterHours,
      })
      .returning();
    if (!created) throw new Error("list insert failed");
    await reindex(tx, orgId, { boardId }, { id: created.id, at: position });
    return created;
  });
  return {
    id: row.id,
    name: row.name,
    position: row.position,
    stageKind: row.stageKind ?? null,
    wipLimit: row.wipLimit ?? null,
    staleAfterHours: row.staleAfterHours ?? null,
    cardCount: 0,
    cards: [],
  };
}

export async function updateList(
  deps: KanbanDeps,
  actor: KanbanActor,
  orgId: string,
  listId: string,
  patch: Wire.KanbanListPatch,
) {
  await editBoardItems(deps, actor, orgId, { listId }, async (tx, board) => {
    // The subquery that found the board can predate a concurrent deletion.
    await listRow(tx, orgId, listId);
    const stageKind = patch.stageKind === undefined ? undefined : cleanStageKind(patch.stageKind);
    const wipLimit =
      patch.wipLimit === undefined ? undefined : cleanPositiveInt(patch.wipLimit, 1000, "kanban.wip_limit");
    const staleAfterHours =
      patch.staleAfterHours === undefined
        ? undefined
        : cleanPositiveInt(patch.staleAfterHours, 24 * 365, "kanban.stale_after_hours");

    if (
      patch.name !== undefined ||
      stageKind !== undefined ||
      wipLimit !== undefined ||
      staleAfterHours !== undefined
    ) {
      await tx
        .update(kanbanLists)
        .set({
          ...(patch.name !== undefined && { name: oneLine(patch.name, KANBAN_LIMITS.name, "list") }),
          ...(stageKind !== undefined && { stageKind }),
          ...(wipLimit !== undefined && { wipLimit }),
          ...(staleAfterHours !== undefined && { staleAfterHours }),
        })
        .where(eq(kanbanLists.id, listId));
    }
    if (patch.position !== undefined)
      await reindex(tx, orgId, { boardId: board.id }, { id: listId, at: patch.position });
  });
}

export async function deleteList(deps: KanbanDeps, actor: KanbanActor, orgId: string, listId: string) {
  await editBoardItems(deps, actor, orgId, { listId }, async (tx) => {
    const [removed] = await tx
      .delete(kanbanLists)
      .where(and(eq(kanbanLists.orgId, orgId), eq(kanbanLists.id, listId)))
      .returning({ boardId: kanbanLists.boardId });
    if (!removed) throw new NotFoundError("List not found", "kanban.not_found");
    await reindex(tx, orgId, removed);
  });
}

// ── Cards ─────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface CardInput extends Omit<Wire.KanbanCardPatch, "values"> {
  values?: Record<string, unknown>;
}

function cleanChecklist(items: { id?: string; text: string; done?: boolean }[]): KanbanCheckItem[] {
  return items.slice(0, KANBAN_LIMITS.checklist).flatMap((i) => {
    const text = shortText(i.text, KANBAN_LIMITS.checkText);
    return text ? [{ id: i.id && /^[\w-]{1,64}$/.test(i.id) ? i.id : newId(), text, done: i.done === true }] : [];
  });
}

async function cleanMembers(db: Database, orgId: string, members: KanbanMember[]): Promise<KanbanMember[]> {
  const first = new Map<string, KanbanMember>();
  for (const member of members) {
    const key = `${member.type}:${member.id}`;
    if (!first.has(key)) first.set(key, member);
    if (first.size === KANBAN_LIMITS.members) break;
  }
  const unique = [...first.values()];
  const ids = (type: KanbanMember["type"]) => unique.filter((m) => m.type === type).map((m) => m.id);
  const [people, bots] = await Promise.all([
    allowedIds(db, orgId, organizationMembers, ids("person")),
    allowedIds(db, orgId, agents, ids("agent")),
  ]);
  return unique.filter((m) => (m.type === "person" ? people : bots).has(m.id));
}

async function cleanRelation(db: Executor, orgId: string, kind: "contact" | "company", id: string | null | undefined) {
  if (!id) return id === undefined ? undefined : null;
  const table = kind === "contact" ? crmContacts : crmCompanies;
  const [row] = await db
    .select({ id: table.id })
    .from(table)
    .where(and(eq(table.orgId, orgId), eq(table.id, id)));
  if (!row)
    throw new ValidationError(
      kind === "contact" ? "Contact not found in workspace" : "Company not found in workspace",
      `kanban.${kind}`,
    );
  return row.id;
}

async function cardFields(db: Database, orgId: string, board: BoardRow, input: CardInput, existing?: CardRow) {
  const validLabels = new Set(board.labels.map((l) => l.id));
  const labels = input.labels
    ? input.labels.filter((id) => validLabels.has(id)).slice(0, KANBAN_LIMITS.labels)
    : undefined;
  const members = input.members ? await cleanMembers(db, orgId, input.members) : undefined;
  const values =
    input.values !== undefined
      ? await validateCardValues(db, orgId, board.fields ?? [], input.values, existing?.values ?? {})
      : undefined;
  const contactId = await cleanRelation(db, orgId, "contact", input.contactId);
  const companyId = await cleanRelation(db, orgId, "company", input.companyId);
  const links = input.links !== undefined ? await cleanLinks(db, orgId, input.links) : undefined;
  return {
    ...(input.title !== undefined && { title: oneLine(input.title, KANBAN_LIMITS.title, "card") }),
    ...(input.description !== undefined && { description: longText(input.description, KANBAN_LIMITS.description) }),
    ...(input.due !== undefined && { due: cleanDue(input.due) }),
    ...(labels !== undefined && { labels }),
    ...(members !== undefined && { members }),
    ...(input.checklist !== undefined && { checklist: cleanChecklist(input.checklist) }),
    ...(input.done !== undefined && { done: input.done }),
    ...(values !== undefined && { values }),
    ...(contactId !== undefined && { contactId }),
    ...(companyId !== undefined && { companyId }),
    ...(links !== undefined && { links }),
  };
}

export async function createCard(
  deps: KanbanDeps,
  actor: KanbanActor,
  orgId: string,
  boardId: string,
  input: CardInput & { title: string; listId: string },
): Promise<KanbanCardView> {
  const { db } = deps;
  const author = authorOf(actor);
  const { created, board } = await editBoardItems(deps, actor, orgId, { boardId }, async (tx, board) => {
    const list = await listRow(tx, orgId, input.listId);
    if (list.boardId !== board.id) throw new ValidationError("That list is on another board", "kanban.list");
    const [count] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(kanbanCards)
      .where(eq(kanbanCards.boardId, board.id));
    if (Number(count?.n ?? 0) >= KANBAN_LIMITS.cards)
      throw new ValidationError("This board has too many cards", "kanban.limit");
    const fields = await cardFields(tx, orgId, board, input);
    const now = new Date();
    const [row] = await tx
      .insert(kanbanCards)
      .values({
        orgId,
        boardId: board.id,
        listId: list.id,
        position: 0,
        ...fields,
        title: oneLine(input.title, KANBAN_LIMITS.title, "card"),
        stageEnteredAt: now,
        archivedAt: input.archived ? now : null,
        createdByType: author.type,
        createdById: author.id,
      })
      .returning();
    if (!row) throw new Error("card insert failed");
    await reindex(tx, orgId, { listId: list.id }, { id: row.id, at: input.position });
    await recordCardActivity(tx, actor, row, {
      kind: "created",
      diff: { listId: list.id, listName: list.name, stageKind: list.stageKind ?? null },
    });
    const [fresh] = await tx.select().from(kanbanCards).where(eq(kanbanCards.id, row.id));
    return { created: fresh ?? row, board };
  });
  const assignedPeople = (created.members ?? []).filter((m) => m.type === "person").map((m) => m.id);
  if (assignedPeople.length > 0) {
    notifyKanbanCardAssigned(deps, author, board, created, { added: assignedPeople, removed: [] }).catch(() => {});
  }
  const rels = await resolveCardRelations(db, orgId, [created]);
  const view = cardView(created, rels);
  await fireKanbanCardCreated(deps, actor, orgId, view);
  return view;
}

export async function getCard(
  db: Database,
  actor: KanbanActor,
  orgId: string,
  cardId: string,
): Promise<KanbanCardView> {
  return (await getCardWithBoard(db, actor, orgId, cardId)).card;
}

export async function getCardWithBoard(
  db: Database,
  actor: KanbanActor,
  orgId: string,
  cardId: string,
  recent = false,
) {
  await mayRead(db, actor, orgId);
  const { card: row, board, listName } = await accessibleCard(db, actor, orgId, cardId);
  const [rels, activity] = await Promise.all([
    resolveCardRelations(db, orgId, [row]),
    recent ? activityRows(db, orgId, row.id, 25, 0) : [],
  ]);
  return { card: cardView(row, rels), board, listName, activity: activity.map(activityView) };
}

function shallowEqualJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export async function updateCard(
  deps: KanbanDeps,
  actor: KanbanActor,
  orgId: string,
  cardId: string,
  patch: CardInput,
): Promise<KanbanCardView> {
  const { db } = deps;
  const { updated, board, card, fields } = await editBoardItems(deps, actor, orgId, { cardId }, async (tx, board) => {
    const [card] = await tx
      .select()
      .from(kanbanCards)
      .where(and(eq(kanbanCards.id, cardId), eq(kanbanCards.boardId, board.id), eq(kanbanCards.orgId, orgId)))
      .for("update");
    if (!card) throw new NotFoundError("Card not found", "kanban.not_found");
    const fields = await cardFields(tx, orgId, board, patch, card);
    const target = patch.listId ?? card.listId;
    const changes: ActivityChange[] = [];
    const stageChanged = target !== card.listId;
    if (stageChanged) {
      const lists = await tx
        .select()
        .from(kanbanLists)
        .where(and(eq(kanbanLists.orgId, orgId), inArray(kanbanLists.id, [card.listId, target])));
      const from = lists.find((l) => l.id === card.listId);
      const to = lists.find((l) => l.id === target.toLowerCase());
      if (!from || !to) throw new NotFoundError("List not found", "kanban.not_found");
      if (to.boardId !== board.id) throw new ValidationError("That list is on another board", "kanban.list");
      changes.push({
        kind: "moved",
        diff: {
          fromListId: from.id,
          fromListName: from.name,
          toListId: to.id,
          toListName: to.name,
          stageKind: to.stageKind,
        },
      });
    }
    const moves = stageChanged || patch.position !== undefined;
    const now = new Date();
    const archiving = patch.archived === true && !card.archivedAt;
    const restoring = patch.archived === false && Boolean(card.archivedAt);

    const [row] = await tx
      .update(kanbanCards)
      .set({
        ...fields,
        ...(stageChanged && { listId: target, stageEnteredAt: now }),
        ...(archiving && { archivedAt: now }),
        ...(restoring && { archivedAt: null }),
        updatedAt: now,
      })
      .where(eq(kanbanCards.id, card.id))
      .returning();
    if (moves) {
      if (stageChanged) await reindex(tx, orgId, { listId: card.listId });
      await reindex(tx, orgId, { listId: target }, { id: card.id, at: patch.position });
    }
    if (fields.values && !shallowEqualJson(fields.values, card.values ?? {})) {
      const changed: Record<string, { from: unknown; to: unknown }> = Object.create(null);
      const allKeys = new Set([...Object.keys(card.values ?? {}), ...Object.keys(fields.values)]);
      for (const k of allKeys) {
        const prev = own(card.values, k) ?? null;
        const next = own(fields.values, k) ?? null;
        if (!shallowEqualJson(prev, next)) changed[k] = { from: prev, to: next };
      }
      if (Object.keys(changed).length) changes.push({ kind: "values_changed", diff: { fields: changed } });
    }
    if (!row) throw new NotFoundError("Card not found", "kanban.not_found");
    if (
      row.contactId !== card.contactId ||
      row.companyId !== card.companyId ||
      (fields.links !== undefined && !shallowEqualJson(fields.links, card.links))
    ) {
      const links = (c: CardRow) => Number(!!c.contactId) + Number(!!c.companyId) + c.links.length;
      changes.push({
        kind: links(row) < links(card) ? "unlinked" : "linked",
        diff: {
          contactId: row.contactId,
          companyId: row.companyId,
          linksCount: row.links.length,
        },
      });
    }
    if (archiving || restoring) changes.push({ kind: archiving ? "archived" : "restored", diff: {} });
    const keys = ["title", "description", "due", "done", "labels", "members", "checklist"] as const;
    const changed = keys.filter((k) => fields[k] !== undefined && !shallowEqualJson(fields[k], card[k]));
    if (changed.length) changes.push({ kind: "updated", diff: { changed } });
    await recordCardActivity(tx, actor, card, ...changes);
    const [fresh] = moves ? await tx.select().from(kanbanCards).where(eq(kanbanCards.id, card.id)) : [row];
    return { updated: fresh ?? row, board, card, fields };
  });
  if (fields.members !== undefined) {
    const beforePeople = new Set((card.members ?? []).filter((m) => m.type === "person").map((m) => m.id));
    const afterPeople = new Set((updated.members ?? []).filter((m) => m.type === "person").map((m) => m.id));
    const added = [...afterPeople].filter((id) => !beforePeople.has(id));
    const removed = [...beforePeople].filter((id) => !afterPeople.has(id));
    if (added.length > 0 || removed.length > 0) {
      notifyKanbanCardAssigned(deps, authorOf(actor), board, updated, { added, removed }).catch(() => {});
    }
  }
  const rels = await resolveCardRelations(db, orgId, [updated]);
  const view = cardView(updated, rels);
  await fireKanbanCardUpdated(deps, actor, orgId, card, view);
  return view;
}

export async function deleteCard(deps: KanbanDeps, actor: KanbanActor, orgId: string, cardId: string) {
  await editBoardItems(deps, actor, orgId, { cardId }, async (tx) => {
    const [removed] = await tx
      .delete(kanbanCards)
      .where(and(eq(kanbanCards.orgId, orgId), eq(kanbanCards.id, cardId)))
      .returning({ listId: kanbanCards.listId });
    if (!removed) throw new NotFoundError("Card not found", "kanban.not_found");
    await reindex(tx, orgId, removed);
  });
}

async function changeComment(
  deps: KanbanDeps,
  actor: KanbanActor,
  orgId: string,
  cardId: string,
  change: { text: string } | { remove: string },
): Promise<KanbanCardView> {
  const { db } = deps;
  await mayChange(db, actor, orgId);
  const me = authorOf(actor);
  const { board, card, added } = await db.transaction(async (tx) => {
    // Comments share one JSON array. Check capacity and authorship on the locked version.
    const { board, card } = await accessibleCard(tx, actor, orgId, cardId, true);
    let comments: KanbanComment[];
    let added: KanbanComment | undefined;
    if ("remove" in change) {
      const comment = card.comments.find((c) => c.id === change.remove);
      if (!comment) throw new NotFoundError("Comment not found", "kanban.not_found");
      if (comment.by.type !== me.type || comment.by.id !== me.id) throw new ForbiddenError();
      comments = card.comments.filter((c) => c.id !== change.remove);
    } else {
      const body = longText(change.text, KANBAN_LIMITS.comment).trim();
      if (!body) throw new ValidationError("Write something", "kanban.comment");
      if (card.comments.length >= KANBAN_LIMITS.comments)
        throw new ValidationError("This card has too many comments", "kanban.limit");
      added = { id: newId(), by: me, text: body, at: Date.now() };
      comments = [...card.comments, added];
    }
    await tx.update(kanbanCards).set({ comments, updatedAt: new Date() }).where(eq(kanbanCards.id, card.id));
    if (added)
      await recordCardActivity(tx, actor, card, {
        kind: "commented",
        diff: { commentId: added.id },
      });
    return { board, card, added };
  });
  await touched(deps, orgId, board.id);
  if (added) notifyKanbanCardComment(deps, me, board, card, added.id, added.text).catch(() => {});
  return getCard(db, actor, orgId, cardId);
}

export function addCardComment(deps: KanbanDeps, actor: KanbanActor, orgId: string, cardId: string, text: string) {
  return changeComment(deps, actor, orgId, cardId, { text });
}

export function deleteCardComment(
  deps: KanbanDeps,
  actor: KanbanActor,
  orgId: string,
  cardId: string,
  commentId: string,
) {
  return changeComment(deps, actor, orgId, cardId, { remove: commentId });
}

// ── Search, Activity & CSV ────────────────────────────────────────────────────────────────────────────────────────

export type SearchBoardCardsQuery = Wire.SearchKanbanCardsQuery;

export async function searchBoardCards(
  db: Database,
  actor: KanbanActor,
  orgId: string,
  boardId: string,
  query: SearchBoardCardsQuery = {},
): Promise<{ cards: KanbanCardView[]; total: number; hasMore: boolean }> {
  return (await searchCardsWithBoard(db, actor, orgId, boardId, query)).page;
}

export async function searchCardsWithBoard(
  db: Database,
  actor: KanbanActor,
  orgId: string,
  boardId: string,
  query: SearchBoardCardsQuery,
) {
  await mayRead(db, actor, orgId);
  const board = await boardRow(db, orgId, boardId);
  await requireBoardAccess(db, actor, board);
  const c = kanbanCards,
    l = kanbanLists;
  const { limit, offset } = kanbanPage(query);
  const term = query.q?.trim();
  if ([term, query.label, query.memberId].some((v) => v && pgSafeText(v) !== v))
    return { board, page: { cards: [], total: 0, hasMore: false } };
  const pattern = term && `%${term.replace(/[\\%_]/g, "\\$&")}%`;
  const where = and(
    eq(c.orgId, orgId),
    eq(c.boardId, board.id),
    query.archived ? isNotNull(c.archivedAt) : isNull(c.archivedAt),
    query.listId ? eq(c.listId, query.listId) : undefined,
    query.done !== undefined ? eq(c.done, query.done) : undefined,
    query.contactId ? eq(c.contactId, query.contactId) : undefined,
    query.companyId ? eq(c.companyId, query.companyId) : undefined,
    term ? sql`(${c.title} ilike ${pattern} or ${c.description} ilike ${pattern})` : undefined,
    query.label ? sql`${c.labels} @> ${JSON.stringify([query.label])}::jsonb` : undefined,
    query.memberId ? sql`${c.members} @> ${JSON.stringify([{ id: query.memberId }])}::jsonb` : undefined,
    query.staleOnly
      ? sql`${c.archivedAt} is null and not ${c.done}
      and ${l.staleAfterHours} > 0 and coalesce(${l.stageKind},'open') = 'open'
      and date_trunc('milliseconds',${c.stageEnteredAt}) < ${new Date().toISOString()}::timestamptz - ${l.staleAfterHours} * interval '1 hour'`
      : undefined,
  );
  const join = and(eq(c.listId, l.id), eq(l.boardId, board.id));
  const key = query.sortBy ?? "position";
  const field = key.startsWith("field:") ? key.slice(6) : null;
  const localOrder = field !== null || key === "title";
  const direction = query.sortDir === "desc" ? desc : asc;
  const order = localOrder
    ? []
    : key === "due"
      ? [sql`${direction(c.due)} nulls last`]
      : key === "createdAt" || key === "stageEnteredAt" || key === "updatedAt"
        ? [direction(sql`date_trunc('milliseconds',${c[key]})`)]
        : [direction(l.position), direction(c.position)];
  order.push(asc(c.position), asc(c.createdAt), asc(c.id));
  const filters = Object.entries(query.fieldFilters ?? {});
  let cards: CardRow[], total: number;
  if (localOrder || filters.length) {
    // Match JavaScript case folding and locale order. Fetch only keys before slicing,
    // keeping the selected ids and their bodies in the same snapshot.
    ({ cards, total } = await db.transaction(
      async (tx) => {
        const keys = await tx
          .select({
            id: c.id,
            title: key === "title" ? c.title : sql<string>`''`,
            values: field !== null || filters.length ? c.values : sql<KanbanCardValues>`null`,
          })
          .from(c)
          .innerJoin(l, join)
          .where(where)
          .orderBy(...order);
        const matches = filters.length ? keys.filter((row) => kanbanFieldMatch(row.values, filters)) : keys;
        if (localOrder) {
          const value = (r: (typeof keys)[number]) => (field === null ? r.title : kanbanField(r.values, field));
          const dir = query.sortDir === "desc" ? -1 : 1;
          matches.sort((a, b) => compareKanbanValue(value(a), value(b), dir));
        }
        const ids = matches.slice(offset, offset + limit).map((r) => r.id);
        const rows = ids.length
          ? await tx
              .select()
              .from(c)
              .where(and(eq(c.orgId, orgId), eq(c.boardId, board.id), inArray(c.id, ids)))
          : [];
        const rank = new Map(ids.map((id, i) => [id, i]));
        return { cards: rows.sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0)), total: matches.length };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    ));
  } else {
    // Keep rank one for the count even on an empty page. Join card bodies only inside the page.
    const ranked = db
      .select({
        id: c.id,
        rank: sql<number>`row_number() over(order by ${sql.join(order, sql`, `)})`.as("rank"),
        total: sql<number>`count(*) over()::int`.as("total"),
      })
      .from(c)
      .innerJoin(l, join)
      .where(where)
      .as("ranked");
    const pastOffset = sql`${ranked.rank} > ${offset}`;
    const rows = await db
      .select({ card: c, total: ranked.total })
      .from(ranked)
      .leftJoin(c, and(eq(c.id, ranked.id), pastOffset))
      .where(and(sql`${ranked.rank} <= ${offset + limit}`, offset ? or(pastOffset, eq(ranked.rank, 1)) : undefined))
      .orderBy(ranked.rank);
    cards = rows.flatMap((r) => (r.card ? [r.card] : []));
    total = Number(rows[0]?.total ?? 0);
  }
  const rels = await resolveCardRelations(db, orgId, cards);
  return { board, page: { cards: cards.map((c) => cardView(c, rels)), total, hasMore: offset + cards.length < total } };
}

function activityRows(db: Database, orgId: string, cardId: string, limit: number, offset: number) {
  return db
    .select()
    .from(kanbanCardActivity)
    .where(and(eq(kanbanCardActivity.orgId, orgId), eq(kanbanCardActivity.cardId, cardId)))
    .orderBy(desc(kanbanCardActivity.createdAt), desc(kanbanCardActivity.id))
    .limit(limit)
    .offset(offset);
}

export async function listCardActivity(
  db: Database,
  actor: KanbanActor,
  orgId: string,
  cardId: string,
  options: { limit?: number; offset?: number } = {},
): Promise<{ items: KanbanCardActivityView[]; total: number }> {
  await mayRead(db, actor, orgId);
  const { card } = await accessibleCard(db, actor, orgId, cardId);
  const { limit, offset } = kanbanPage(options);
  const [rows, countRows] = await Promise.all([
    activityRows(db, orgId, card.id, limit, offset),
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(kanbanCardActivity)
      .where(and(eq(kanbanCardActivity.orgId, orgId), eq(kanbanCardActivity.cardId, card.id))),
  ]);
  return {
    items: rows.map(activityView),
    total: Number(countRows[0]?.n ?? 0),
  };
}

export async function exportBoardCsv(
  db: Database,
  actor: KanbanActor,
  orgId: string,
  boardId: string,
  options: { includeArchived?: boolean } = {},
): Promise<{ filename: string; csv: string }> {
  const board = await getBoard(db, actor, orgId, boardId, { includeArchived: options.includeArchived });
  const fieldDefs = board.fields;
  const labelNames = new Map(board.labels.map((l) => [l.id, l.name]));
  const optionLabels = new Map<string, Map<string, string>>();
  for (const f of fieldDefs) {
    if (f.options) optionLabels.set(f.id, new Map(f.options.map((o) => [o.id, o.label])));
  }
  const headers = [
    "Title",
    "List",
    "Description",
    "Due",
    "Done",
    "Labels",
    "Contact",
    "Company",
    "Stage Entered",
    ...fieldDefs.map((f) => f.name),
  ];
  const rows: unknown[][] = [];
  for (const list of board.lists) {
    for (const card of list.cards) {
      rows.push([
        card.title,
        list.name,
        card.description,
        card.due ?? "",
        card.done ? "true" : "false",
        card.labels.map((id) => labelNames.get(id) ?? id).join("; "),
        card.contact?.name ?? "",
        card.company?.name ?? "",
        card.stageEnteredAt,
        ...fieldDefs.map((f) => {
          const val = own(card.values, f.id);
          if (val === undefined || val === null) return "";
          const optMap = optionLabels.get(f.id);
          if (f.type === "select" && optMap && typeof val === "string") return optMap.get(val) ?? val;
          if (f.type === "multi_select" && optMap && Array.isArray(val))
            return val.map((v) => optMap.get(v) ?? v).join("; ");
          if (Array.isArray(val)) return val.join("; ");
          return val;
        }),
      ]);
    }
  }
  const slug =
    board.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "board";
  return { filename: `${slug}.csv`, csv: formatCsv(headers, rows) };
}

export async function importBoardCsv(
  deps: KanbanDeps,
  actor: KanbanActor,
  orgId: string,
  boardId: string,
  input: { csv: string; listId?: string; mapping?: Record<string, string> },
): Promise<{ created: number; errors: { row: number; message: string }[] }> {
  const { db } = deps;
  await mayChange(db, actor, orgId);
  const author = authorOf(actor);
  const { cards, errors } = await db.transaction(async (tx) => {
    const board = await boardRow(tx, orgId, boardId, true);
    await requireBoardAccess(tx, actor, board);
    const lists = await tx
      .select()
      .from(kanbanLists)
      .where(eq(kanbanLists.boardId, board.id))
      .orderBy(asc(kanbanLists.position));
    if (lists.length === 0) throw new ValidationError("Board has no lists to import into", "kanban.list");
    const defaultList = input.listId ? lists.find((l) => l.id === input.listId) : lists[0];
    if (!defaultList) throw new ValidationError("Target list not found on this board", "kanban.list");

    const { headers, rows } = parseCsvRecords(input.csv, { maxRows: KANBAN_LIMITS.csvRows });
    const listByName = new Map(lists.map((l) => [l.name.trim().toLowerCase(), l.id]));
    const fieldByName = new Map(board.fields.map((f) => [f.name.trim().toLowerCase(), f]));
    const fieldById = new Map(board.fields.map((f) => [f.id, f]));
    const columns = new Map<string, string>();
    const custom = headers.flatMap((header) => {
      const normalized = header.toLowerCase();
      if (!columns.has(normalized)) columns.set(normalized, header);
      const key = own(input.mapping, header) ?? importedCsvCell(header);
      const def = fieldById.get(key) ?? fieldByName.get(key.trim().toLowerCase());
      return def ? [{ header, def }] : [];
    });
    const mapCol = (row: Record<string, string>, ...aliases: string[]) => {
      for (const alias of aliases) {
        const mapped = own(input.mapping, alias);
        const key = mapped && Object.hasOwn(row, mapped) ? mapped : columns.get(alias);
        const value = key && row[key];
        if (value) return importedCsvCell(value);
      }
      return "";
    };
    const [count] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(kanbanCards)
      .where(eq(kanbanCards.boardId, board.id));
    const capacity = KANBAN_LIMITS.cards - Number(count?.n ?? 0);
    const valuesAt = await checkValues(tx, orgId, fieldById, capacity > 0 ? rows : [], (r) => {
      const values: Record<string, unknown> = Object.create(null);
      for (const { header, def } of custom) {
        const cleanVal = importedCsvCell(r[header] ?? "").trim();
        if (!cleanVal) continue;
        if (def.type === "currency" || def.type === "number") {
          const num = Number(cleanVal.replace(/[^\d.,-]/g, "").replace(",", "."));
          if (!Number.isNaN(num)) values[def.id] = num;
        } else if (def.type === "checkbox") {
          values[def.id] = ["true", "1", "sim", "yes"].includes(cleanVal.toLowerCase());
        } else if (def.type === "multi_select") {
          values[def.id] = cleanVal
            .split(/[;,]/)
            .map((s) => s.trim())
            .filter(Boolean);
        } else {
          values[def.id] = cleanVal;
        }
      }

      return values;
    });
    const cards = [];
    const errors: { row: number; message: string }[] = [];
    for (const [i, r] of rows.entries()) {
      try {
        const rawTitle = mapCol(r, "title", "título", "nome", "name");
        if (!rawTitle.trim()) throw new ValidationError("Missing card title", "kanban.name");
        if (cards.length >= capacity) throw new ValidationError("This board has too many cards", "kanban.limit");
        const listName = mapCol(r, "list", "stage", "lista", "etapa").toLowerCase();
        const listId = (listName && listByName.get(listName)) || defaultList.id;
        const done = ["true", "1", "sim", "yes"].includes(mapCol(r, "done", "concluído").toLowerCase());
        const checked = valuesAt(i);
        cards.push({
          id: newId(),
          activity: newId(),
          boardId: board.id,
          listId,
          title: oneLine(rawTitle, KANBAN_LIMITS.title, "card"),
          description: longText(mapCol(r, "description", "descrição"), KANBAN_LIMITS.description),
          due: cleanDue(mapCol(r, "due", "prazo")),
          done,
          values: checked,
        });
      } catch (err) {
        if (!(err instanceof ValidationError)) throw err;
        errors.push({ row: i + 1, message: err.message });
      }
    }
    if (cards.length) {
      // The board lock fixes both capacity and sibling order. Count archived cards too.
      // Rank once per affected list and retain CSV order independently of RETURNING order.
      await tx.execute(sql`
      with batch as (
        select x.*, row_number() over (partition by x."listId" order by x.ord) - 1 as offset_in_list
        from rows from (jsonb_to_recordset(${JSON.stringify(cards)}::jsonb) as
          (id uuid, activity uuid, "listId" uuid, title text, description text, due text, done boolean, "values" jsonb))
          with ordinality as x(id, activity, "listId", title, description, due, done, "values", ord)
      ), siblings as (
        select id, list_id, row_number() over (partition by list_id order by position, created_at, id) - 1 as pos
        from kanban_cards where board_id = ${board.id} and org_id = ${orgId} and list_id in (select "listId" from batch)
      ), compact as (
        update kanban_cards c set position = s.pos from siblings s where c.id = s.id and c.position <> s.pos
      ), added as (
        insert into kanban_cards (id,org_id,board_id,list_id,position,title,description,due,done,"values",created_by_type,created_by_id)
        select x.id,${orgId},${board.id},x."listId",coalesce(n.size,0)+x.offset_in_list,x.title,x.description,x.due,x.done,x."values",${author.type},${author.id}
        from batch x left join (select list_id,count(*) as size from siblings group by list_id) n on n.list_id=x."listId"
        returning id,org_id,board_id,list_id
      )
      insert into kanban_card_activity (id,org_id,board_id,card_id,actor_type,actor_id,kind,diff)
      select x.activity,c.org_id,c.board_id,c.id,${author.type},${author.id},'created',
        jsonb_build_object('listId',l.id,'listName',l.name,'stageKind',l.stage_kind)
      from added c join batch x on x.id=c.id join kanban_lists l on l.id=c.list_id
    `);
      await tx.update(kanbanBoards).set({ updatedAt: new Date() }).where(eq(kanbanBoards.id, board.id));
    }
    return { cards, errors };
  });
  if (cards.length) {
    await publishListChanged(deps.pubsub, orgId, "kanban");
    await fireKanbanCardCreated(deps, actor, orgId, cards);
  }
  return { created: cards.length, errors };
}
