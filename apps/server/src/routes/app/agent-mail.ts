import { and, eq, isNull, schema } from "@dougbot/db";
import {
  AGENT_MAIL_VIA,
  agentMailAttachment,
  agentMailboxView,
  attachmentDisposition,
  createAgentMailbox,
  isUuid,
  listAgentMail,
  type MailDeps,
  type RoutineDeps,
  readAgentMail,
  removeAgentMailbox,
  requireAgentManager,
  restoreAgentMailRoutine,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { rangedResponse } from "../../http/byte-range";
import {
  type AppDeps,
  body,
  createAppRouter,
  errors,
  json,
  noContent,
  OrgParams,
  requireSession,
  sessionRoutes,
} from "./context";

const tags = ["Agents"];

/** Weak ETag comparison for `If-None-Match` (RFC 9110 §13.1.2). */
function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header === etag) return true;
  const target = etag.startsWith("W/") ? etag.slice(2) : etag;
  for (const raw of header.split(",")) {
    const part = raw.trim();
    if (part === "*" || part === etag || (part.startsWith("W/") ? part.slice(2) : part) === target) return true;
  }
  return false;
}

const AgentParams = OrgParams.extend({ agentId: z.uuid().openapi({ param: { name: "agentId", in: "path" } }) });
const MessageParams = AgentParams.extend({
  messageId: z.uuid().openapi({ param: { name: "messageId", in: "path" } }),
});

const Address = z.object({ name: z.string().optional(), address: z.string() }).openapi("AgentMailAddress");

const Mailbox = z
  .object({
    available: z
      .boolean()
      .openapi({ description: "Whether this server gives agents mailboxes (`AGENT_MAIL_DOMAIN`)." }),
    domain: z.string().nullable(),
    sends: z.boolean().openapi({ description: "Whether replies can go out (the server's email sender delivers)." }),
    suggested: z.string().nullable().openapi({ description: "A free address to offer when there is no mailbox yet." }),
    workspacePart: z.string().nullable().openapi({
      description:
        "The workspace's part every new address here ends with (`acme` in `rosa.acme@…`), unique on the server; null with a mailbox or when mailboxes are off.",
    }),
    mailbox: z
      .object({
        accountId: z.uuid(),
        address: z.string(),
        unread: z.number().int(),
        routine: z
          .object({ id: z.uuid(), active: z.boolean() })
          .nullable()
          .openapi({ description: "The routine that wakes the agent on each message; null when there is none." }),
      })
      .nullable(),
  })
  .openapi("AgentMailbox");

const Attachment = z.object({
  index: z.number().int(),
  filename: z.string(),
  contentType: z.string(),
  size: z.number().int(),
});

const Item = z
  .object({
    id: z.uuid(),
    folder: z.string(),
    from: Address.nullable(),
    to: z.array(Address),
    subject: z.string(),
    date: z.string(),
    snippet: z.string(),
    unread: z.boolean(),
    attachments: z.array(Attachment),
  })
  .openapi("AgentMailItem");

const Message = Item.extend({ text: z.string(), cc: z.array(Address), replyTo: z.array(Address) }).openapi(
  "AgentMailMessage",
);

const RoutineText = z
  .object({
    name: z.string().max(120).optional(),
    prompt: z.string().max(10_000).optional(),
  })
  .optional()
  .openapi({ description: "The routine's name and what it asks, in your words; absent: a default in English." });

/**
 * An agent's own mailbox (docs/adr/doug-0134-agent-mailbox.md): its address, the routine that wakes it on each
 * message, and what arrived. Who manages the agent.
 */
