import type { PubSub } from "@dougbot/adapters";
import {
  and,
  asc,
  count,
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
  textArray,
} from "@dougbot/db";
import type {
  CrmCompanyDetail as CrmCompanyDetailView,
  CreateCrmCompanyInput as CrmCompanyInput,
  CrmCompany as CrmCompanyView,
  CrmContactDetail as CrmContactDetailView,
  CreateCrmContactInput as CrmContactInput,
  CrmContact as CrmContactView,
  CrmDedupeMode,
  CrmLinkedCard as CrmLinkedCardSummary,
  CrmLinkedWhatsAppChat,
  CrmTimelineItem,
  CrmWhatsAppContext as CrmWhatsAppContextView,
  UpdateCrmCompanyInput,
  UpdateCrmContactInput,
} from "@dougbot/tokens/crm";
import { type AuditEntry, recordAudit, recordAuditBatch } from "./audit";
import { formatCsv, importedCsvCell, parseCsvRecords } from "./csv";
import { ConflictError, NotFoundError, ValidationError } from "./errors";
import { publishListChanged } from "./events";
import { cutText, pgSafeText } from "./format";
import {
  boardAuthor as authorOf,
  type KanbanActor,
  requireKanbanWriter as mayChange,
  requireKanbanReader as mayRead,
  visibleBoardIdsFor,
} from "./kanban-access";
import { arrange } from "./positions";
import { publishWhatsAppChanged, requireWhatsAppUse } from "./whatsapp/accounts";

const {
  crmCompanies,
  crmContacts,
  kanbanBoards,
  kanbanCardActivity,
  kanbanCards,
  kanbanLists,
  organizationMembers,
  whatsappAccounts,
  whatsappChats,
} = schema;

export const CRM_LIMITS = {
  companies: 5_000,
  contacts: 20_000,
  name: 160,
  domain: 120,
  segment: 120,
  notes: 20_000,
  role: 120,
  source: 120,
  tags: 30,
  tag: 60,
  csvRows: 1_000,
} as const;

export type CrmActor = KanbanActor;

export interface CrmDeps {
  db: Database;
  pubsub?: PubSub;
}

export type {
  CrmCompanyDetailView,
  CrmCompanyInput,
  CrmCompanyView,
  CrmContactDetailView,
  CrmContactInput,
  CrmContactView,
  CrmDedupeMode,
  CrmLinkedCardSummary,
  CrmLinkedWhatsAppChat,
  CrmTimelineItem,
  CrmWhatsAppContextView,
  UpdateCrmCompanyInput,
  UpdateCrmContactInput,
};

type CompanyRow = typeof crmCompanies.$inferSelect;
type ContactRow = typeof crmContacts.$inferSelect;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^[+\d\s().-]{6,32}$/;

const optionalLine = (raw: string | null | undefined, max: number) =>
  raw ? cutText(pgSafeText(raw).replace(/\s+/g, " ").trim(), max) || null : null;

const oneLine = (raw: string, max: number, what: string) => {
  const text = optionalLine(raw, max);
  if (!text) throw new ValidationError(`Give the ${what} a name`, "crm.name");
  return text;
};

function cleanEmail(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const em = pgSafeText(raw).trim().toLowerCase();
  if (!em) return null;
  if (em.length > 254 || !EMAIL_RE.test(em)) {
    throw new ValidationError("Invalid email address", "crm.email");
  }
  return em;
}

function cleanPhone(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const ph = raw.trim();
  if (!ph) return null;
  if (!PHONE_RE.test(ph) || ph.replace(/\D/g, "").length < 6) {
    throw new ValidationError("Invalid phone number", "crm.phone");
  }
  return ph;
}

function cleanJid(raw: string | null | undefined): string | null {
  return (
    cutText(
      pgSafeText(raw ?? "")
        .trim()
        .toLowerCase(),
      160,
    ) || null
  );
}

function cleanTags(tags: readonly string[] | undefined): string[] {
  if (!tags) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of tags) {
    const t = optionalLine(raw, CRM_LIMITS.tag);
    if (!t) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
    if (out.length >= CRM_LIMITS.tags) break;
  }
  return out;
}

function cleanValuesMap(values: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!values || typeof values !== "object" || Array.isArray(values)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values).slice(0, 40)) {
    const key = k.trim().slice(0, 80);
    if (!key || v === undefined || v === null) continue;
    if (typeof v === "string") out[key] = v.slice(0, 1000);
    else if (typeof v === "number" || typeof v === "boolean") out[key] = v;
  }
  return out;
}

export function phoneDigits(raw: string | null | undefined): string {
  return (raw ?? "").replace(/\D/g, "");
}

// Different country/area prefixes match only when both numbers have at least ten digits.
function phoneKey(raw?: string | null) {
  const digits = phoneDigits(raw);
  return digits.length >= 6 ? digits.slice(-10) : null;
}

async function cleanOwnerUserId(
  db: Database,
  orgId: string,
  ownerUserId: string | null | undefined,
): Promise<string | null | undefined> {
  if (ownerUserId === undefined) return undefined;
  if (ownerUserId === null || ownerUserId === "") return null;
  const [member] = await db
    .select({ userId: organizationMembers.userId })
    .from(organizationMembers)
    .where(and(eq(organizationMembers.orgId, orgId), eq(organizationMembers.userId, ownerUserId)));
  if (!member) throw new ValidationError("Owner must be an organization member", "crm.owner");
  return member.userId;
}

