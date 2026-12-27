import type { QueryClient } from "@tanstack/react-query";
import { useApiMutation, useApiQuery } from "../api/api-hooks";
import type { ApiClient } from "../api/client";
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

/** Refreshes only the linked WhatsApp chat, affected contact detail(s), and contact lists. */
export function invalidateCrmWhatsAppLink(
  qc: QueryClient,
  orgId: string,
  chatId: string,
  contactIds: readonly (string | null | undefined)[],
) {
  const tasks: Promise<void>[] = [
    qc.invalidateQueries({ queryKey: crmKeys.whatsapp(orgId, chatId) }),
    qc.invalidateQueries({ queryKey: ["org", orgId, "crm", "contacts"] }),
  ];
  const seen = new Set<string>();
  for (const id of contactIds) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    tasks.push(qc.invalidateQueries({ queryKey: crmKeys.contact(orgId, id) }));
  }
  return Promise.all(tasks);
}

export function useCreateCrmCompany(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: (input: CreateCrmCompanyInput) => api.crm.createCompany(orgId, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["org", orgId, "crm", "companies"] });
    },
  }));
}

export function useUpdateCrmCompany(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: ({ companyId, ...patch }: { companyId: string } & UpdateCrmCompanyInput) =>
      api.crm.updateCompany(orgId, companyId, patch),
    onSuccess: (_res, { companyId, name }) => {
      const tasks = [
        qc.invalidateQueries({ queryKey: crmKeys.company(orgId, companyId) }),
        qc.invalidateQueries({ queryKey: ["org", orgId, "crm", "companies"] }),
      ];
      if (name !== undefined) {
        tasks.push(
          qc.invalidateQueries({ queryKey: ["org", orgId, "crm", "contacts"] }),
          qc.invalidateQueries({ queryKey: ["org", orgId, "crm", "contact"] }),
          qc.invalidateQueries({ queryKey: ["org", orgId, "crm", "whatsapp"] }),
        );
      }
      void Promise.all(tasks);
    },
  }));
}

export function useDeleteCrmCompany(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: (companyId: string) => api.crm.removeCompany(orgId, companyId),
    onSuccess: (_res, companyId) => {
      qc.removeQueries({ queryKey: crmKeys.company(orgId, companyId) });
      void Promise.all([
        qc.invalidateQueries({ queryKey: ["org", orgId, "crm", "companies"] }),
        qc.invalidateQueries({ queryKey: ["org", orgId, "crm", "contacts"] }),
        qc.invalidateQueries({ queryKey: ["org", orgId, "crm", "contact"] }),
        qc.invalidateQueries({ queryKey: ["org", orgId, "crm", "whatsapp"] }),
      ]);
    },
  }));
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
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: (input: CreateCrmContactInput) => api.crm.createContact(orgId, input),
    onSuccess: (_res, input) => {
      const tasks = [qc.invalidateQueries({ queryKey: ["org", orgId, "crm", "contacts"] })];
      if (input.companyId) {
        tasks.push(
          qc.invalidateQueries({ queryKey: crmKeys.company(orgId, input.companyId) }),
          qc.invalidateQueries({ queryKey: ["org", orgId, "crm", "companies"] }),
        );
      }
      if (input.whatsappJid || input.phone) {
        tasks.push(qc.invalidateQueries({ queryKey: ["org", orgId, "crm", "whatsapp"] }));
      }
      void Promise.all(tasks);
    },
  }));
}

