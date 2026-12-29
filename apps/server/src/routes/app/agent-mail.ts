import {
  agentMailAttachment,
  agentMailboxView,
  attachmentDisposition,
  createAgentMailbox,
  listAgentMail,
  type MailDeps,
  type RoutineDeps,
  readAgentMail,
  removeAgentMailbox,
  restoreAgentMailRoutine,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import {
  type AppDeps,
  described,
  OrgParams,
  objectBody,
  organizationRoutes,
  pathUuid,
  returns,
  scalar,
} from "./context";

const tags = ["Agents"];

const AgentParams = OrgParams.extend({ agentId: pathUuid("agentId") });
const MessageParams = AgentParams.extend({
  messageId: pathUuid("messageId"),
});

const Address = z.object({ name: scalar.optionalText, address: scalar.text }).openapi("AgentMailAddress");

const Mailbox = z
  .object({
    available: described.boolean("Whether this server gives agents mailboxes (`AGENT_MAIL_DOMAIN`)."),
    domain: scalar.nullableText,
    sends: described.boolean("Whether replies can go out (the server's email sender delivers)."),
    suggested: described.nullableText("A free address to offer when there is no mailbox yet."),
    workspacePart: described.nullableText(
      "The workspace's part every new address here ends with (`acme` in `rosa.acme@…`), unique on the server; null with a mailbox or when mailboxes are off.",
    ),
    mailbox: z
      .object({
        accountId: scalar.uuid,
        address: scalar.text,
        unread: scalar.integer,
        routine: z
          .object({ id: scalar.uuid, active: scalar.boolean })
          .nullable()
          .openapi({ description: "The routine that wakes the agent on each message; null when there is none." }),
      })
      .nullable(),
  })
  .openapi("AgentMailbox");

const Attachment = z.object({
  index: scalar.integer,
  filename: scalar.text,
  contentType: scalar.text,
  size: scalar.integer,
});

const Item = z
  .object({
    id: scalar.uuid,
    folder: scalar.text,
    from: Address.nullable(),
    to: z.array(Address),
    subject: scalar.text,
    date: scalar.text,
    snippet: scalar.text,
    unread: scalar.boolean,
    attachments: z.array(Attachment),
  })
  .openapi("AgentMailItem");

const Message = Item.extend({ text: scalar.text, cc: z.array(Address), replyTo: z.array(Address) }).openapi(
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
  const { app, workspace } = organizationRoutes(deps, tags);
  const mail: MailDeps & { routines: RoutineDeps } = {
    db,
    keyWrappers: [adapters.keyWrapper, ...adapters.legacyKeyWrappers],
    mail: adapters.mail,
    publicUrl: config.PUBLIC_URL,
    routines: { db, pubsub: adapters.pubsub, mail: adapters.mail },
  };
  const path = "/agents/{agentId}/mailbox";

  workspace.get(
    path,
    {
      summary: "The agent's own mailbox",
      description: "Who manages the agent. `available` false: this server gives agents no mailboxes.",
      params: AgentParams,
      responses: returns.ok(Mailbox),
    },
    async (c, { orgId, agentId }, actorId) => c.json(await agentMailboxView(mail, actorId, orgId, agentId), 200),
  );

  workspace.post(
    path,
    {
      summary: "Give the agent its own email address",
      description:
        "Who manages the agent. `local` is the agent's part, before the workspace's (`rosa` in `rosa.acme@…`: letters, numbers, hyphens, underscores, up to 32); absent: the suggested one. The agent may read, draft, organize and send there (a send asks a person, as in any mailbox), and a routine wakes it on each message. 409 `agent_mail.address_taken` when the address is someone else's.",
      params: AgentParams,
      body: objectBody({ local: z.string().max(64).nullable().optional(), routine: RoutineText }),
      responses: returns.ok(Mailbox),
    },
    async (c, { orgId, agentId }, actorId) =>
      c.json(await createAgentMailbox(mail, actorId, orgId, agentId, c.req.valid("json")), 200),
  );

  workspace.post(
    `${path}/routine`,
    {
      summary: "Make again the routine that wakes the agent on each message",
      description: "Who manages the agent; nothing changes when the mailbox has its routine.",
      params: AgentParams,
      body: objectBody({ routine: RoutineText }),
      responses: returns.ok(Mailbox),
    },
    async (c, { orgId, agentId }, actorId) =>
      c.json(await restoreAgentMailRoutine(mail, actorId, orgId, agentId, c.req.valid("json").routine), 200),
  );

  workspace.delete(
    path,
    {
      summary: "Take the agent's mailbox away",
      description: "Who manages the agent. Its routines, its access and its messages go; the address is free again.",
      params: AgentParams,
      responses: returns.done,
    },
    async (c, { orgId, agentId }, actorId) => {
      await removeAgentMailbox(mail, actorId, orgId, agentId);
      return c.body(null, 204);
    },
  );

  workspace.get(
    `${path}/messages`,
    {
      summary: "What arrived in the agent's mailbox",
      description: "Who manages the agent. Newest first; `q` looks in the sender, subject and text.",
      params: AgentParams,
      query: z.object({
        folder: z.enum(["inbox", "sent", "drafts", "archive", "trash"]).optional(),
        q: z.string().max(200).optional(),
        limit: z.coerce.number().int().min(1).max(200).optional(),
      }),
      responses: returns.object({ messages: z.array(Item) }),
    },
    async (c, { orgId, agentId }, actorId) => {
      const messages = await listAgentMail(mail, actorId, orgId, agentId, c.req.valid("query"));
      return c.json({ messages }, 200);
    },
  );

  workspace.get(
    `${path}/messages/{messageId}`,
    {
      summary: "One message of the agent's mailbox",
      description: "Who manages the agent. Opening it marks it read.",
      params: MessageParams,
      responses: returns.ok(Message),
    },
    async (c, { orgId, agentId, messageId }, actorId) =>
      c.json(await readAgentMail(mail, actorId, orgId, agentId, messageId), 200),
  );

  // An attachment's bytes, always as a download: a mailed page never runs on this site.
  app.get("/organizations/:orgId/agents/:agentId/mailbox/messages/:messageId/attachments/:index", async (c) => {
    const index = Number(c.req.param("index"));
    if (!Number.isInteger(index) || index < 0 || index > 1000) return c.json({ error: "not found" }, 404);
    const file = await agentMailAttachment(
      mail,
      c.get("user").id,
      c.req.param("orgId"),
      c.req.param("agentId"),
      c.req.param("messageId"),
      index,
    );
    return new Response(file.data, {
      headers: {
        "content-type": "application/octet-stream",
        "content-disposition": attachmentDisposition(file.filename),
        "x-content-type-options": "nosniff",
        "content--policy": "sandbox",
        "cache-control": "private, no-store",
      },
    });
  });

  return app;
}