export function agentMailRoutes(deps: AppDeps) {
  const { db, config, adapters } = deps;
  const app = createAppRouter(deps);
  const endpoints = sessionRoutes(app, tags);
  app.use("/organizations/*", requireSession(deps.auth));
  const mail: MailDeps & { routines: RoutineDeps } = {
    db,
    keyWrappers: [adapters.keyWrapper, ...adapters.legacyKeyWrappers],
    mail: adapters.mail,
    publicUrl: config.PUBLIC_URL,
    routines: { db, pubsub: adapters.pubsub, mail: adapters.mail },
  };
  const path = "/organizations/{orgId}/agents/{agentId}/mailbox";

  endpoints.get(
    path,
    {
      summary: "The agent's own mailbox",
      description: "Who manages the agent. `available` false: this server gives agents no mailboxes.",
      request: { params: AgentParams },
      responses: { 200: json(Mailbox), ...errors },
    },
    async (c) => {
      const { orgId, agentId } = c.req.valid("param");
      return c.json(await agentMailboxView(mail, c.get("user").id, orgId, agentId), 200);
    },
  );

  endpoints.post(
    path,
    {
      summary: "Give the agent its own email address",
      description:
        "Who manages the agent. `local` is the agent's part, before the workspace's (`rosa` in `rosa.acme@…`: letters, numbers, hyphens, underscores, up to 32); absent: the suggested one. The agent may read, draft, organize and send there (a send asks a person, as in any mailbox), and a routine wakes it on each message. 409 `agent_mail.address_taken` when the address is someone else's.",
      request: {
        params: AgentParams,
        body: body(z.object({ local: z.string().max(64).nullable().optional(), routine: RoutineText })),
      },
      responses: { 200: json(Mailbox), ...errors },
    },
    async (c) => {
      const { orgId, agentId } = c.req.valid("param");
      return c.json(await createAgentMailbox(mail, c.get("user").id, orgId, agentId, c.req.valid("json")), 200);
    },
  );

  endpoints.post(
    `${path}/routine`,
    {
      summary: "Make again the routine that wakes the agent on each message",
      description: "Who manages the agent; nothing changes when the mailbox has its routine.",
      request: { params: AgentParams, body: body(z.object({ routine: RoutineText })) },
      responses: { 200: json(Mailbox), ...errors },
    },
    async (c) => {
      const { orgId, agentId } = c.req.valid("param");
      return c.json(
        await restoreAgentMailRoutine(mail, c.get("user").id, orgId, agentId, c.req.valid("json").routine),
        200,
      );
    },
  );

  endpoints.delete(
    path,
    {
      summary: "Take the agent's mailbox away",
      description: "Who manages the agent. Its routines, its access and its messages go; the address is free again.",
      request: { params: AgentParams },
      responses: { ...noContent, ...errors },
    },
    async (c) => {
      const { orgId, agentId } = c.req.valid("param");
      await removeAgentMailbox(mail, c.get("user").id, orgId, agentId);
      return c.body(null, 204);
    },
  );

  endpoints.get(
    `${path}/messages`,
    {
      summary: "What arrived in the agent's mailbox",
      description: "Who manages the agent. Newest first; `q` looks in the sender, subject and text.",
      request: {
        params: AgentParams,
        query: z.object({
          folder: z.enum(["inbox", "sent", "drafts", "archive", "trash"]).optional(),
          q: z.string().max(200).optional(),
          limit: z.coerce.number().int().min(1).max(200).optional(),
        }),
      },
      responses: { 200: json(z.object({ messages: z.array(Item) })), ...errors },
    },
    async (c) => {
      const { orgId, agentId } = c.req.valid("param");
      const messages = await listAgentMail(mail, c.get("user").id, orgId, agentId, c.req.valid("query"));
      return c.json({ messages }, 200);
    },
  );

  endpoints.get(
    `${path}/messages/{messageId}`,
    {
      summary: "One message of the agent's mailbox",
      description: "Who manages the agent. Opening it marks it read.",
      request: { params: MessageParams },
      responses: { 200: json(Message), ...errors },
    },
    async (c) => {
      const { orgId, agentId, messageId } = c.req.valid("param");
      return c.json(await readAgentMail(mail, c.get("user").id, orgId, agentId, messageId), 200);
    },
  );

  // An attachment's bytes, always as a download: a mailed page never runs on this site.
  app.get("/organizations/:orgId/agents/:agentId/mailbox/messages/:messageId/attachments/:index", async (c) => {
    const index = Number(c.req.param("index"));
    if (!Number.isInteger(index) || index < 0 || index > 1000) return c.json({ error: "not found" }, 404);
    const orgId = c.req.param("orgId");
    const agentId = c.req.param("agentId");
    const messageId = c.req.param("messageId");
    const userId = c.get("user").id;
    const etag = `"mail-att-${messageId}-${index}"`;
    const inm = c.req.header("if-none-match");
    // Immutable email attachments: validate access and row metadata before touching blob storage or MIME parsing.
    if (
      inm &&
      etagMatches(inm, etag) &&
      adapters.mail?.agentMail?.blobs &&
      isUuid(orgId) &&
      isUuid(agentId) &&
      isUuid(messageId)
    ) {
      const [auth, rows] = await Promise.allSettled([
        requireAgentManager(db, userId, orgId, agentId),
        db
          .select({ rawKey: schema.agentMailMessages.rawKey, attachments: schema.agentMailMessages.attachments })
          .from(schema.agentMailMessages)
          .innerJoin(schema.mailAccounts, eq(schema.agentMailMessages.accountId, schema.mailAccounts.id))
          .where(
            and(
              eq(schema.agentMailMessages.id, messageId),
              eq(schema.mailAccounts.orgId, orgId),
              eq(schema.mailAccounts.agentId, agentId),
              eq(schema.mailAccounts.via, AGENT_MAIL_VIA),
              isNull(schema.mailAccounts.revokedAt),
            ),
          )
          .limit(1),
      ]);
      if (auth.status === "rejected") throw auth.reason;
      const row = rows.status === "fulfilled" ? rows.value[0] : undefined;
      if (row?.rawKey && Array.isArray(row.attachments) && row.attachments.some((att) => att.index === index)) {
        return new Response(null, {
          status: 304,
          headers: {
            etag,
            "cache-control": "private, no-cache",
            "x-content-type-options": "nosniff",
            "content-security-policy": "sandbox",
          },
        });
      }
    }
    const file = await agentMailAttachment(mail, userId, orgId, agentId, messageId, index);
    return rangedResponse(file.data, c.req.header("range"), {
      "content-type": "application/octet-stream",
      "content-disposition": attachmentDisposition(file.filename),
      etag,
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox",
      "cache-control": "private, no-cache",
    });
  });

  return app;
}
