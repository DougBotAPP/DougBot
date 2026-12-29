import { runPerson } from "./authority";
import {
  type CrmActor,
  type CrmDedupeMode,
  type CrmDeps,
  createCrmCompany,
  createCrmContact,
  linkWhatsAppChatToContact,
  listCrmCompanies,
  listCrmContacts,
  updateCrmCompany,
  updateCrmContact,
} from "./crm";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "./errors";
import { stepOutcomeOf } from "./step-outcome";
import type { ToolDefinition, ToolOutput, ToolSource } from "./tools/types";
import { untrustedBlock } from "./untrusted";

/**
 * Agent tools for internal CRM contacts, companies, and WhatsApp links
 * (`docs/adr/doug-0088-flexible-crm-boards.md`).
 * All external contact/company/WhatsApp text returned to agents is wrapped inside `untrustedBlock`.
 * No hard-delete tools are exposed to agents.
 */

const str = (v: unknown) => (typeof v === "string" ? v : "");
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const refusal = (content: string): ToolOutput => ({ content, isError: true });
const explained = (error: unknown) =>
  error instanceof ValidationError ||
  error instanceof ForbiddenError ||
  error instanceof NotFoundError ||
  error instanceof ConflictError;
const guard = async (run: () => Promise<ToolOutput>): Promise<ToolOutput> => {
  try {
    return await run();
  } catch (error) {
    if (explained(error)) return refusal(`Not done: ${(error as Error).message}`);
    throw error;
  }
};

async function actorFor(ctx: { db: CrmDeps["db"]; orgId: string; agentId: string; runId?: string }): Promise<CrmActor> {
  const onBehalfOfUserId = ctx.runId ? await runPerson(ctx.db, ctx.orgId, ctx.runId).catch(() => null) : null;
  return { type: "agent", agentId: ctx.agentId, onBehalfOfUserId };
}

const withDb = (deps: Omit<CrmDeps, "db">, ctx: { db: CrmDeps["db"] }): CrmDeps => ({ ...deps, db: ctx.db });

type Input = Record<string, unknown>;
const nullable = (v: unknown) => (typeof v === "string" || v === null ? v : undefined);
function common(input: Input) {
  return {
    name: typeof input.name === "string" ? input.name : undefined,
    ownerUserId: nullable(input.owner_user_id),
    archived: typeof input.archived === "boolean" ? input.archived : undefined,
    values:
      input.values && typeof input.values === "object" && !Array.isArray(input.values)
        ? (input.values as Record<string, unknown>)
        : undefined,
  };
}

function search(input: Input) {
  return {
    q: str(input.q),
    archived: typeof input.archived === "boolean" ? input.archived : undefined,
    limit: typeof input.limit === "number" ? input.limit : undefined,
    offset: typeof input.offset === "number" ? input.offset : undefined,
  };
}

function results(kind: string, res: { total: number; hasMore: boolean }, lines: string[]): ToolOutput {
  const outcome = stepOutcomeOf("results_found", lines.length);
  if (!lines.length) return { content: `No matching CRM ${kind} found.`, data: { total: 0, outcome } };
  return {
    content: `Found ${res.total} CRM ${kind} (showing ${lines.length}):\n${untrustedBlock("crm", lines.join("\n"), 8000)}`,
    data: { total: res.total, hasMore: res.hasMore, outcome },
  };
}