async function cleanCompanyId(
  db: Database,
  orgId: string,
  companyId: string | null | undefined,
): Promise<string | null | undefined> {
  if (companyId === undefined) return undefined;
  if (companyId === null || companyId === "") return null;
  const [co] = await db
    .select({ id: crmCompanies.id })
    .from(crmCompanies)
    .where(and(eq(crmCompanies.orgId, orgId), eq(crmCompanies.id, companyId)));
  if (!co) throw new ValidationError("Company not found in workspace", "crm.company");
  return co.id;
}

async function companyRow(db: Database, orgId: string, companyId: string): Promise<CompanyRow> {
  const [row] = await db
    .select()
    .from(crmCompanies)
    .where(and(eq(crmCompanies.id, companyId), eq(crmCompanies.orgId, orgId)));
  if (!row) throw new NotFoundError("Company not found", "crm.not_found");
  return row;
}

async function contactRow(db: Database, orgId: string, contactId: string): Promise<ContactRow> {
  const [row] = await db
    .select()
    .from(crmContacts)
    .where(and(eq(crmContacts.id, contactId), eq(crmContacts.orgId, orgId)));
  if (!row) throw new NotFoundError("Contact not found", "crm.not_found");
  return row;
}

const companyView = (row: CompanyRow, contactCount = 0, cardCount = 0): CrmCompanyView => ({
  id: row.id,
  name: row.name,
  domain: row.domain ?? null,
  segment: row.segment ?? null,
  notes: row.notes,
  values: row.values ?? {},
  ownerUserId: row.ownerUserId ?? null,
  archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
  contactCount,
  cardCount,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

const contactView = (row: ContactRow, companyName: string | null = null, cardCount = 0): CrmContactView => ({
  id: row.id,
  companyId: row.companyId ?? null,
  companyName,
  name: row.name,
  email: row.email ?? null,
  phone: row.phone ?? null,
  whatsappJid: row.whatsappJid ?? null,
  role: row.role ?? null,
  source: row.source ?? null,
  tags: row.tags ?? [],
  values: row.values ?? {},
  ownerUserId: row.ownerUserId ?? null,
  archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
  cardCount,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

// ── Companies ─────────────────────────────────────────────────────────────────────────────────────────────────────

export interface ListCrmCompaniesQuery {
  q?: string;
  archived?: boolean;
  limit?: number;
  offset?: number;
}

function page(query: ListCrmCompaniesQuery) {
  return {
    limit: Math.max(1, Math.min(200, Math.floor(query.limit ?? 50))),
    offset: Math.max(0, Math.floor(query.offset ?? 0)),
  };
}

type CardLink = typeof kanbanCards.companyId | typeof kanbanCards.contactId;

async function countsBy(
  db: Database,
  orgId: string,
  column: CardLink | typeof crmContacts.companyId,
  ids: string[],
  visible?: Set<string>,
) {
  if (!ids.length || visible?.size === 0) return new Map<string, number>();
  const table = column === crmContacts.companyId ? crmContacts : kanbanCards;
  const rows = await db
    .select({ id: column, n: count() })
    .from(table)
    .where(
      and(
        eq(table.orgId, orgId),
        inArray(column, ids),
        isNull(table.archivedAt),
        visible ? inArray(kanbanCards.boardId, [...visible]) : undefined,
      ),
    )
    .groupBy(column);
  return new Map(rows.map((r) => [r.id, r.n]));
}

async function linkedCards(
  db: Database,
  orgId: string,
  column: CardLink,
  id: string,
  visible: Set<string>,
): Promise<CrmLinkedCardSummary[]> {
  if (!visible.size) return [];
  const c = kanbanCards;
  const rows = await db
    .select({
      id: c.id,
      boardId: c.boardId,
      boardName: kanbanBoards.name,
      listId: c.listId,
      listName: kanbanLists.name,
      title: c.title,
      done: c.done,
      archivedAt: c.archivedAt,
      values: c.values,
      updatedAt: c.updatedAt,
    })
    .from(c)
    .innerJoin(kanbanBoards, eq(c.boardId, kanbanBoards.id))
    .innerJoin(kanbanLists, eq(c.listId, kanbanLists.id))
    .where(and(eq(c.orgId, orgId), eq(column, id), inArray(c.boardId, [...visible])))
    .orderBy(desc(c.updatedAt));
  return rows.map((r) => ({
    ...r,
    archivedAt: r.archivedAt?.toISOString() ?? null,
    updatedAt: r.updatedAt.toISOString(),
  }));
}

export async function listCrmCompanies(
  db: Database,
  actor: CrmActor,
  orgId: string,
  query: ListCrmCompaniesQuery = {},
): Promise<{ companies: CrmCompanyView[]; total: number; hasMore: boolean }> {
  await mayRead(db, actor, orgId);
  const conditions: SQL[] = [eq(crmCompanies.orgId, orgId)];
  if (query.archived === true) conditions.push(isNotNull(crmCompanies.archivedAt));
  else conditions.push(isNull(crmCompanies.archivedAt));
  if (query.q?.trim()) {
    const pattern = `%${query.q.trim()}%`;
    conditions.push(
      sql`(${crmCompanies.name} ilike ${pattern} or coalesce(${crmCompanies.domain}, '') ilike ${pattern} or coalesce(${crmCompanies.segment}, '') ilike ${pattern})`,
    );
  }
  const { limit, offset } = page(query);
  const where = and(...conditions);
  const [rows, total, visible] = await Promise.all([
    db
      .select()
      .from(crmCompanies)
      .where(where)
      .orderBy(desc(crmCompanies.updatedAt), desc(crmCompanies.id))
      .limit(limit)
      .offset(offset),
    db.$count(crmCompanies, where),
    visibleBoardIdsFor(db, actor, orgId),
  ]);
  const ids = rows.map((r) => r.id);
  const [contactCounts, cardCounts] = await Promise.all([
    countsBy(db, orgId, crmContacts.companyId, ids),
    countsBy(db, orgId, kanbanCards.companyId, ids, visible),
  ]);
  return {
    companies: rows.map((r) => companyView(r, contactCounts.get(r.id) ?? 0, cardCounts.get(r.id) ?? 0)),
    total,
    hasMore: offset + rows.length < total,
  };
}

export async function getCrmCompany(
  db: Database,
  actor: CrmActor,
  orgId: string,
  companyId: string,
): Promise<CrmCompanyDetailView> {
  await mayRead(db, actor, orgId);
  const co = await companyRow(db, orgId, companyId);
  const visibleBoards = await visibleBoardIdsFor(db, actor, orgId);

  const [contactRows, cards] = await Promise.all([
    db
      .select()
      .from(crmContacts)
      .where(and(eq(crmContacts.orgId, orgId), eq(crmContacts.companyId, co.id), isNull(crmContacts.archivedAt)))
      .orderBy(desc(crmContacts.updatedAt)),
    linkedCards(db, orgId, kanbanCards.companyId, co.id, visibleBoards),
  ]);
  return {
    ...companyView(co, contactRows.length, cards.filter((c) => !c.archivedAt).length),
    contacts: contactRows.map((c) => contactView(c, co.name)),
    cards,
  };
}

function checkCapacity(kind: "contacts" | "companies", size: number) {
  if (size >= CRM_LIMITS[kind]) throw new ValidationError(`This workspace has too many CRM ${kind}`, "crm.limit");
}

function creation(actor: CrmActor, kind: "contact" | "company", row: { id: string; name: string }) {
  return {
    actor: authorOf(actor),
    action: `crm.${kind}_created`,
    target: { type: `crm_${kind}`, id: row.id },
    details: { name: row.name },
  };
}

export async function createCrmCompany(
  deps: CrmDeps,
  actor: CrmActor,
  orgId: string,
  input: CrmCompanyInput,
): Promise<CrmCompanyView> {
  const { db } = deps;
  await mayChange(db, actor, orgId);
  const created = await arrange(db, orgId, "crm", async (tx) => {
    checkCapacity("companies", await tx.$count(crmCompanies, eq(crmCompanies.orgId, orgId)));
    const ownerUserId = await cleanOwnerUserId(tx, orgId, input.ownerUserId);
    const [row] = await tx
      .insert(crmCompanies)
      .values({
        orgId,
        name: oneLine(input.name, CRM_LIMITS.name, "company"),
        domain: optionalLine(input.domain, CRM_LIMITS.domain)?.toLowerCase() ?? null,
        segment: optionalLine(input.segment, CRM_LIMITS.segment),
        notes: (input.notes ?? "").replace(/\r\n?/g, "\n").slice(0, CRM_LIMITS.notes),
        values: cleanValuesMap(input.values),
        ownerUserId: ownerUserId ?? null,
      })
      .returning();
    if (!row) throw new Error("company insert failed");
    await recordAudit(tx, { orgId, ...creation(actor, "company", row) });
    return row;
  });
  await publishListChanged(deps.pubsub, orgId, "crm");
  return companyView(created);
}

export async function updateCrmCompany(
  deps: CrmDeps,
  actor: CrmActor,
  orgId: string,
  companyId: string,
  patch: UpdateCrmCompanyInput,
): Promise<CrmCompanyView> {
  const { db } = deps;
  await mayChange(db, actor, orgId);
  const existing = await companyRow(db, orgId, companyId);
  const ownerUserId = await cleanOwnerUserId(db, orgId, patch.ownerUserId);
  const now = new Date();
  const [updated] = await db
    .update(crmCompanies)
    .set({
      ...(patch.name !== undefined && { name: oneLine(patch.name, CRM_LIMITS.name, "company") }),
      ...(patch.domain !== undefined && {
        domain: optionalLine(patch.domain, CRM_LIMITS.domain)?.toLowerCase() ?? null,
      }),
      ...(patch.segment !== undefined && { segment: optionalLine(patch.segment, CRM_LIMITS.segment) }),
      ...(patch.notes !== undefined && { notes: patch.notes.replace(/\r\n?/g, "\n").slice(0, CRM_LIMITS.notes) }),
      ...(patch.values !== undefined && { values: { ...existing.values, ...cleanValuesMap(patch.values) } }),
      ...(ownerUserId !== undefined && { ownerUserId }),
      ...(patch.archived === true && !existing.archivedAt && { archivedAt: now }),
      ...(patch.archived === false && existing.archivedAt && { archivedAt: null }),
      updatedAt: now,
    })
    .where(eq(crmCompanies.id, existing.id))
    .returning();
  await publishListChanged(deps.pubsub, orgId, "crm");
  return companyView(updated ?? existing);
}

export async function deleteCrmCompany(deps: CrmDeps, actor: CrmActor, orgId: string, companyId: string) {
  const { db } = deps;
  await mayChange(db, actor, orgId);
  const existing = await companyRow(db, orgId, companyId);
  await db.transaction(async (tx) => {
    await tx.delete(crmCompanies).where(eq(crmCompanies.id, existing.id));
    await recordAudit(tx, {
      orgId,
      actor: authorOf(actor),
      action: "crm.company_deleted",
      target: { type: "crm_company", id: existing.id },
      details: { name: existing.name },
    });
  });
  await publishListChanged(deps.pubsub, orgId, "crm");
}

// ── Contacts ──────────────────────────────────────────────────────────────────────────────────────────────────────

const sameCompany = and(eq(crmContacts.orgId, crmCompanies.orgId), eq(crmContacts.companyId, crmCompanies.id));
const contactsWithCompany = (db: Database) =>
  db.select({ contact: crmContacts, company: crmCompanies.name }).from(crmContacts).leftJoin(crmCompanies, sameCompany);

type Identity = Pick<ContactRow, "email" | "phone" | "whatsappJid">;

function identityKeys(c: Identity) {
  const phone = phoneKey(c.phone);
  const keys: string[] = [];
  if (c.email) keys.push(`email:${c.email.toLowerCase()}`);
  if (c.whatsappJid) keys.push(`jid:${c.whatsappJid.toLowerCase()}`);
  if (phone) keys.push(`phone:${phone}`);
  return keys;
}

// Limit the result before fetching contact details. PostgreSQL lower() can differ
// from JS for Unicode, so retain non-ASCII candidates and verify their keys in JS.
function candidates(orgId: string, keys: Set<string>) {
  const values = (prefix: string) => [...keys].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
  const field = (col: typeof crmContacts.email | typeof crmContacts.whatsappJid, vs: string[]) =>
    vs.length ? sql`(lower(${col}) = any(${textArray(vs)}) or octet_length(${col}) <> char_length(${col}))` : undefined;
  const phones = values("phone:");
  return and(
    eq(crmContacts.orgId, orgId),
    isNull(crmContacts.archivedAt),
    or(
      field(crmContacts.email, values("email:")),
      field(crmContacts.whatsappJid, values("jid:")),
      phones.length
        ? sql`right(regexp_replace(${crmContacts.phone},'[^0-9]','','g'),10) = any(${textArray(phones)})`
        : undefined,
    ),
  );
}

export async function findDuplicateContacts(
  db: Database,
  actor: CrmActor,
  orgId: string,
  match: { email?: string | null; phone?: string | null; whatsappJid?: string | null; excludeId?: string },
): Promise<CrmContactView[]> {
  await mayRead(db, actor, orgId);
  const keys = new Set(
    identityKeys({
      email: cleanEmail(match.email),
      whatsappJid: cleanJid(match.whatsappJid),
      phone: match.phone ?? null,
    }),
  );
  if (!keys.size) return [];
  const rows = await contactsWithCompany(db)
    .where(candidates(orgId, keys))
    .orderBy(asc(crmContacts.createdAt), asc(crmContacts.id));
  const exclude = match.excludeId?.toLowerCase();
  return rows
    .filter(({ contact }) => contact.id !== exclude && identityKeys(contact).some((k) => keys.has(k)))
    .map(({ contact, company }) => contactView(contact, company));
}

export interface ListCrmContactsQuery extends ListCrmCompaniesQuery {
  companyId?: string;
  tag?: string;
  ownerUserId?: string;
}

export async function listCrmContacts(
  db: Database,
  actor: CrmActor,
  orgId: string,
  query: ListCrmContactsQuery = {},
): Promise<{ contacts: CrmContactView[]; total: number; hasMore: boolean }> {
  await mayRead(db, actor, orgId);
  const conditions: SQL[] = [eq(crmContacts.orgId, orgId)];
  if (query.archived === true) conditions.push(isNotNull(crmContacts.archivedAt));
  else conditions.push(isNull(crmContacts.archivedAt));
  if (query.companyId) conditions.push(eq(crmContacts.companyId, query.companyId));
  if (query.ownerUserId) conditions.push(eq(crmContacts.ownerUserId, query.ownerUserId));
  if (query.tag?.trim()) {
    conditions.push(sql`${query.tag.trim()} = any(${crmContacts.tags})`);
  }
  if (query.q?.trim()) {
    const pattern = `%${query.q.trim()}%`;
    conditions.push(
      sql`(${crmContacts.name} ilike ${pattern} or coalesce(${crmContacts.email}, '') ilike ${pattern} or coalesce(${crmContacts.phone}, '') ilike ${pattern} or coalesce(${crmContacts.whatsappJid}, '') ilike ${pattern} or coalesce(${crmContacts.role}, '') ilike ${pattern} or coalesce(${crmContacts.source}, '') ilike ${pattern})`,
    );
  }

  const { limit, offset } = page(query);
  const where = and(...conditions);
  const [rows, total, visible] = await Promise.all([
    contactsWithCompany(db)
      .where(where)
      .orderBy(desc(crmContacts.updatedAt), desc(crmContacts.id))
      .limit(limit)
      .offset(offset),
    db.$count(crmContacts, where),
    visibleBoardIdsFor(db, actor, orgId),
  ]);
  const cardCounts = await countsBy(
    db,
    orgId,
    kanbanCards.contactId,
    rows.map((r) => r.contact.id),
    visible,
  );
  return {
    contacts: rows.map(({ contact, company }) => contactView(contact, company, cardCounts.get(contact.id))),
    total,
    hasMore: offset + rows.length < total,
  };
}

async function accessibleWhatsAppAccountMap(
  db: Database,
  actor: CrmActor,
  orgId: string,
): Promise<Map<string, typeof whatsappAccounts.$inferSelect>> {
  const accounts = await db.select().from(whatsappAccounts).where(eq(whatsappAccounts.orgId, orgId));
  const allowed = accounts.filter((acc) => {
    if (actor.type === "person") return acc.people.includes(actor.userId);
    if (acc.agentId === actor.agentId) return true;
    return Boolean(actor.onBehalfOfUserId && acc.people.includes(actor.onBehalfOfUserId));
  });
  return new Map(allowed.map((a) => [a.id, a]));
}

export async function getCrmContact(
  db: Database,
  actor: CrmActor,
  orgId: string,
  contactId: string,
): Promise<CrmContactDetailView> {
  await mayRead(db, actor, orgId);
  const ct = await contactRow(db, orgId, contactId);
  const [company, visibleBoards, waAccounts] = await Promise.all([
    ct.companyId ? companyRow(db, orgId, ct.companyId).catch(() => null) : Promise.resolve(null),
    visibleBoardIdsFor(db, actor, orgId),
    accessibleWhatsAppAccountMap(db, actor, orgId),
  ]);

  const cards = await linkedCards(db, orgId, kanbanCards.contactId, ct.id, visibleBoards);
  const cardInfoById = new Map(cards.map((c) => [c.id, c]));
  const visibleCardIds = cards.map((c) => c.id);

  const [activityRows, rawChats] = await Promise.all([
    visibleCardIds.length > 0
      ? db
          .select()
          .from(kanbanCardActivity)
          .where(and(eq(kanbanCardActivity.orgId, orgId), inArray(kanbanCardActivity.cardId, visibleCardIds)))
          .orderBy(desc(kanbanCardActivity.createdAt))
          .limit(100)
      : Promise.resolve([]),
    waAccounts.size > 0
      ? db
          .select()
          .from(whatsappChats)
          .where(and(eq(whatsappChats.orgId, orgId), eq(whatsappChats.crmContactId, ct.id)))
          .orderBy(desc(whatsappChats.lastAt))
      : Promise.resolve([]),
  ]);

  const chats: CrmLinkedWhatsAppChat[] = rawChats
    .filter((ch) => waAccounts.has(ch.accountId))
    .map((ch) => ({
      id: ch.id,
      accountId: ch.accountId,
      accountLabel: waAccounts.get(ch.accountId)?.label ?? "",
      jid: ch.jid,
      name: ch.name,
      lastAt: ch.lastAt ? ch.lastAt.toISOString() : null,
      lastText: ch.lastText,
    }));

  const timeline: CrmTimelineItem[] = [
    ...activityRows.flatMap((act) => {
      const card = cardInfoById.get(act.cardId);
      if (!card) return [];
      return [
        {
          kind: "card_activity" as const,
          id: act.id,
          at: act.createdAt.toISOString(),
          boardId: act.boardId,
          boardName: card.boardName,
          cardId: act.cardId,
          cardTitle: card.title,
          actorType: act.actorType,
          actorId: act.actorId,
          activityKind: act.kind,
          diff: act.diff ?? {},
        },
      ];
    }),
    ...chats.map(({ lastAt, ...chat }) => ({
      ...chat,
      kind: "whatsapp_chat" as const,
      at: lastAt ?? ct.updatedAt.toISOString(),
      chatId: chat.id,
    })),
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));

  return {
    ...contactView(ct, company?.name ?? null, cards.filter((c) => !c.archivedAt).length),
    company: company ? companyView(company) : null,
    cards,
    whatsappChats: chats,
    timeline,
  };
}

function contactFields(input: CrmContactInput) {
  return {
    email: cleanEmail(input.email),
    phone: cleanPhone(input.phone),
    whatsappJid: cleanJid(input.whatsappJid),
    role: optionalLine(input.role, CRM_LIMITS.role),
    source: optionalLine(input.source, CRM_LIMITS.source),
    tags: cleanTags(input.tags),
  };
}

type DirectoryContact = ReturnType<typeof contactFields> & Pick<ContactRow, "companyId" | "id" | "name">;

function enrich(current: DirectoryContact, fields: ReturnType<typeof contactFields>, companyId?: string | null) {
  return {
    companyId: current.companyId ?? companyId ?? null,
    email: current.email || fields.email,
    phone: current.phone || fields.phone,
    whatsappJid: current.whatsappJid || fields.whatsappJid,
    role: current.role || fields.role,
    source: current.source || fields.source,
    tags: fields.tags.length ? cleanTags([...current.tags, ...fields.tags]) : current.tags,
  };
}

// Lock only potential matches. Resolve ambiguous keys in creation order, including for single inserts.
async function matchingContacts(tx: Executor, orgId: string, keys: Set<string>) {
  const c = crmContacts;
  if (!keys.size) return [];
  return tx
    .select({
      id: c.id,
      name: c.name,
      companyId: c.companyId,
      email: c.email,
      phone: c.phone,
      whatsappJid: c.whatsappJid,
      role: c.role,
      source: c.source,
      tags: c.tags,
    })
    .from(c)
    .where(candidates(orgId, keys))
    .orderBy(asc(c.createdAt), asc(c.id))
    .for("update");
}

export async function createCrmContact(
  deps: CrmDeps,
  actor: CrmActor,
  orgId: string,
  input: CrmContactInput,
): Promise<CrmContactView & { merged?: boolean }> {
  const { db } = deps;
  await mayChange(db, actor, orgId);
  const result = await arrange(db, orgId, "crm", async (tx) => {
    checkCapacity("contacts", await tx.$count(crmContacts, eq(crmContacts.orgId, orgId)));
    const fields = contactFields(input);
    if (input.dedupe !== "allow") {
      const keys = new Set(identityKeys(fields));
      const existing = (await matchingContacts(tx, orgId, keys)).find((c) => identityKeys(c).some((k) => keys.has(k)));
      if (existing) {
        if (input.dedupe !== "merge")
          throw new ConflictError("A contact with this email, phone or WhatsApp already exists", "crm.duplicate", {
            existingId: existing.id,
          });
        const updated = await updateCrmContact({ db: tx }, actor, orgId, existing.id, {
          ...enrich(existing, fields, input.companyId),
          values: input.values,
        });
        return { ...updated, merged: true };
      }
    }
    const companyId = await cleanCompanyId(tx, orgId, input.companyId);
    const ownerUserId = await cleanOwnerUserId(tx, orgId, input.ownerUserId);
    const [row] = await tx
      .insert(crmContacts)
      .values({
        orgId,
        companyId,
        ownerUserId,
        name: oneLine(input.name, CRM_LIMITS.name, "contact"),
        ...fields,
        values: cleanValuesMap(input.values),
      })
      .returning();
    if (!row) throw new Error("contact insert failed");
    await recordAudit(tx, { orgId, ...creation(actor, "contact", row) });
    const company = companyId ? await companyRow(tx, orgId, companyId) : null;
    return contactView(row, company?.name);
  });
  await publishListChanged(deps.pubsub, orgId, "crm");
  return result;
}

export async function updateCrmContact(
  deps: CrmDeps,
  actor: CrmActor,
  orgId: string,
  contactId: string,
  patch: UpdateCrmContactInput,
): Promise<CrmContactView> {
  const { db } = deps;
  await mayChange(db, actor, orgId);
  const existing = await contactRow(db, orgId, contactId);
  const [companyId, ownerUserId] = await Promise.all([
    cleanCompanyId(db, orgId, patch.companyId),
    cleanOwnerUserId(db, orgId, patch.ownerUserId),
  ]);
  const email = patch.email === undefined ? undefined : cleanEmail(patch.email);
  const phone = patch.phone === undefined ? undefined : cleanPhone(patch.phone);
  const whatsappJid = patch.whatsappJid === undefined ? undefined : cleanJid(patch.whatsappJid);
  const now = new Date();

  const [updated] = await db
    .update(crmContacts)
    .set({
      ...(patch.name !== undefined && { name: oneLine(patch.name, CRM_LIMITS.name, "contact") }),
      ...(companyId !== undefined && { companyId }),
      ...(email !== undefined && { email }),
      ...(phone !== undefined && { phone }),
      ...(whatsappJid !== undefined && { whatsappJid }),
      ...(patch.role !== undefined && { role: optionalLine(patch.role, CRM_LIMITS.role) }),
      ...(patch.source !== undefined && { source: optionalLine(patch.source, CRM_LIMITS.source) }),
      ...(patch.tags !== undefined && { tags: cleanTags(patch.tags) }),
      ...(patch.values !== undefined && { values: { ...existing.values, ...cleanValuesMap(patch.values) } }),
      ...(ownerUserId !== undefined && { ownerUserId }),
      ...(patch.archived === true && !existing.archivedAt && { archivedAt: now }),
      ...(patch.archived === false && existing.archivedAt && { archivedAt: null }),
      updatedAt: now,
    })
    .where(eq(crmContacts.id, existing.id))
    .returning();

  const row = updated ?? existing;
  await publishListChanged(deps.pubsub, orgId, "crm");
  const company = row.companyId ? await companyRow(db, orgId, row.companyId).catch(() => null) : null;
  return contactView(row, company?.name ?? null);
}

export async function deleteCrmContact(deps: CrmDeps, actor: CrmActor, orgId: string, contactId: string) {
  const { db } = deps;
  await mayChange(db, actor, orgId);
  const existing = await contactRow(db, orgId, contactId);
  await db.transaction(async (tx) => {
    await tx.delete(crmContacts).where(eq(crmContacts.id, existing.id));
    await recordAudit(tx, {
      orgId,
      actor: authorOf(actor),
      action: "crm.contact_deleted",
      target: { type: "crm_contact", id: existing.id },
      details: { name: existing.name },
    });
  });
  await publishListChanged(deps.pubsub, orgId, "crm");
}

export async function mergeCrmContacts(
  deps: CrmDeps,
  actor: CrmActor,
  orgId: string,
  sourceId: string,
  targetId: string,
): Promise<CrmContactView> {
  if (sourceId.toLowerCase() === targetId.toLowerCase())
    throw new ValidationError("Cannot merge a contact into itself", "crm.merge_same");
  const { db } = deps;
  await mayChange(db, actor, orgId);
  const [source, target] = await Promise.all([contactRow(db, orgId, sourceId), contactRow(db, orgId, targetId)]);

  if (source.id === target.id) throw new ValidationError("Cannot merge a contact into itself", "crm.merge_same");
  const mergedValues = { ...(source.values ?? {}), ...(target.values ?? {}) };
  const now = new Date();

  const { updated, affectedAccounts } = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(crmContacts)
      .set({
        ...enrich(target, source, source.companyId),
        ownerUserId: target.ownerUserId ?? source.ownerUserId,
        values: mergedValues,
        updatedAt: now,
      })
      .where(eq(crmContacts.id, target.id))
      .returning();

    await tx
      .update(kanbanCards)
      .set({ contactId: target.id, updatedAt: now })
      .where(and(eq(kanbanCards.orgId, orgId), eq(kanbanCards.contactId, source.id)));

    const repointedChats = await tx
      .update(whatsappChats)
      .set({ crmContactId: target.id })
      .where(and(eq(whatsappChats.orgId, orgId), eq(whatsappChats.crmContactId, source.id)))
      .returning({ accountId: whatsappChats.accountId });

    await tx.delete(crmContacts).where(eq(crmContacts.id, source.id));

    await recordAudit(tx, {
      orgId,
      actor: authorOf(actor),
      action: "crm.contact_merged",
      target: { type: "crm_contact", id: target.id },
      details: { mergedFromId: source.id, mergedFromName: source.name },
    });

    return {
      updated: row ?? target,
      affectedAccounts: [...new Set(repointedChats.map((c) => c.accountId))],
    };
  });

  await Promise.all([publishListChanged(deps.pubsub, orgId, "crm"), publishListChanged(deps.pubsub, orgId, "kanban")]);
  if (affectedAccounts.length > 0) {
    const accs = await db.select().from(whatsappAccounts).where(inArray(whatsappAccounts.id, affectedAccounts));
    for (const acc of accs) {
      await publishWhatsAppChanged(deps, acc, {});
    }
  }
  const company = updated.companyId ? await companyRow(db, orgId, updated.companyId).catch(() => null) : null;
  return contactView(updated, company?.name ?? null);
}

export async function exportCrmContactsCsv(
  db: Database,
  actor: CrmActor,
  orgId: string,
  options: { archived?: boolean } = {},
): Promise<{ filename: string; csv: string }> {
  await mayRead(db, actor, orgId);
  const c = crmContacts;
  const fields = {
    Name: c.name,
    Email: c.email,
    Phone: c.phone,
    "WhatsApp JID": c.whatsappJid,
    Company: crmCompanies.name,
    Role: c.role,
    Source: c.source,
    Tags: c.tags,
  };
  const contacts = await db
    .select(fields)
    .from(c)
    .leftJoin(crmCompanies, sameCompany)
    .where(and(eq(c.orgId, orgId), options.archived ? isNotNull(c.archivedAt) : isNull(c.archivedAt)))
    .orderBy(desc(c.updatedAt), desc(c.id));
  const headers = Object.keys(fields) as (keyof typeof fields)[];
  const rows = contacts.map((c) => headers.map((key) => c[key]));
  return { filename: "crm-contacts.csv", csv: formatCsv(headers, rows) };
}

export async function importCrmContactsCsv(
  deps: CrmDeps,
  actor: CrmActor,
  orgId: string,
  input: { csv: string; dedupe?: CrmDedupeMode },
): Promise<{ created: number; merged: number; skipped: number; errors: { row: number; message: string }[] }> {
  const { db } = deps;
  await mayChange(db, actor, orgId);
  const { headers, rows } = parseCsvRecords(input.csv, { maxRows: CRM_LIMITS.csvRows });
  const dedupe = input.dedupe ?? "merge";
  const columns = new Map(headers.reverse().map((h) => [h.toLowerCase(), h]));
  const keys = new Set<string>();
  const entries = rows.map((row) => {
    const col = (...names: string[]) => {
      for (const n of names) {
        const key = columns.get(n);
        if (key) return importedCsvCell(pgSafeText(row[key] ?? "")).trim();
      }
      return "";
    };
    const identity = {
      email: col("email", "e-mail"),
      phone: col("phone", "telefone", "celular"),
      whatsappJid: cleanJid(col("whatsapp jid", "whatsapp", "jid")),
    };
    if (dedupe !== "allow") for (const key of identityKeys(identity)) keys.add(key);
    return {
      ...identity,
      name: col("name", "nome"),
      company: col("company", "empresa"),
      role: col("role", "cargo"),
      source: col("source", "origem"),
      tags: col("tags", "etiquetas").split(/[;,]/),
    };
  });
  const result = await arrange(db, orgId, "crm", async (tx) => {
    const existing = await tx
      .select({ id: crmCompanies.id, name: crmCompanies.name, archived: crmCompanies.archivedAt })
      .from(crmCompanies)
      .where(eq(crmCompanies.orgId, orgId));
    const companies = new Map(existing.filter((c) => !c.archived).map((c) => [c.name.trim().toLowerCase(), c.id]));
    const added: { id: string; orgId: string; name: string }[] = [];
    const total = await tx.$count(crmContacts, eq(crmContacts.orgId, orgId));
    // If different keys point to different people, use the earliest contact, like a single create.
    type Match = { order: number; contact: DirectoryContact };
    const index = new Map<string, Match>();
    const pending = new Map<string, DirectoryContact>();
    const audit: Omit<AuditEntry, "orgId">[] = [];
    const errors: { row: number; message: string }[] = [];
    let created = 0,
      merged = 0,
      skipped = 0;
    const remember = (match: Match) => {
      for (const key of identityKeys(match.contact)) {
        const prior = index.get(key);
        if (!prior || match.order < prior.order) index.set(key, match);
      }
    };
    const matches = await matchingContacts(tx, orgId, keys);
    for (const [order, contact] of matches.entries()) remember({ contact, order });
    for (const [i, r] of entries.entries()) {
      try {
        if (!r.name) throw new ValidationError("Missing contact name", "crm.name");
        const companyName = optionalLine(r.company, CRM_LIMITS.name);
        const key = companyName?.toLowerCase() ?? "";
        let companyId = companies.get(key);
        if (companyName && !companyId) {
          checkCapacity("companies", existing.length + added.length);
          const company = { id: Bun.randomUUIDv7(), orgId, name: companyName };
          companyId = company.id;
          companies.set(key, companyId);
          added.push(company);
          audit.push(creation(actor, "company", company));
        }
        checkCapacity("contacts", total + created);
        const fields = contactFields(r);
        let current: Match | undefined;
        for (const k of identityKeys(fields)) {
          const match = index.get(k);
          if (match && (!current || match.order < current.order)) current = match;
        }
        if (current && dedupe === "error") {
          skipped++;
          continue;
        }
        const contact = current?.contact ?? {
          ...fields,
          id: Bun.randomUUIDv7(),
          name: oneLine(r.name, CRM_LIMITS.name, "contact"),
          companyId: companyId ?? null,
        };
        if (current) {
          Object.assign(contact, enrich(contact, fields, companyId));
          merged++;
        } else {
          audit.push(creation(actor, "contact", contact));
          created++;
        }
        pending.set(contact.id, contact);
        if (dedupe !== "allow") remember(current ?? { contact, order: matches.length + i });
      } catch (err) {
        if (!(err instanceof ValidationError)) throw err;
        errors.push({ row: i + 1, message: err.message });
      }
    }
    if (added.length) await tx.insert(crmCompanies).values(added);
    if (pending.size)
      await tx
        .insert(crmContacts)
        .values([...pending.values()].map((c) => ({ ...c, orgId })))
        .onConflictDoUpdate({
          target: crmContacts.id,
          setWhere: eq(crmContacts.orgId, orgId),
          set: {
            companyId: sql`excluded.company_id`,
            email: sql`excluded.email`,
            phone: sql`excluded.phone`,
            whatsappJid: sql`excluded.whatsapp_jid`,
            role: sql`excluded.role`,
            source: sql`excluded.source`,
            tags: sql`excluded.tags`,
            updatedAt: new Date(),
          },
        });
    await recordAuditBatch(tx, orgId, audit);
    return { created, merged, skipped, errors, changed: added.length + pending.size > 0 };
  });
  const { changed, ...summary } = result;
  if (changed) await publishListChanged(deps.pubsub, orgId, "crm");
  return summary;
}

// ── WhatsApp CRM Integration ──────────────────────────────────────────────────────────────────────────────────────

async function authorizedWhatsAppChat(db: Database, actor: CrmActor, orgId: string, chatId: string) {
  const [chat] = await db
    .select()
    .from(whatsappChats)
    .where(and(eq(whatsappChats.id, chatId), eq(whatsappChats.orgId, orgId)));
  if (!chat) throw new NotFoundError("WhatsApp conversation not found", "whatsapp.not_found");
  if (actor.type === "person") {
    const account = await requireWhatsAppUse(db, actor.userId, orgId, chat.accountId);
    return { chat, account };
  }
  const map = await accessibleWhatsAppAccountMap(db, actor, orgId);
  const account = map.get(chat.accountId);
  if (!account) throw new NotFoundError("WhatsApp conversation not found", "whatsapp.not_found");
  return { chat, account };
}

export async function linkWhatsAppChatToContact(
  deps: CrmDeps,
  actor: CrmActor,
  orgId: string,
  chatId: string,
  contactId: string | null,
): Promise<CrmWhatsAppContextView> {
  const { db } = deps;
  await mayChange(db, actor, orgId);
  const { chat, account } = await authorizedWhatsAppChat(db, actor, orgId, chatId);

  let contact: ContactRow | null = null;
  if (contactId) {
    contact = await contactRow(db, orgId, contactId);
  }

  await db.transaction(async (tx) => {
    await tx
      .update(whatsappChats)
      .set({ crmContactId: contact ? contact.id : null })
      .where(eq(whatsappChats.id, chat.id));
    if (contact && !contact.whatsappJid && chat.jid) {
      await tx
        .update(crmContacts)
        .set({ whatsappJid: chat.jid.toLowerCase(), updatedAt: new Date() })
        .where(eq(crmContacts.id, contact.id));
    }
    await recordAudit(tx, {
      orgId,
      actor: authorOf(actor),
      action: contact ? "crm.whatsapp_linked" : "crm.whatsapp_unlinked",
      target: { type: "whatsapp_chat", id: chat.id },
      details: { contactId: contact?.id ?? null },
    });
  });

  await Promise.all([
    publishWhatsAppChanged(deps, account, {
      chatId: chat.id,
      scope: "meta",
      also: actor.type === "person" ? [actor.userId] : [],
    }),
    publishListChanged(deps.pubsub, orgId, "crm"),
  ]);

  return getWhatsAppChatCrm(db, actor, orgId, chat.id);
}

export async function getWhatsAppChatCrm(
  db: Database,
  actor: CrmActor,
  orgId: string,
  chatId: string,
): Promise<CrmWhatsAppContextView> {
  await mayRead(db, actor, orgId);
  const { chat } = await authorizedWhatsAppChat(db, actor, orgId, chatId);

  let contact: CrmContactView | null = null;
  let company: CrmCompanyView | null = null;
  let cards: CrmLinkedCardSummary[] = [];

  if (chat.crmContactId) {
    const detail = await getCrmContact(db, actor, orgId, chat.crmContactId).catch(() => null);
    if (detail) {
      contact = detail;
      company = detail.company;
      cards = detail.cards;
    }
  }

  const jidLocal = chat.jid.split("@")[0] ?? "";
  const suggestedContacts = await findDuplicateContacts(db, actor, orgId, {
    whatsappJid: chat.jid,
    phone: jidLocal.length >= 6 ? jidLocal : null,
    excludeId: contact?.id,
  });

  return {
    chat: {
      id: chat.id,
      accountId: chat.accountId,
      jid: chat.jid,
      name: chat.name,
      crmContactId: chat.crmContactId ?? null,
    },
    contact,
    company,
    cards,
    suggestedContacts,
  };
}