export function useUpdateCrmContact(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: ({ contactId, ...patch }: { contactId: string } & UpdateCrmContactInput) =>
      api.crm.updateContact(orgId, contactId, patch),
    onSuccess: (_res, { contactId, companyId }) => {
      const tasks = [
        qc.invalidateQueries({ queryKey: crmKeys.contact(orgId, contactId) }),
        qc.invalidateQueries({ queryKey: ["org", orgId, "crm", "contacts"] }),
        qc.invalidateQueries({ queryKey: ["org", orgId, "crm", "whatsapp"] }),
        qc.invalidateQueries({ queryKey: ["org", orgId, "kanban", "board"] }),
        qc.invalidateQueries({ queryKey: ["org", orgId, "kanban", "search"] }),
      ];
      if (companyId !== undefined) {
        tasks.push(
          qc.invalidateQueries({ queryKey: ["org", orgId, "crm", "companies"] }),
          qc.invalidateQueries({ queryKey: ["org", orgId, "crm", "company"] }),
        );
      }
      void Promise.all(tasks);
    },
  }));
}

export function useDeleteCrmContact(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: (contactId: string) => api.crm.removeContact(orgId, contactId),
    onSuccess: (_res, contactId) => {
      qc.removeQueries({ queryKey: crmKeys.contact(orgId, contactId) });
      void Promise.all([
        qc.invalidateQueries({ queryKey: ["org", orgId, "crm", "contacts"] }),
        qc.invalidateQueries({ queryKey: ["org", orgId, "crm", "companies"] }),
        qc.invalidateQueries({ queryKey: ["org", orgId, "crm", "whatsapp"] }),
        qc.invalidateQueries({ queryKey: ["org", orgId, "kanban", "board"] }),
        qc.invalidateQueries({ queryKey: ["org", orgId, "kanban", "search"] }),
      ]);
    },
  }));
}

export function useMergeCrmContacts(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: ({ contactId, targetId }: { contactId: string; targetId: string }) =>
      api.crm.mergeContact(orgId, contactId, targetId),
    onSuccess: (_res, { contactId, targetId }) => {
      qc.removeQueries({ queryKey: crmKeys.contact(orgId, contactId) });
      void Promise.all([
        qc.invalidateQueries({ queryKey: crmKeys.contact(orgId, targetId) }),
        qc.invalidateQueries({ queryKey: ["org", orgId, "crm", "contacts"] }),
        qc.invalidateQueries({ queryKey: ["org", orgId, "crm", "companies"] }),
        qc.invalidateQueries({ queryKey: ["org", orgId, "crm", "whatsapp"] }),
        qc.invalidateQueries({ queryKey: ["org", orgId, "kanban", "board"] }),
        qc.invalidateQueries({ queryKey: ["org", orgId, "kanban", "search"] }),
      ]);
    },
  }));
}

export function useImportCrmContactsCsv(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: (input: { csv: string; dedupe?: CrmDedupeMode }) => api.crm.importContactsCsv(orgId, input),
    onSuccess: () => {
      void Promise.all([
        qc.invalidateQueries({ queryKey: ["org", orgId, "crm", "contacts"] }),
        qc.invalidateQueries({ queryKey: ["org", orgId, "crm", "contact"] }),
        qc.invalidateQueries({ queryKey: ["org", orgId, "crm", "companies"] }),
        qc.invalidateQueries({ queryKey: ["org", orgId, "crm", "whatsapp"] }),
      ]);
    },
  }));
}

export function useWhatsAppCrm(orgId: string, chatId: string | null | undefined) {
  return useApiQuery(crmKeys.whatsapp(orgId, chatId ?? ""), (api) => api.crm.whatsappContext(orgId, chatId ?? ""), {
    enabled: Boolean(chatId),
    staleTime: 10_000,
  });
}

export function useLinkWhatsAppContact(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: ({ chatId, contactId }: { chatId: string; contactId: string | null }) =>
      api.crm.linkWhatsApp(orgId, chatId, contactId),
    onSuccess: (_res, { chatId, contactId }) => {
      const prevContactId = qc.getQueryData<{ contact?: { id: string } | null }>(crmKeys.whatsapp(orgId, chatId))
        ?.contact?.id;
      void invalidateCrmWhatsAppLink(qc, orgId, chatId, [prevContactId, contactId]);
    },
  }));
}