export function createCrmToolSource(deps: Omit<CrmDeps, "db">): ToolSource {
  const searchContacts: ToolDefinition = {
    name: "crm_search_contacts",
    description: "Search CRM contacts in this workspace by name, email, phone, WhatsApp JID, company, tag, or owner.",
    scope: "",
    inputSchema: {
      type: "object",
      properties: {
        q: { type: "string" },
        company_id: { type: "string" },
        tag: { type: "string" },
        owner_user_id: { type: "string" },
        archived: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        offset: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
    describe: (input) => ({ title: input.q ? `Search contacts for ${str(input.q)}` : "Search CRM contacts" }),
    execute: (input, ctx) =>
      guard(async () => {
        const res = await listCrmContacts(ctx.db, await actorFor(ctx), ctx.orgId, {
          ...search(input),
          companyId: str(input.company_id),
          tag: str(input.tag),
          ownerUserId: str(input.owner_user_id),
        });
        const lines = res.contacts.map((c) => {
          const bits = [
            c.companyName ? `company: ${c.companyName}` : "",
            c.email ? `email: ${c.email}` : "",
            c.phone ? `phone: ${c.phone}` : "",
            c.whatsappJid ? `wa: ${c.whatsappJid}` : "",
            c.role ? `role: ${c.role}` : "",
            c.tags.length ? `tags: ${c.tags.join(", ")}` : "",
            `${c.cardCount} cards`,
          ].filter(Boolean);
          return `- ${c.name} (contact id ${c.id})${bits.length ? ` [${bits.join("; ")}]` : ""}`;
        });
        return results("contacts", res, lines);
      }),
  };

  const saveContact: ToolDefinition = {
    name: "crm_save_contact",
    description:
      "Create or update a CRM contact. Send contact_id to update an existing contact (including archived: true/false), or omit contact_id to create/dedupe ('merge' by default matches email/phone/WhatsApp JID).",
    scope: "",
    inputSchema: {
      type: "object",
      properties: {
        contact_id: { type: "string" },
        name: { type: "string" },
        company_id: { type: ["string", "null"] },
        email: { type: ["string", "null"] },
        phone: { type: ["string", "null"] },
        whatsapp_jid: { type: ["string", "null"] },
        role: { type: ["string", "null"] },
        source: { type: ["string", "null"] },
        tags: { type: "array", items: { type: "string" } },
        values: { type: "object", additionalProperties: true },
        owner_user_id: { type: ["string", "null"] },
        archived: { type: "boolean" },
        dedupe: { type: "string", enum: ["merge", "error", "allow"] },
      },
      additionalProperties: false,
    },
    describe: (input) => ({ title: input.contact_id ? "Update CRM contact" : `Save contact ${str(input.name)}` }),
    execute: (input, ctx) =>
      guard(async () => {
        const actor = await actorFor(ctx);
        const cd = withDb(deps, ctx);
        const id = str(input.contact_id);
        const fields = {
          ...common(input),
          companyId: nullable(input.company_id),
          email: nullable(input.email),
          phone: nullable(input.phone),
          whatsappJid: nullable(input.whatsapp_jid),
          role: nullable(input.role),
          source: nullable(input.source),
          tags: Array.isArray(input.tags) ? strings(input.tags) : undefined,
        };
        if (!id && !fields.name) return refusal("Provide name to create a CRM contact, or contact_id to update one.");
        const contact = id
          ? await updateCrmContact(cd, actor, ctx.orgId, id, fields)
          : await createCrmContact(cd, actor, ctx.orgId, {
              ...fields,
              name: str(input.name),
              dedupe: (str(input.dedupe) || "merge") as CrmDedupeMode,
            });
        const merged = "merged" in contact && Boolean(contact.merged);
        const verb = id ? "Saved" : merged ? "Merged into existing" : "Created";
        return {
          content: `${verb} CRM contact:\n${untrustedBlock("crm", `${contact.name} (contact id ${contact.id})`, 1000)}`,
          data: { contactId: contact.id, ...(!id && { merged }) },
        };
      }),
  };

  const searchCompanies: ToolDefinition = {
    name: "crm_search_companies",
    description: "Search CRM companies in this workspace by name, domain, or segment.",
    scope: "",
    inputSchema: {
      type: "object",
      properties: {
        q: { type: "string" },
        archived: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        offset: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
    describe: (input) => ({ title: input.q ? `Search companies for ${str(input.q)}` : "Search CRM companies" }),
    execute: (input, ctx) =>
      guard(async () => {
        const res = await listCrmCompanies(ctx.db, await actorFor(ctx), ctx.orgId, search(input));
        const lines = res.companies.map((c) => {
          const bits = [
            c.domain ? `domain: ${c.domain}` : "",
            c.segment ? `segment: ${c.segment}` : "",
            `${c.contactCount} contacts`,
            `${c.cardCount} cards`,
          ].filter(Boolean);
          return `- ${c.name} (company id ${c.id})${bits.length ? ` [${bits.join("; ")}]` : ""}`;
        });
        return results("companies", res, lines);
      }),
  };

  const saveCompany: ToolDefinition = {
    name: "crm_save_company",
    description: "Create or update a CRM company (send company_id to update, omit to create).",
    scope: "",
    inputSchema: {
      type: "object",
      properties: {
        company_id: { type: "string" },
        name: { type: "string" },
        domain: { type: ["string", "null"] },
        segment: { type: ["string", "null"] },
        notes: { type: "string" },
        values: { type: "object", additionalProperties: true },
        owner_user_id: { type: ["string", "null"] },
        archived: { type: "boolean" },
      },
      additionalProperties: false,
    },
    describe: (input) => ({ title: input.company_id ? "Update CRM company" : `Save company ${str(input.name)}` }),
    execute: (input, ctx) =>
      guard(async () => {
        const actor = await actorFor(ctx);
        const cd = withDb(deps, ctx);
        const id = str(input.company_id);
        const fields = {
          ...common(input),
          domain: nullable(input.domain),
          segment: nullable(input.segment),
          notes: typeof input.notes === "string" ? input.notes : undefined,
        };
        if (!id && !fields.name) return refusal("Provide name to create a CRM company, or company_id to update one.");
        const company = id
          ? await updateCrmCompany(cd, actor, ctx.orgId, id, fields)
          : await createCrmCompany(cd, actor, ctx.orgId, { ...fields, name: str(input.name) });
        return {
          content: `${id ? "Saved" : "Created"} CRM company:\n${untrustedBlock("crm", `${company.name} (company id ${company.id})`, 1000)}`,
          data: { companyId: company.id },
        };
      }),
  };

  const linkWhatsApp: ToolDefinition = {
    name: "crm_link_whatsapp",
    description: "Link (or unlink with contact_id: null) an accessible WhatsApp conversation to a CRM contact.",
    scope: "",
    inputSchema: {
      type: "object",
      required: ["chat_id", "contact_id"],
      properties: {
        chat_id: { type: "string" },
        contact_id: { type: ["string", "null"] },
      },
      additionalProperties: false,
    },
    describe: () => ({ title: "Link WhatsApp chat to CRM contact" }),
    execute: (input, ctx) =>
      guard(async () => {
        const contactId = input.contact_id === null ? null : str(input.contact_id);
        const res = await linkWhatsAppChatToContact(
          withDb(deps, ctx),
          await actorFor(ctx),
          ctx.orgId,
          str(input.chat_id),
          contactId || null,
        );
        const summary = res.contact
          ? `Linked WhatsApp chat "${res.chat.name}" (${res.chat.jid}) to contact ${res.contact.name} (${res.contact.id}).`
          : `Unlinked WhatsApp chat "${res.chat.name}" (${res.chat.jid}) from CRM contact.`;
        return {
          content: untrustedBlock("crm", summary, 1000),
          data: { chatId: res.chat.id, contactId: res.contact?.id ?? null },
        };
      }),
  };

  const tools = [searchContacts, saveContact, searchCompanies, saveCompany, linkWhatsApp];
  return { name: "crm", tools: async () => tools };
}
