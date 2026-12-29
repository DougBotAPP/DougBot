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
  type SQL,
  schema,
  sql,
  type Transaction,
} from "@dougbot/db";
import type * as Wire from "@dougbot/ui/kanban";
import { recordAudit } from "./audit";
import { formatCsv, parseCsvRecords } from "./csv";
import { ForbiddenError, NotFoundError, ValidationError } from "./errors";
import { publishListChanged } from "./events";
import { cutText, pgSafeStringify, pgSafeText } from "./format";
import {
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
  requireBoardAccess,
  requireBoardManageAccess,
  visibleBoardIdsFor,
} from "./kanban-access";
import { fireKanbanCardCreated, fireKanbanCardsCreated, fireKanbanCardUpdated } from "./kanban-events";
import { notifyKanbanCardAssigned, notifyKanbanCardComment } from "./notification-producers";
import { can, getMembership, requireActiveMembership } from "./organizations";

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

const authorOf = (actor: KanbanActor): KanbanAuthor =>
  actor.type === "person" ? { type: "person", id: actor.userId } : { type: "agent", id: actor.agentId };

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

/** Who may read: any active member, or an agent of this workspace. */
async function mayRead(db: Database, actor: KanbanActor, orgId: string) {
  if (actor.type === "person") {
    await requireActiveMembership(db, actor.userId, orgId);
    return;
  }
  const [agent] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.id, actor.agentId), eq(agents.orgId, orgId)));
  if (!agent) throw new ForbiddenError();
}

/** Who may change: a member who may post (a read-only guest only looks), or an agent of this workspace. */
async function mayChange(db: Database, actor: KanbanActor, orgId: string) {
  if (actor.type === "person") {
    const membership = await requireActiveMembership(db, actor.userId, orgId);
    if (!can(membership, "post")) throw new ForbiddenError();
    return;
  }
  await mayRead(db, actor, orgId);
}

