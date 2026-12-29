import { enc, type FileRequester, type Requester } from "../api/http";
import type {
  CreateCrmCompanyInput,
  CreateCrmContactInput,
  CrmCompany,
  CrmCompanyDetail,
  CrmContact,
  CrmContactDetail,
  CrmDedupeMode,
  CrmWhatsAppContext,
  UpdateCrmCompanyInput,
  UpdateCrmContactInput,
} from "./types";

/** Internal CRM API (`/api/app/organizations/{orgId}/crm…`). */
export interface CrmApi {
  listCompanies(
    orgId: string,
    query?: { q?: string; archived?: boolean; limit?: number; offset?: number },
  ): Promise<{ companies: CrmCompany[]; total: number; hasMore: boolean }>;
  company(orgId: string, companyId: string): Promise<CrmCompanyDetail>;
  createCompany(orgId: string, input: CreateCrmCompanyInput): Promise<CrmCompany>;
  updateCompany(orgId: string, companyId: string, patch: UpdateCrmCompanyInput): Promise<CrmCompany>;
  removeCompany(orgId: string, companyId: string): Promise<void>;

  listContacts(
    orgId: string,
    query?: {
      q?: string;
      companyId?: string;
      tag?: string;
      ownerUserId?: string;
      archived?: boolean;
      limit?: number;
      offset?: number;
    },
  ): Promise<{ contacts: CrmContact[]; total: number; hasMore: boolean }>;
  duplicates(
    orgId: string,
    query: { email?: string; phone?: string; whatsappJid?: string; excludeId?: string },
  ): Promise<{ contacts: CrmContact[] }>;
  contact(orgId: string, contactId: string): Promise<CrmContactDetail>;
  createContact(orgId: string, input: CreateCrmContactInput): Promise<CrmContact & { merged?: boolean }>;
  updateContact(orgId: string, contactId: string, patch: UpdateCrmContactInput): Promise<CrmContact>;
  removeContact(orgId: string, contactId: string): Promise<void>;
  mergeContact(orgId: string, contactId: string, targetId: string): Promise<CrmContact>;
  exportContactsCsv(orgId: string, options?: { archived?: boolean }): Promise<string>;
  importContactsCsv(
    orgId: string,
    input: { csv: string; dedupe?: CrmDedupeMode },
  ): Promise<{ created: number; merged: number; skipped: number; errors: { row: number; message: string }[] }>;

  whatsappContext(orgId: string, chatId: string): Promise<CrmWhatsAppContext>;
  linkWhatsApp(orgId: string, chatId: string, contactId: string | null): Promise<CrmWhatsAppContext>;
}

const org = (orgId: string) => `/api/app/organizations/${enc(orgId)}/crm`;

export function createCrmApi(request: Requester, files?: Pick<FileRequester, "text">): CrmApi {
  return {
    listCompanies: (orgId, { q, archived, limit, offset } = {}) =>
      request(`${org(orgId)}/companies`, { query: { q, archived: archived?.toString(), limit, offset } }),
    company: (orgId, companyId) => request(`${org(orgId)}/companies/${enc(companyId)}`),
    createCompany: (orgId, input) => request(`${org(orgId)}/companies`, { json: input }),
    updateCompany: (orgId, companyId, patch) =>
      request(`${org(orgId)}/companies/${enc(companyId)}`, { method: "PATCH", json: patch }),
    removeCompany: (orgId, companyId) => request(`${org(orgId)}/companies/${enc(companyId)}`, { method: "DELETE" }),

    listContacts: (orgId, { q, companyId, tag, ownerUserId, archived, limit, offset } = {}) =>
      request(`${org(orgId)}/contacts`, {
        query: { q, companyId, tag, ownerUserId, archived: archived?.toString(), limit, offset },
      }),
    duplicates: (orgId, query) => request(`${org(orgId)}/contacts/duplicates`, { query }),
    contact: (orgId, contactId) => request(`${org(orgId)}/contacts/${enc(contactId)}`),
    createContact: (orgId, input) => request(`${org(orgId)}/contacts`, { json: input }),
    updateContact: (orgId, contactId, patch) =>
      request(`${org(orgId)}/contacts/${enc(contactId)}`, { method: "PATCH", json: patch }),
    removeContact: (orgId, contactId) => request(`${org(orgId)}/contacts/${enc(contactId)}`, { method: "DELETE" }),
    mergeContact: (orgId, contactId, targetId) =>
      request(`${org(orgId)}/contacts/${enc(contactId)}/merge`, { json: { targetId } }),
    exportContactsCsv: (orgId, options) => {
      if (!files) throw new Error("CSV export requires HTTP file requester");
      return files.text(`${org(orgId)}/contacts/export.csv`, { archived: options?.archived?.toString() });
    },
    importContactsCsv: (orgId, input) => request(`${org(orgId)}/contacts/import-csv`, { json: input }),

    whatsappContext: (orgId, chatId) => request(`${org(orgId)}/whatsapp-chats/${enc(chatId)}`),
    linkWhatsApp: (orgId, chatId, contactId) =>
      request(`${org(orgId)}/whatsapp-chats/${enc(chatId)}`, {
        method: "PATCH",
        json: { contactId },
      }),
  };
}
