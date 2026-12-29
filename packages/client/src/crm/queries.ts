import type { QueryClient } from "@tanstack/react-query";
import { useApiQuery, useFormChange } from "../api/api-hooks";
import type {
  CreateCrmCompanyInput,
  CreateCrmContactInput,
  CrmDedupeMode,
  UpdateCrmCompanyInput,
  UpdateCrmContactInput,
} from "./types";

export const crmKeys = {
  all: (orgId: string) => ["org", orgId, "crm"] as const,
  companies: (orgId: string, query?: Record<string, unknown>) =>
    ["org", orgId, "crm", "companies", query ?? {}] as const,
  company: (orgId: string, companyId: string) => ["org", orgId, "crm", "company", companyId] as const,
  contacts: (orgId: string, query?: Record<string, unknown>) => ["org", orgId, "crm", "contacts", query ?? {}] as const,
  contact: (orgId: string, contactId: string) => ["org", orgId, "crm", "contact", contactId] as const,
  whatsapp: (orgId: string, chatId: string) => ["org", orgId, "crm", "whatsapp", chatId] as const,
};

export function applyCrmEvent(qc: QueryClient, orgId: string, event: { type: string }) {
  if (event.type !== "crm.changed") return false;
  void qc.invalidateQueries({ queryKey: crmKeys.all(orgId) });
  return true;
}

export function useCrmCompanies(
  orgId: string,
  query: { q?: string; archived?: boolean; limit?: number; offset?: number } = {},
  enabled = true,
) {
  return useApiQuery(crmKeys.companies(orgId, query), (api) => api.crm.listCompanies(orgId, query), {
    enabled,
    staleTime: 15_000,
  });
}

export function useCrmCompany(orgId: string, companyId: string | null | undefined) {
  return useApiQuery(crmKeys.company(orgId, companyId ?? ""), (api) => api.crm.company(orgId, companyId ?? ""), {
    enabled: Boolean(companyId),
    staleTime: 15_000,
  });
}

export function useCreateCrmCompany(orgId: string) {
  return useFormChange(
    (api, input: CreateCrmCompanyInput) => api.crm.createCompany(orgId, input),
    (qc) => {
      void qc.invalidateQueries({ queryKey: crmKeys.all(orgId) });
    },
  );
}

export function useUpdateCrmCompany(orgId: string) {
  return useFormChange(
    (api, { companyId, ...patch }: { companyId: string } & UpdateCrmCompanyInput) =>
      api.crm.updateCompany(orgId, companyId, patch),
    (qc) => {
      void qc.invalidateQueries({ queryKey: crmKeys.all(orgId) });
    },
  );
}

export function useDeleteCrmCompany(orgId: string) {
  return useFormChange(
    (api, companyId: string) => api.crm.removeCompany(orgId, companyId),
    (qc) => {
      void qc.invalidateQueries({ queryKey: crmKeys.all(orgId) });
    },
  );
}

export function useCrmContacts(
  orgId: string,
  query: {
    q?: string;
    companyId?: string;
    tag?: string;
    ownerUserId?: string;
    archived?: boolean;
    limit?: number;
    offset?: number;
  } = {},
  enabled = true,
) {
  return useApiQuery(crmKeys.contacts(orgId, query), (api) => api.crm.listContacts(orgId, query), {
    enabled,
    staleTime: 15_000,
  });
}

export function useCrmContact(orgId: string, contactId: string | null | undefined) {
  return useApiQuery(crmKeys.contact(orgId, contactId ?? ""), (api) => api.crm.contact(orgId, contactId ?? ""), {
    enabled: Boolean(contactId),
    staleTime: 15_000,
  });
}

export function useCreateCrmContact(orgId: string) {
  return useFormChange(
    (api, input: CreateCrmContactInput) => api.crm.createContact(orgId, input),
    (qc) => {
      void qc.invalidateQueries({ queryKey: crmKeys.all(orgId) });
    },
  );
}

export function useUpdateCrmContact(orgId: string) {
  return useFormChange(
    (api, { contactId, ...patch }: { contactId: string } & UpdateCrmContactInput) =>
      api.crm.updateContact(orgId, contactId, patch),
    (qc) => {
      void qc.invalidateQueries({ queryKey: crmKeys.all(orgId) });
      void qc.invalidateQueries({ queryKey: ["org", orgId, "kanban"] });
    },
  );
}

export function useDeleteCrmContact(orgId: string) {
  return useFormChange(
    (api, contactId: string) => api.crm.removeContact(orgId, contactId),
    (qc) => {
      void qc.invalidateQueries({ queryKey: crmKeys.all(orgId) });
    },
  );
}

export function useMergeCrmContacts(orgId: string) {
  return useFormChange(
    (api, { contactId, targetId }: { contactId: string; targetId: string }) =>
      api.crm.mergeContact(orgId, contactId, targetId),
    (qc) => {
      void qc.invalidateQueries({ queryKey: crmKeys.all(orgId) });
      void qc.invalidateQueries({ queryKey: ["org", orgId, "kanban"] });
    },
  );
}

export function useImportCrmContactsCsv(orgId: string) {
  return useFormChange(
    (api, input: { csv: string; dedupe?: CrmDedupeMode }) => api.crm.importContactsCsv(orgId, input),
    (qc) => {
      void qc.invalidateQueries({ queryKey: crmKeys.all(orgId) });
    },
  );
}

export function useWhatsAppCrm(orgId: string, chatId: string | null | undefined) {
  return useApiQuery(crmKeys.whatsapp(orgId, chatId ?? ""), (api) => api.crm.whatsappContext(orgId, chatId ?? ""), {
    enabled: Boolean(chatId),
    staleTime: 10_000,
  });
}

export function useLinkWhatsAppContact(orgId: string) {
  return useFormChange(
    (api, { chatId, contactId }: { chatId: string; contactId: string | null }) =>
      api.crm.linkWhatsApp(orgId, chatId, contactId),
    (qc, _res, { chatId }) => {
      void qc.invalidateQueries({ queryKey: crmKeys.whatsapp(orgId, chatId) });
      void qc.invalidateQueries({ queryKey: crmKeys.all(orgId) });
    },
  );
}