async function boardRow(db: Database, orgId: string, boardId: string): Promise<BoardRow> {
  const [row] = await db
    .select()
    .from(kanbanBoards)
    .where(and(eq(kanbanBoards.id, boardId), eq(kanbanBoards.orgId, orgId)));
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
    .select({ card: kanbanCards, board: kanbanBoards })
    .from(kanbanCards)
    .innerJoin(kanbanBoards, and(eq(kanbanBoards.id, kanbanCards.boardId), eq(kanbanBoards.orgId, kanbanCards.orgId)))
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
  const out: KanbanCardLink[] = [];
  const seen = new Set<string>();
  for (const link of links.slice(0, KANBAN_LIMITS.links)) {
    if (!(KANBAN_LINK_KINDS as readonly string[]).includes(link.kind)) {
      throw new ValidationError(`Unsupported link kind: ${link.kind}`, "kanban.link");
    }
    if (pgSafeText(link.id) !== link.id || (link.kind !== "url" && link.id.trim().length > 200))
      throw new ValidationError("Invalid link id", "kanban.link");
    const id = link.kind === "url" ? validHttpUrl(link.id) : link.id.trim();
    if (!id) throw new ValidationError("Link id cannot be empty", "kanban.link");
    if (link.kind === "issue") {
      const [issue] = await db
        .select({ id: schema.issues.id })
        .from(schema.issues)
        .where(and(eq(schema.issues.id, id), eq(schema.issues.orgId, orgId)));
      if (!issue) throw new ValidationError("Linked issue not found in workspace", "kanban.link");
    } else if (link.kind === "whatsapp") {
      const [chat] = await db
        .select({ id: schema.whatsappChats.id })
        .from(schema.whatsappChats)
        .where(and(eq(schema.whatsappChats.id, id), eq(schema.whatsappChats.orgId, orgId)));
      if (!chat) throw new ValidationError("Linked WhatsApp chat not found in workspace", "kanban.link");
    }
    const key = `${link.kind}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const label = shortText(link.label ?? "", 120);
    out.push({ kind: link.kind, id, ...(label ? { label } : {}) });
  }
  return out;
}

// Every allowed field id is data, including constructor and __proto__.
const own = <T>(record: Record<string, T> | undefined, key: string) =>
  record && Object.hasOwn(record, key) ? record[key] : undefined;

/** Pure synchronous validation of `patchValues` against `boardFields`, returning referenced member/contact ids. */
function parseCardValues(
  boardFields: readonly KanbanFieldDef[],
  patchValues: Record<string, unknown>,
  existingValues: KanbanCardValues = {},
): { values: KanbanCardValues; personIds: string[]; contactIds: string[] } {
  const byId = new Map(boardFields.map((f) => [f.id, f]));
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
        if (typeof raw !== "string") {
          throw new ValidationError(`Field "${def.name}" requires text`, "kanban.field_value");
        }
        const trimmed = cutText(pgSafeText(raw).replace(/\r\n?/g, "\n").trim(), KANBAN_LIMITS.textValue);
        if (!trimmed) delete result[key];
        else result[key] = trimmed;
        break;
      }
      case "select": {
        if (typeof raw !== "string") {
          throw new ValidationError(`Field "${def.name}" requires an option id`, "kanban.field_value");
        }
        const opts = def.options ?? [];
        const matched =
          opts.find((o) => o.id === raw) ?? opts.find((o) => o.label.toLowerCase() === raw.trim().toLowerCase());
        if (!matched) {
          throw new ValidationError(`Invalid option for "${def.name}"`, "kanban.field_value");
        }
        result[key] = matched.id;
        break;
      }
      case "multi_select": {
        if (!Array.isArray(raw)) {
          throw new ValidationError(`Field "${def.name}" requires an array of option ids`, "kanban.field_value");
        }
        const opts = def.options ?? [];
        const picked: string[] = [];
        for (const item of raw) {
          if (typeof item !== "string") {
            throw new ValidationError(`Invalid option in "${def.name}"`, "kanban.field_value");
          }
          const matched =
            opts.find((o) => o.id === item) ?? opts.find((o) => o.label.toLowerCase() === item.trim().toLowerCase());
          if (!matched) {
            throw new ValidationError(`Invalid option in "${def.name}"`, "kanban.field_value");
          }
          if (!picked.includes(matched.id)) picked.push(matched.id);
        }
        result[key] = picked;
        break;
      }
      case "date": {
        if (typeof raw !== "string") {
          throw new ValidationError(`Field "${def.name}" requires YYYY-MM-DD`, "kanban.field_value");
        }
        result[key] = cleanDue(raw);
        break;
      }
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
        if (typeof raw !== "string") {
          throw new ValidationError(`Field "${def.name}" requires an email address`, "kanban.field_value");
        }
        const em = raw.trim().toLowerCase();
        if (em.length > 254 || pgSafeText(em) !== em || !EMAIL_RE.test(em)) {
          throw new ValidationError(`Field "${def.name}" must be a valid email`, "kanban.field_value");
        }
        result[key] = em;
        break;
      }
      case "phone": {
        if (typeof raw !== "string") {
          throw new ValidationError(`Field "${def.name}" requires a phone number`, "kanban.field_value");
        }
        const ph = raw.trim();
        if (!PHONE_RE.test(ph) || ph.replace(/\D/g, "").length < 6) {
          throw new ValidationError(`Field "${def.name}" must be a valid phone number`, "kanban.field_value");
        }
        result[key] = ph;
        break;
      }
      case "url": {
        if (typeof raw !== "string") {
          throw new ValidationError(`Field "${def.name}" requires a URL`, "kanban.field_value");
        }
        result[key] = validHttpUrl(raw);
        break;
      }
      case "checkbox": {
        if (typeof raw !== "boolean") {
          throw new ValidationError(`Field "${def.name}" requires a boolean`, "kanban.field_value");
        }
        result[key] = raw;
        break;
      }
      case "person": {
        if (typeof raw !== "string" || !raw.trim() || pgSafeText(raw) !== raw) {
          throw new ValidationError(`Field "${def.name}" requires a user id`, "kanban.field_value");
        }
        const uid = raw.trim();
        personIdsToCheck.push(uid);
        result[key] = uid;
        break;
      }
      case "contact": {
        if (typeof raw !== "string" || !raw.trim() || pgSafeText(raw) !== raw) {
          throw new ValidationError(`Field "${def.name}" requires a contact id`, "kanban.field_value");
        }
        const cid = raw.trim();
        contactIdsToCheck.push(cid);
        result[key] = cid;
        break;
      }
    }
  }

  // Drizzle inspects the prototype of a column value. Spread defines own keys even for __proto__.
  return { values: { ...result }, personIds: personIdsToCheck, contactIds: contactIdsToCheck };
}

/** Validate and normalize `patch.values` against `boardFields`, returning the merged card values object. */
export async function validateCardValues(
  db: Database,
  orgId: string,
  boardFields: readonly KanbanFieldDef[],
  patchValues: Record<string, unknown>,
  existingValues: KanbanCardValues = {},
): Promise<KanbanCardValues> {
  const {
    values,
    personIds: personIdsToCheck,
    contactIds: contactIdsToCheck,
  } = parseCardValues(boardFields, patchValues, existingValues);

  if (personIdsToCheck.length > 0) {
    const unique = [...new Set(personIdsToCheck)];
    const rows = await db
      .select({ userId: organizationMembers.userId })
      .from(organizationMembers)
      .where(and(eq(organizationMembers.orgId, orgId), inArray(organizationMembers.userId, unique)));
    const ok = new Set(rows.map((r) => r.userId));
    for (const id of unique) {
      if (!ok.has(id)) throw new ValidationError("Person field references non-member user", "kanban.field_value");
    }
  }

  if (contactIdsToCheck.length > 0) {
    const unique = [...new Set(contactIdsToCheck)];
    const rows = await db
      .select({ id: crmContacts.id })
      .from(crmContacts)
      .where(and(eq(crmContacts.orgId, orgId), inArray(crmContacts.id, unique)));
    const ok = new Set(rows.map((r) => r.id));
    for (const id of unique) {
      if (!ok.has(id)) throw new ValidationError("Contact field references unknown CRM contact", "kanban.field_value");
    }
  }

  return values;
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
  const contacts = new Map<string, KanbanCardContactSummary>();
  const companies = new Map<string, KanbanCardCompanySummary>();

  const contactRows =
    contactIds.length > 0
      ? await db
          .select()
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
          .select()
          .from(crmCompanies)
          .where(and(eq(crmCompanies.orgId, orgId), inArray(crmCompanies.id, allCompanyIds)))
      : [];
  for (const co of companyRows) {
    companies.set(co.id, { id: co.id, name: co.name, domain: co.domain });
  }
  for (const ct of contactRows) {
    contacts.set(ct.id, {
      id: ct.id,
      name: ct.name,
      email: ct.email,
      phone: ct.phone,
      companyId: ct.companyId,
      companyName: ct.companyId ? (companies.get(ct.companyId)?.name ?? null) : null,
    });
  }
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

export function isCardStale(
  card: Pick<CardRow, "stageEnteredAt" | "done" | "archivedAt">,
  list: Pick<ListRow, "staleAfterHours" | "stageKind">,
  nowMs = Date.now(),
): boolean {
  if (card.archivedAt || card.done) return false;
  if (list.stageKind === "won" || list.stageKind === "lost") return false;
  if (!list.staleAfterHours || list.staleAfterHours <= 0) return false;
  return nowMs - card.stageEnteredAt.getTime() > list.staleAfterHours * 3_600_000;
}

export function computeBoardAggregations(
  fields: readonly KanbanFieldDef[],
  lists: readonly ListRow[],
  allCards: readonly CardRow[],
  nowMs = Date.now(),
): KanbanBoardAggregations {
  const numericFields = fields.filter(
    (f): f is KanbanFieldDef & { type: "currency" | "number" } => f.type === "currency" || f.type === "number",
  );
  const activeCards = allCards.filter((c) => !c.archivedAt);
  const archivedCount = allCards.length - activeCards.length;

  const listById = new Map(lists.map((l) => [l.id, l]));
  const byList: Record<string, KanbanListAggregation> = {};
  const byStageKind: KanbanBoardAggregations["byStageKind"] = {
    open: { count: 0, fields: Object.create(null) },
    won: { count: 0, fields: Object.create(null) },
    lost: { count: 0, fields: Object.create(null) },
  };
  const globalAccum = new Map<string, { sum: number; count: number }>();
  for (const f of numericFields) globalAccum.set(f.id, { sum: 0, count: 0 });

  for (const list of lists) {
    byList[list.id] = {
      listId: list.id,
      count: 0,
      doneCount: 0,
      staleCount: 0,
      wipExceeded: false,
      fields: Object.create(null),
    };
    for (const f of numericFields) {
      byList[list.id]!.fields[f.id] = { sum: 0, avg: null, count: 0 };
    }
  }

  let totalStale = 0;
  for (const c of activeCards) {
    const list = listById.get(c.listId);
    const listAgg = byList[c.listId];
    if (!list || !listAgg) continue;
    listAgg.count += 1;
    if (c.done) listAgg.doneCount += 1;
    if (isCardStale(c, list, nowMs)) {
      listAgg.staleCount += 1;
      totalStale += 1;
    }
    const sk: KanbanStageKind = list.stageKind ?? (c.done ? "won" : "open");
    byStageKind[sk].count += 1;

    for (const f of numericFields) {
      const raw = own(c.values, f.id);
      if (typeof raw === "number" && Number.isFinite(raw)) {
        const lf = listAgg.fields[f.id]!;
        lf.sum += raw;
        lf.count += 1;
        lf.avg = lf.sum / lf.count;

        const gf = globalAccum.get(f.id)!;
        gf.sum += raw;
        gf.count += 1;

        byStageKind[sk].fields[f.id] = (byStageKind[sk].fields[f.id] ?? 0) + raw;
      }
    }
  }

  for (const list of lists) {
    const agg = byList[list.id]!;
    if (list.wipLimit && list.wipLimit > 0 && agg.count > list.wipLimit) {
      agg.wipExceeded = true;
    }
  }

  return {
    totalCards: activeCards.length,
    archivedCount,
    staleCount: totalStale,
    byList,
    byStageKind,
    fields: numericFields.map((f) => {
      const acc = globalAccum.get(f.id)!;
      return {
        fieldId: f.id,
        fieldName: f.name,
        type: f.type,
        ...(f.currency ? { currency: f.currency } : {}),
        sum: acc.sum,
        avg: acc.count > 0 ? acc.sum / acc.count : null,
        count: acc.count,
      };
    }),
  };
}

async function recordCardActivity(
  tx: Executor,
  input: {
    orgId: string;
    boardId: string;
    cardId: string;
    actor: KanbanActor;
    kind: KanbanActivityKind;
    diff?: Record<string, unknown>;
  },
) {
  await tx.insert(kanbanCardActivity).values({
    orgId: input.orgId,
    boardId: input.boardId,
    cardId: input.cardId,
    actorType: input.actor.type,
    actorId: input.actor.type === "person" ? input.actor.userId : input.actor.agentId,
    kind: input.kind,
    diff: input.diff ?? {},
  });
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
      .orderBy(asc(kanbanCards.position), asc(kanbanCards.createdAt)),
    canManageBoardAccess(db, actor, board),
  ]);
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
    lists: lists.map((l) => ({
      id: l.id,
      name: l.name,
      position: l.position,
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
  input: {
    name: string;
    position?: number;
    stageKind?: KanbanStageKind | null;
    wipLimit?: number | null;
    staleAfterHours?: number | null;
  },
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
    cards: [],
  };
}

export async function updateList(
  deps: KanbanDeps,
  actor: KanbanActor,
  orgId: string,
  listId: string,
  patch: {
    name?: string;
    position?: number;
    stageKind?: KanbanStageKind | null;
    wipLimit?: number | null;
    staleAfterHours?: number | null;
  },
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
      .returning({ id: kanbanLists.id });
    if (!removed) throw new NotFoundError("List not found", "kanban.not_found");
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
  const unique = members
    .filter((m, i) => members.findIndex((o) => o.type === m.type && o.id === m.id) === i)
    .slice(0, KANBAN_LIMITS.members);
  const people = unique.filter((m) => m.type === "person").map((m) => m.id);
  const bots = unique.filter((m) => m.type === "agent").map((m) => m.id);
  const [okPeople, okAgents] = await Promise.all([
    people.length
      ? db
          .select({ id: organizationMembers.userId })
          .from(organizationMembers)
          .where(and(eq(organizationMembers.orgId, orgId), inArray(organizationMembers.userId, people)))
      : [],
    bots.length
      ? db
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.orgId, orgId), inArray(agents.id, bots)))
      : [],
  ]);
  const allowedPeople = new Set(okPeople.map((r) => r.id));
  const allowedAgents = new Set(okAgents.map((r) => r.id));
  return unique.filter((m) => (m.type === "person" ? allowedPeople.has(m.id) : allowedAgents.has(m.id)));
}

async function cleanContactId(
  db: Database,
  orgId: string,
  contactId: string | null | undefined,
): Promise<string | null | undefined> {
  if (contactId === undefined) return undefined;
  if (contactId === null || contactId === "") return null;
  const [row] = await db
    .select({ id: crmContacts.id })
    .from(crmContacts)
    .where(and(eq(crmContacts.orgId, orgId), eq(crmContacts.id, contactId)));
  if (!row) throw new ValidationError("Contact not found in workspace", "kanban.contact");
  return row.id;
}

async function cleanCompanyId(
  db: Database,
  orgId: string,
  companyId: string | null | undefined,
): Promise<string | null | undefined> {
  if (companyId === undefined) return undefined;
  if (companyId === null || companyId === "") return null;
  const [row] = await db
    .select({ id: crmCompanies.id })
    .from(crmCompanies)
    .where(and(eq(crmCompanies.orgId, orgId), eq(crmCompanies.id, companyId)));
  if (!row) throw new ValidationError("Company not found in workspace", "kanban.company");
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
  const contactId = await cleanContactId(db, orgId, input.contactId);
  const companyId = await cleanCompanyId(db, orgId, input.companyId);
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
    await recordCardActivity(tx, {
      orgId,
      boardId: board.id,
      cardId: row.id,
      actor,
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
  await mayRead(db, actor, orgId);
  const { card: row } = await accessibleCard(db, actor, orgId, cardId);
  const rels = await resolveCardRelations(db, orgId, [row]);
  return cardView(row, rels);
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
    let fromList: ListRow | undefined;
    let toList: ListRow | undefined;
    if (target !== card.listId) {
      [fromList, toList] = await Promise.all([listRow(tx, orgId, card.listId), listRow(tx, orgId, target)]);
      if (toList.boardId !== board.id) throw new ValidationError("That list is on another board", "kanban.list");
    }
    const moves = target !== card.listId || patch.position !== undefined;
    const stageChanged = target !== card.listId;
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
    if (stageChanged && toList) {
      await recordCardActivity(tx, {
        orgId,
        boardId: board.id,
        cardId: card.id,
        actor,
        kind: "moved",
        diff: {
          fromListId: card.listId,
          fromListName: fromList?.name ?? null,
          toListId: target,
          toListName: toList.name,
          stageKind: toList.stageKind ?? null,
        },
      });
    }
    if (fields.values && !shallowEqualJson(fields.values, card.values ?? {})) {
      const changed: Record<string, { from: unknown; to: unknown }> = Object.create(null);
      const allKeys = new Set([...Object.keys(card.values ?? {}), ...Object.keys(fields.values)]);
      for (const k of allKeys) {
        const prev = own(card.values, k) ?? null;
        const next = own(fields.values, k) ?? null;
        if (!shallowEqualJson(prev, next)) changed[k] = { from: prev, to: next };
      }
      if (Object.keys(changed).length > 0) {
        await recordCardActivity(tx, {
          orgId,
          boardId: board.id,
          cardId: card.id,
          actor,
          kind: "values_changed",
          diff: { fields: changed },
        });
      }
    }
    const linkChanged =
      (fields.contactId !== undefined && fields.contactId !== (card.contactId ?? null)) ||
      (fields.companyId !== undefined && fields.companyId !== (card.companyId ?? null)) ||
      (fields.links !== undefined && !shallowEqualJson(fields.links, card.links ?? []));
    if (linkChanged) {
      const prevCount = (card.contactId ? 1 : 0) + (card.companyId ? 1 : 0) + (card.links?.length ?? 0);
      const nextContactId = fields.contactId !== undefined ? fields.contactId : card.contactId;
      const nextCompanyId = fields.companyId !== undefined ? fields.companyId : card.companyId;
      const nextLinks = fields.links !== undefined ? fields.links : (card.links ?? []);
      const nextCount = (nextContactId ? 1 : 0) + (nextCompanyId ? 1 : 0) + nextLinks.length;
      await recordCardActivity(tx, {
        orgId,
        boardId: board.id,
        cardId: card.id,
        actor,
        kind: nextCount < prevCount ? "unlinked" : "linked",
        diff: {
          contactId: nextContactId ?? null,
          companyId: nextCompanyId ?? null,
          linksCount: nextLinks.length,
        },
      });
    }
    if (archiving) {
      await recordCardActivity(tx, { orgId, boardId: board.id, cardId: card.id, actor, kind: "archived", diff: {} });
    } else if (restoring) {
      await recordCardActivity(tx, { orgId, boardId: board.id, cardId: card.id, actor, kind: "restored", diff: {} });
    }
    const generalChanges: string[] = [];
    if (fields.title !== undefined && fields.title !== card.title) generalChanges.push("title");
    if (fields.description !== undefined && fields.description !== card.description) generalChanges.push("description");
    if (fields.due !== undefined && fields.due !== card.due) generalChanges.push("due");
    if (fields.done !== undefined && fields.done !== card.done) generalChanges.push("done");
    if (fields.labels !== undefined && !shallowEqualJson(fields.labels, card.labels)) generalChanges.push("labels");
    if (fields.members !== undefined && !shallowEqualJson(fields.members, card.members)) generalChanges.push("members");
    if (fields.checklist !== undefined && !shallowEqualJson(fields.checklist, card.checklist))
      generalChanges.push("checklist");
    if (generalChanges.length > 0) {
      await recordCardActivity(tx, {
        orgId,
        boardId: board.id,
        cardId: card.id,
        actor,
        kind: "updated",
        diff: { changed: generalChanges },
      });
    }
    const [fresh] = moves ? await tx.select().from(kanbanCards).where(eq(kanbanCards.id, card.id)) : [row];
    return { updated: fresh ?? row ?? card, board, card, fields };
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
      .returning({ id: kanbanCards.id });
    if (!removed) throw new NotFoundError("Card not found", "kanban.not_found");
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
      await recordCardActivity(tx, {
        orgId,
        boardId: board.id,
        cardId,
        actor,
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
  await mayRead(db, actor, orgId);
  const board = await boardRow(db, orgId, boardId);
  await requireBoardAccess(db, actor, board);

  const conditions: SQL[] = [eq(kanbanCards.orgId, orgId), eq(kanbanCards.boardId, board.id)];
  if (query.archived === true) {
    conditions.push(isNotNull(kanbanCards.archivedAt));
  } else {
    conditions.push(isNull(kanbanCards.archivedAt));
  }
  if (query.listId) conditions.push(eq(kanbanCards.listId, query.listId));
  if (query.done !== undefined) conditions.push(eq(kanbanCards.done, query.done));
  if (query.contactId) conditions.push(eq(kanbanCards.contactId, query.contactId));
  if (query.companyId) conditions.push(eq(kanbanCards.companyId, query.companyId));
  if (query.q && query.q.trim()) {
    const pattern = `%${query.q.trim()}%`;
    conditions.push(sql`(${kanbanCards.title} ilike ${pattern} or ${kanbanCards.description} ilike ${pattern})`);
  }

  const [lists, rawRows] = await Promise.all([
    db.select().from(kanbanLists).where(eq(kanbanLists.boardId, board.id)).orderBy(asc(kanbanLists.position)),
    db
      .select()
      .from(kanbanCards)
      .where(and(...conditions))
      .orderBy(asc(kanbanCards.position), asc(kanbanCards.createdAt)),
  ]);
  const listById = new Map(lists.map((l) => [l.id, l]));
  const nowMs = Date.now();

  let filtered = rawRows;
  if (query.label) {
    filtered = filtered.filter((c) => c.labels.includes(query.label!));
  }
  if (query.memberId) {
    filtered = filtered.filter((c) => c.members.some((m) => m.id === query.memberId));
  }
  if (query.staleOnly) {
    filtered = filtered.filter((c) => {
      const l = listById.get(c.listId);
      return l ? isCardStale(c, l, nowMs) : false;
    });
  }
  if (query.fieldFilters && Object.keys(query.fieldFilters).length > 0) {
    filtered = filtered.filter((c) => {
      for (const [fid, want] of Object.entries(query.fieldFilters!)) {
        const val = own(c.values, fid);
        if (val === undefined || val === null) return false;
        if (Array.isArray(val)) {
          if (!val.includes(want)) return false;
        } else if (String(val).toLowerCase() !== want.toLowerCase()) {
          return false;
        }
      }
      return true;
    });
  }

  const sortDir = query.sortDir === "desc" ? -1 : 1;
  const sortBy = query.sortBy ?? "position";
  filtered = [...filtered].sort((a, b) => {
    if (sortBy.startsWith("field:")) {
      const fid = sortBy.slice(6);
      const va = own(a.values, fid);
      const vb = own(b.values, fid);
      if (va == null && vb == null) return 0;
      if (va == null) return 1;
      if (vb == null) return -1;
      if (typeof va === "number" && typeof vb === "number") return (va - vb) * sortDir;
      return String(va).localeCompare(String(vb)) * sortDir;
    }
    switch (sortBy) {
      case "title":
        return a.title.localeCompare(b.title) * sortDir;
      case "due": {
        if (!a.due && !b.due) return 0;
        if (!a.due) return 1;
        if (!b.due) return -1;
        return a.due.localeCompare(b.due) * sortDir;
      }
      case "updatedAt":
        return (a.updatedAt.getTime() - b.updatedAt.getTime()) * sortDir;
      case "createdAt":
        return (a.createdAt.getTime() - b.createdAt.getTime()) * sortDir;
      case "stageEnteredAt":
        return (a.stageEnteredAt.getTime() - b.stageEnteredAt.getTime()) * sortDir;
      default: {
        const la = listById.get(a.listId)?.position ?? 0;
        const lb = listById.get(b.listId)?.position ?? 0;
        if (la !== lb) return (la - lb) * sortDir;
        return (a.position - b.position) * sortDir;
      }
    }
  });

  const limit = Math.max(1, Math.min(200, Math.floor(query.limit ?? 50)));
  const offset = Math.max(0, Math.floor(query.offset ?? 0));
  const slice = filtered.slice(offset, offset + limit);
  const rels = await resolveCardRelations(db, orgId, slice);
  return {
    cards: slice.map((c) => cardView(c, rels)),
    total: filtered.length,
    hasMore: offset + slice.length < filtered.length,
  };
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
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const [rows, countRows] = await Promise.all([
    db
      .select()
      .from(kanbanCardActivity)
      .where(and(eq(kanbanCardActivity.orgId, orgId), eq(kanbanCardActivity.cardId, card.id)))
      .orderBy(desc(kanbanCardActivity.createdAt))
      .limit(limit)
      .offset(offset),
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
  const board = await boardRow(db, orgId, boardId);
  await requireBoardAccess(db, actor, board);
  const lists = await db
    .select()
    .from(kanbanLists)
    .where(eq(kanbanLists.boardId, board.id))
    .orderBy(asc(kanbanLists.position));
  if (lists.length === 0) throw new ValidationError("Board has no lists to import into", "kanban.list");
  const defaultList = input.listId ? lists.find((l) => l.id === input.listId) : lists[0];
  if (!defaultList) throw new ValidationError("Target list not found on this board", "kanban.list");

  const { rows } = parseCsvRecords(input.csv, { maxRows: KANBAN_LIMITS.csvRows });
  if (rows.length === 0) return { created: 0, errors: [] };

  const listByName = new Map(lists.map((l) => [l.name.trim().toLowerCase(), l.id]));
  const listById = new Map(lists.map((l) => [l.id, l]));
  const boardFields = board.fields ?? [];
  const fieldById = new Map(boardFields.map((f) => [f.id, f]));
  const fieldByName = new Map(boardFields.map((f) => [f.name.trim().toLowerCase(), f]));

  interface StagedCard {
    row: number;
    listId: string;
    title: string;
    description: string;
    due: string | null;
    done: boolean;
    values: KanbanCardValues;
    personIds: string[];
    contactIds: string[];
  }

  const staged: StagedCard[] = [];
  const allPersonIds = new Set<string>();
  const allContactIds = new Set<string>();
  const errors: { row: number; message: string }[] = [];

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    try {
      const lowerRow = new Map<string, string>();
      for (const [k, v] of Object.entries(r)) {
        const lk = k.trim().toLowerCase();
        if (!lowerRow.has(lk)) lowerRow.set(lk, v);
      }
      const mapCol = (canonical: string): string => {
        const mapped = own(input.mapping, canonical);
        if (mapped && Object.hasOwn(r, mapped)) return r[mapped] ?? "";
        return lowerRow.get(canonical) ?? "";
      };

      const rawTitle = mapCol("title") || mapCol("título") || mapCol("nome") || mapCol("name");
      if (!rawTitle.trim()) throw new ValidationError("Missing card title", "kanban.name");
      const title = oneLine(rawTitle.replace(/^'([=+\-@\t\r])/, "$1"), KANBAN_LIMITS.title, "card");

      const listName = (mapCol("list") || mapCol("stage") || mapCol("lista") || mapCol("etapa")).toLowerCase();
      const targetListId = (listName && listByName.get(listName)) || defaultList.id;
      const description = longText(mapCol("description") || mapCol("descrição"), KANBAN_LIMITS.description);
      const dueRaw = mapCol("due") || mapCol("prazo");
      const due = dueRaw ? cleanDue(dueRaw) : null;
      const doneRaw = (mapCol("done") || mapCol("concluído")).toLowerCase();
      const done = doneRaw === "true" || doneRaw === "1" || doneRaw === "sim" || doneRaw === "yes";

      const rawValues: Record<string, unknown> = Object.create(null);
      let hasValues = false;
      for (const [header, val] of Object.entries(r)) {
        const cleanVal = val.replace(/^'([=+\-@\t\r])/, "$1").trim();
        if (!cleanVal) continue;
        const fieldKey = own(input.mapping, header) ?? header;
        const def = fieldById.get(fieldKey) ?? fieldByName.get(fieldKey.trim().toLowerCase());
        if (!def) continue;
        if (def.type === "currency" || def.type === "number") {
          const num = Number(cleanVal.replace(/[^\d.,-]/g, "").replace(",", "."));
          if (!Number.isNaN(num)) {
            rawValues[def.id] = num;
            hasValues = true;
          }
        } else if (def.type === "checkbox") {
          rawValues[def.id] = ["true", "1", "sim", "yes"].includes(cleanVal.toLowerCase());
          hasValues = true;
        } else if (def.type === "multi_select") {
          rawValues[def.id] = cleanVal
            .split(/[;,]/)
            .map((s) => s.trim())
            .filter(Boolean);
          hasValues = true;
        } else {
          rawValues[def.id] = cleanVal;
          hasValues = true;
        }
      }

      const parsed = hasValues
        ? parseCardValues(boardFields, rawValues, {})
        : { values: {}, personIds: [], contactIds: [] };
      for (const id of parsed.personIds) allPersonIds.add(id);
      for (const id of parsed.contactIds) allContactIds.add(id);

      staged.push({
        row: i + 1,
        listId: targetListId,
        title,
        description,
        due,
        done,
        values: parsed.values,
        personIds: parsed.personIds,
        contactIds: parsed.contactIds,
      });
    } catch (err) {
      errors.push({ row: i + 1, message: err instanceof Error ? err.message : "Invalid row" });
    }
  }

  let valid = staged;
  if (allPersonIds.size > 0 || allContactIds.size > 0) {
    const [okPeopleRows, okContactRows] = await Promise.all([
      allPersonIds.size > 0
        ? db
            .select({ userId: organizationMembers.userId })
            .from(organizationMembers)
            .where(and(eq(organizationMembers.orgId, orgId), inArray(organizationMembers.userId, [...allPersonIds])))
        : Promise.resolve([]),
      allContactIds.size > 0
        ? db
            .select({ id: crmContacts.id })
            .from(crmContacts)
            .where(and(eq(crmContacts.orgId, orgId), inArray(crmContacts.id, [...allContactIds])))
        : Promise.resolve([]),
    ]);
    const okPeople = new Set(okPeopleRows.map((p) => p.userId));
    const okContacts = new Set(okContactRows.map((c) => c.id));
    valid = [];
    for (const item of staged) {
      if (item.personIds.some((id) => !okPeople.has(id))) {
        errors.push({ row: item.row, message: "Person field references non-member user" });
        continue;
      }
      if (item.contactIds.some((id) => !okContacts.has(id))) {
        errors.push({ row: item.row, message: "Contact field references unknown CRM contact" });
        continue;
      }
      valid.push(item);
    }
  }

  if (valid.length === 0) {
    errors.sort((a, b) => a.row - b.row);
    return { created: 0, errors };
  }

  const author = authorOf(actor);
  const now = new Date();
  const insertedCards = await db.transaction(async (tx) => {
    const [lockedBoard] = await tx
      .update(kanbanBoards)
      .set({ updatedAt: now })
      .where(and(eq(kanbanBoards.orgId, orgId), eq(kanbanBoards.id, board.id)))
      .returning();
    if (!lockedBoard) throw new NotFoundError("Board not found", "kanban.not_found");
    await requireBoardAccess(tx, actor, lockedBoard);

    const listStats = await tx
      .select({
        listId: kanbanCards.listId,
        count: sql<number>`count(*)::int`,
        maxPos: sql<number | null>`max(${kanbanCards.position})::int`,
      })
      .from(kanbanCards)
      .where(and(eq(kanbanCards.orgId, orgId), eq(kanbanCards.boardId, lockedBoard.id)))
      .groupBy(kanbanCards.listId);

    const currentTotal = listStats.reduce((sum, s) => sum + Number(s.count ?? 0), 0);
    const room = Math.max(0, KANBAN_LIMITS.cards - currentTotal);
    const accepted = valid.slice(0, room);
    for (const overflow of valid.slice(room)) {
      errors.push({ row: overflow.row, message: "This board has too many cards" });
    }
    if (accepted.length === 0) return [];

    const nextPos = new Map<string, number>();
    for (const s of listStats) {
      nextPos.set(s.listId, s.maxPos === null ? 0 : Number(s.maxPos) + 1);
    }

    const cardRows: (typeof kanbanCards.$inferInsert & { id: string })[] = [];
    const activityRows: (typeof kanbanCardActivity.$inferInsert)[] = [];

    for (const item of accepted) {
      const id = newId();
      const position = nextPos.get(item.listId) ?? 0;
      nextPos.set(item.listId, position + 1);
      const list = listById.get(item.listId);
      cardRows.push({
        id,
        orgId,
        boardId: lockedBoard.id,
        listId: item.listId,
        position,
        title: item.title,
        description: item.description,
        due: item.due,
        done: item.done,
        values: item.values,
        stageEnteredAt: now,
        archivedAt: null,
        createdByType: author.type,
        createdById: author.id,
        createdAt: now,
        updatedAt: now,
      });
      activityRows.push({
        orgId,
        boardId: lockedBoard.id,
        cardId: id,
        actorType: author.type,
        actorId: author.id,
        kind: "created",
        diff: { listId: item.listId, listName: list?.name ?? "", stageKind: list?.stageKind ?? null },
        createdAt: now,
      });
    }

    for (let offset = 0; offset < cardRows.length; offset += 500) {
      await tx.insert(kanbanCards).values(cardRows.slice(offset, offset + 500));
    }
    for (let offset = 0; offset < activityRows.length; offset += 500) {
      await tx.insert(kanbanCardActivity).values(activityRows.slice(offset, offset + 500));
    }

    return cardRows.map((c) => ({
      id: c.id,
      boardId: c.boardId,
      listId: c.listId,
      title: c.title,
      due: c.due ?? null,
    }));
  });

  if (insertedCards.length > 0) {
    await publishListChanged(deps.pubsub, orgId, "kanban");
    await fireKanbanCardsCreated(deps, actor, orgId, insertedCards);
  }

  errors.sort((a, b) => a.row - b.row);
  return { created: insertedCards.length, errors };
}
