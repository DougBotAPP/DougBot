import {
  type CrmActor,
  type CrmDeps,
  createCrmCompany,
  createCrmContact,
  deleteCrmCompany,
  deleteCrmContact,
  exportCrmContactsCsv,
  findDuplicateContacts,
  getCrmCompany,
  getCrmContact,
  getWhatsAppChatCrm,
  importCrmContactsCsv,
  linkWhatsAppChatToContact,
  listCrmCompanies,
  listCrmContacts,
  mergeCrmContacts,
  updateCrmCompany,
  updateCrmContact,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { type AppDeps, errors, OrgParams, objectBody, organizationRoutes, returns, scalar } from "./context";

/** Internal CRM routes: companies, contacts, merge, CSV import/export, and WhatsApp links (`docs/adr/doug-0088-flexible-crm-boards.md`). */
const tags = ["CRM"];

const id = (name: string) => z.uuid().openapi({ param: { name, in: "path" } });
const CompanyParams = OrgParams.extend({ companyId: id("companyId") });
const ContactParams = OrgParams.extend({ contactId: id("contactId") });
const ChatParams = OrgParams.extend({ chatId: id("chatId") });

const CrmCompany = z
  .object({
    id: scalar.text,
    name: scalar.text,
    domain: scalar.nullableText,
    segment: scalar.nullableText,
    notes: scalar.text,
    values: z.record(scalar.text, z.unknown()),
    ownerUserId: scalar.nullableText,
    archivedAt: scalar.nullableText,
    contactCount: scalar.integer,
    cardCount: scalar.integer,
    createdAt: scalar.text,
    updatedAt: scalar.text,
  })
  .openapi("CrmCompany");

const CrmContact = z
  .object({
    id: scalar.text,
    companyId: scalar.nullableText,
    companyName: scalar.nullableText,
    name: scalar.text,
    email: scalar.nullableText,
    phone: scalar.nullableText,
    whatsappJid: scalar.nullableText,
    role: scalar.nullableText,
    source: scalar.nullableText,
    tags: z.array(scalar.text),
    values: z.record(scalar.text, z.unknown()),
    ownerUserId: scalar.nullableText,
    archivedAt: scalar.nullableText,
    cardCount: scalar.integer,
    createdAt: scalar.text,
    updatedAt: scalar.text,
  })
  .openapi("CrmContact");

const CrmLinkedCard = z.object({
  id: scalar.text,
  boardId: scalar.text,
  boardName: scalar.text,
  listId: scalar.text,
  listName: scalar.text,
  title: scalar.text,
  done: scalar.boolean,
  archivedAt: scalar.nullableText,
  values: z.record(scalar.text, z.unknown()),
  updatedAt: scalar.text,
});

const CrmLinkedWhatsAppChat = z.object({
  id: scalar.text,
  accountId: scalar.text,
  accountLabel: scalar.text,
  jid: scalar.text,
  name: scalar.text,
  lastAt: scalar.nullableText,
  lastText: scalar.text,
});

const CrmTimelineItem = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("card_activity"),
    id: scalar.text,
    at: scalar.text,
    boardId: scalar.text,
    boardName: scalar.text,
    cardId: scalar.text,
    cardTitle: scalar.text,
    actorType: z.enum(["person", "agent", "system"]),
    actorId: scalar.text,
    activityKind: scalar.text,
    diff: z.record(scalar.text, z.unknown()),
  }),
  z.object({
    kind: z.literal("whatsapp_chat"),
    id: scalar.text,
    at: scalar.text,
    chatId: scalar.text,
    accountId: scalar.text,
    accountLabel: scalar.text,
    jid: scalar.text,
    name: scalar.text,
    lastText: scalar.text,
  }),
]);

const CrmCompanyDetail = CrmCompany.extend({
  contacts: z.array(CrmContact),
  cards: z.array(CrmLinkedCard),
}).openapi("CrmCompanyDetail");

const CrmContactDetail = CrmContact.extend({
  company: CrmCompany.nullable(),
  cards: z.array(CrmLinkedCard),
  whatsappChats: z.array(CrmLinkedWhatsAppChat),
  timeline: z.array(CrmTimelineItem),
}).openapi("CrmContactDetail");

const CrmWhatsAppContext = z
  .object({
    chat: z.object({
      id: scalar.text,
      accountId: scalar.text,
      jid: scalar.text,
      name: scalar.text,
      crmContactId: scalar.nullableText,
    }),
    contact: CrmContact.nullable(),
    company: CrmCompany.nullable(),
    cards: z.array(CrmLinkedCard),
    suggestedContacts: z.array(CrmContact),
  })
  .openapi("CrmWhatsAppContext");

const DedupeMode = z.enum(["merge", "error", "allow"]);
const boolQuery = z
  .enum(["true", "false"])
  .transform((v) => v === "true")
  .optional();

