import { sql } from "drizzle-orm";
import { index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { users } from "./auth";
import { organizations } from "./tenancy";

/**
 * Internal CRM companies and contacts (docs/adr/doug-0088-flexible-crm-boards.md): tenant-owned entities linked to
 * Kanban/CRM boards, cards and WhatsApp conversations. Created by `EXTRA_COLUMNS` (`packages/db/src/client.ts`),
 * outside the numbered migrations, as every table of this instance's own features.
 */

export const crmCompanies = pgTable(
  "crm_companies",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text().notNull(),
    domain: text(),
    segment: text(),
    notes: text().notNull().default(""),
    values: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    ownerUserId: text().references(() => users.id, { onDelete: "set null" }),
    archivedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("crm_companies_org").on(t.orgId, t.updatedAt), index("crm_companies_domain").on(t.orgId, t.domain)],
);

export const crmContacts = pgTable(
  "crm_contacts",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    companyId: uuid().references(() => crmCompanies.id, { onDelete: "set null" }),
    name: text().notNull(),
    email: text(),
    phone: text(),
    whatsappJid: text(),
    role: text(),
    source: text(),
    tags: text().array().notNull().default(sql`'{}'::text[]`),
    values: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    ownerUserId: text().references(() => users.id, { onDelete: "set null" }),
    archivedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("crm_contacts_org").on(t.orgId, t.updatedAt),
    index("crm_contacts_company").on(t.orgId, t.companyId),
    index("crm_contacts_phone").on(t.orgId, t.phone),
    index("crm_contacts_whatsapp_jid").on(t.orgId, t.whatsappJid),
    index("crm_contacts_org_phone10_idx")
      .on(t.orgId, sql`right(regexp_replace(${t.phone}, '\\D', '', 'g'), 10)`)
      .where(sql`${t.phone} IS NOT NULL AND ${t.archivedAt} IS NULL`),
    index("crm_contacts_org_whatsapp_jid_lower_idx")
      .on(t.orgId, sql`lower(${t.whatsappJid})`)
      .where(sql`${t.whatsappJid} IS NOT NULL AND ${t.archivedAt} IS NULL`),
  ],
);