export function crmRoutes(deps: AppDeps) {
  const { app, workspace } = organizationRoutes(deps, tags);
  const { db } = deps;
  const cd: CrmDeps = { db, pubsub: deps.adapters.pubsub };
  const me = (userId: string): CrmActor => ({ type: "person", userId });

  // ── Companies ────────────────────────────────────────────────────────────────────────

  workspace.get(
    "/crm/companies",
    {
      summary: "List CRM companies",
      query: z.object({
        q: z.string().max(200).optional(),
        archived: boolQuery,
        limit: z.coerce.number().int().min(1).max(200).optional(),
        offset: z.coerce.number().int().min(0).optional(),
      }),
      responses: returns.object({ companies: z.array(CrmCompany), total: scalar.integer, hasMore: scalar.boolean }),
    },
    async (c, { orgId }, userId) => c.json(await listCrmCompanies(db, me(userId), orgId, c.req.valid("query")), 200),
  );

  workspace.post(
    "/crm/companies",
    {
      summary: "Create a CRM company",
      body: objectBody({
        name: z.string().min(1).max(300),
        domain: z.string().max(200).nullable().optional(),
        segment: z.string().max(200).nullable().optional(),
        notes: z.string().max(40000).optional(),
        values: z.record(scalar.text, z.unknown()).optional(),
        ownerUserId: z.string().max(120).nullable().optional(),
      }),
      responses: returns.created(CrmCompany),
    },
    async (c, { orgId }, userId) => c.json(await createCrmCompany(cd, me(userId), orgId, c.req.valid("json")), 201),
  );

  workspace.get(
    "/crm/companies/{companyId}",
    {
      summary: "Read a CRM company with linked contacts and visible cards",
      params: CompanyParams,
      responses: returns.ok(CrmCompanyDetail),
    },
    async (c, { orgId, companyId }, userId) => c.json(await getCrmCompany(db, me(userId), orgId, companyId), 200),
  );

  workspace.patch(
    "/crm/companies/{companyId}",
    {
      summary: "Update or archive a CRM company",
      params: CompanyParams,
      body: objectBody({
        name: z.string().min(1).max(300).optional(),
        domain: z.string().max(200).nullable().optional(),
        segment: z.string().max(200).nullable().optional(),
        notes: z.string().max(40000).optional(),
        values: z.record(scalar.text, z.unknown()).optional(),
        ownerUserId: z.string().max(120).nullable().optional(),
        archived: scalar.optionalBoolean,
      }),
      responses: returns.ok(CrmCompany),
    },
    async (c, { orgId, companyId }, userId) =>
      c.json(await updateCrmCompany(cd, me(userId), orgId, companyId, c.req.valid("json")), 200),
  );

  workspace.delete(
    "/crm/companies/{companyId}",
    {
      summary: "Delete a CRM company",
      params: CompanyParams,
      responses: returns.done,
    },
    async (c, { orgId, companyId }, userId) => {
      await deleteCrmCompany(cd, me(userId), orgId, companyId);
      return c.body(null, 204);
    },
  );

  // ── Contacts ─────────────────────────────────────────────────────────────────────────

  workspace.get(
    "/crm/contacts",
    {
      summary: "List CRM contacts",
      query: z.object({
        q: z.string().max(200).optional(),
        companyId: scalar.optionalUuid,
        tag: z.string().max(80).optional(),
        ownerUserId: z.string().max(120).optional(),
        archived: boolQuery,
        limit: z.coerce.number().int().min(1).max(200).optional(),
        offset: z.coerce.number().int().min(0).optional(),
      }),
      responses: returns.object({ contacts: z.array(CrmContact), total: scalar.integer, hasMore: scalar.boolean }),
    },
    async (c, { orgId }, userId) => c.json(await listCrmContacts(db, me(userId), orgId, c.req.valid("query")), 200),
  );

  workspace.get(
    "/crm/contacts/duplicates",
    {
      summary: "Check for duplicate contacts by email, phone or WhatsApp JID",
      query: z.object({
        email: z.string().max(254).optional(),
        phone: z.string().max(64).optional(),
        whatsappJid: z.string().max(160).optional(),
        excludeId: scalar.optionalUuid,
      }),
      responses: returns.object({ contacts: z.array(CrmContact) }),
    },
    async (c, { orgId }, userId) => {
      const contacts = await findDuplicateContacts(db, me(userId), orgId, c.req.valid("query"));
      return c.json({ contacts }, 200);
    },
  );

  workspace.get(
    "/crm/contacts/export.csv",
    {
      summary: "Export CRM contacts as CSV",
      query: z.object({ archived: boolQuery }),
      responses: {
        200: {
          description: "CSV export",
          content: { "text/csv": { schema: scalar.text } },
        },
        ...errors,
      },
    },
    async (c, { orgId }, userId) => {
      const { filename, csv } = await exportCrmContactsCsv(db, me(userId), orgId, c.req.valid("query"));
      c.header("Content-Type", "text/csv; charset=utf-8");
      c.header("Content-Disposition", `attachment; filename="${filename}"`);
      return c.body(csv, 200);
    },
  );

  workspace.post(
    "/crm/contacts/import-csv",
    {
      summary: "Import CRM contacts from CSV",
      body: objectBody({ csv: z.string().min(1).max(2_000_000), dedupe: DedupeMode.optional() }),
      responses: returns.object({
        created: scalar.integer,
        merged: scalar.integer,
        skipped: scalar.integer,
        errors: z.array(z.object({ row: scalar.integer, message: scalar.text })),
      }),
    },
    async (c, { orgId }, userId) => c.json(await importCrmContactsCsv(cd, me(userId), orgId, c.req.valid("json")), 200),
  );

  workspace.post(
    "/crm/contacts",
    {
      summary: "Create a CRM contact",
      body: objectBody({
        name: z.string().min(1).max(300),
        companyId: z.uuid().nullable().optional(),
        email: z.string().max(254).nullable().optional(),
        phone: z.string().max(64).nullable().optional(),
        whatsappJid: z.string().max(160).nullable().optional(),
        role: z.string().max(200).nullable().optional(),
        source: z.string().max(200).nullable().optional(),
        tags: z.array(z.string().max(80)).max(30).optional(),
        values: z.record(scalar.text, z.unknown()).optional(),
        ownerUserId: z.string().max(120).nullable().optional(),
        dedupe: DedupeMode.optional(),
      }),
      responses: returns.created(CrmContact.extend({ merged: scalar.optionalBoolean })),
    },
    async (c, { orgId }, userId) => c.json(await createCrmContact(cd, me(userId), orgId, c.req.valid("json")), 201),
  );

  workspace.get(
    "/crm/contacts/{contactId}",
    {
      summary: "Read a CRM contact with unified timeline (visible board cards, activity, WhatsApp chats)",
      params: ContactParams,
      responses: returns.ok(CrmContactDetail),
    },
    async (c, { orgId, contactId }, userId) => c.json(await getCrmContact(db, me(userId), orgId, contactId), 200),
  );

  workspace.patch(
    "/crm/contacts/{contactId}",
    {
      summary: "Update or archive a CRM contact",
      params: ContactParams,
      body: objectBody({
        name: z.string().min(1).max(300).optional(),
        companyId: z.uuid().nullable().optional(),
        email: z.string().max(254).nullable().optional(),
        phone: z.string().max(64).nullable().optional(),
        whatsappJid: z.string().max(160).nullable().optional(),
        role: z.string().max(200).nullable().optional(),
        source: z.string().max(200).nullable().optional(),
        tags: z.array(z.string().max(80)).max(30).optional(),
        values: z.record(scalar.text, z.unknown()).optional(),
        ownerUserId: z.string().max(120).nullable().optional(),
        archived: scalar.optionalBoolean,
      }),
      responses: returns.ok(CrmContact),
    },
    async (c, { orgId, contactId }, userId) =>
      c.json(await updateCrmContact(cd, me(userId), orgId, contactId, c.req.valid("json")), 200),
  );

  workspace.post(
    "/crm/contacts/{contactId}/merge",
    {
      summary: "Merge this contact into targetId, repointing cards and WhatsApp conversations",
      params: ContactParams,
      body: objectBody({ targetId: scalar.uuid }),
      responses: returns.ok(CrmContact),
    },
    async (c, { orgId, contactId }, userId) => {
      const { targetId } = c.req.valid("json");
      return c.json(await mergeCrmContacts(cd, me(userId), orgId, contactId, targetId), 200);
    },
  );

  workspace.delete(
    "/crm/contacts/{contactId}",
    {
      summary: "Delete a CRM contact",
      params: ContactParams,
      responses: returns.done,
    },
    async (c, { orgId, contactId }, userId) => {
      await deleteCrmContact(cd, me(userId), orgId, contactId);
      return c.body(null, 204);
    },
  );

  // ── WhatsApp CRM context ─────────────────────────────────────────────────────────────

  workspace.get(
    "/crm/whatsapp-chats/{chatId}",
    {
      summary: "Read CRM context, linked cards and suggested contacts for a WhatsApp chat",
      params: ChatParams,
      responses: returns.ok(CrmWhatsAppContext),
    },
    async (c, { orgId, chatId }, userId) => c.json(await getWhatsAppChatCrm(db, me(userId), orgId, chatId), 200),
  );

  workspace.patch(
    "/crm/whatsapp-chats/{chatId}",
    {
      summary: "Link or unlink a WhatsApp conversation to a CRM contact",
      params: ChatParams,
      body: objectBody({ contactId: scalar.nullableUuid }),
      responses: returns.ok(CrmWhatsAppContext),
    },
    async (c, { orgId, chatId }, userId) =>
      c.json(await linkWhatsAppChatToContact(cd, me(userId), orgId, chatId, c.req.valid("json").contactId), 200),
  );

  return app;
}
