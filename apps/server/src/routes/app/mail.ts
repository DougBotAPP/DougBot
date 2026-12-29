import { connectorOAuthApps } from "@dougbot/config";
import {
  completeComposioConnect,
  createImapAccount,
  desktopMailRedirect,
  getAgentMail,
  listMailAccounts,
  listMailFolders,
  type MailDeps,
  mailProviders,
  migrateComposioGmailToGoogle,
  requirePermission,
  revokeMailAccount,
  setAgentMail,
  startComposioConnect,
  startGoogleMailConnect,
  suggestMailAddresses,
  updateMailAccount,
  ValidationError,
} from "@dougbot/engine";
import { createRoute, z } from "@hono/zod-openapi";
import { requestLimitIp } from "../../http/client-ip";
import { apiError, errorResponse } from "../../http/errors";
import type { Logger } from "../../logger";
import { OthersQuery } from "./connectors-custom";
import {
  type AppDeps,
  described,
  errors,
  json,
  OrgParams,
  objectBody,
  organizationRoutes,
  returns,
  scalar,
} from "./context";

const tags = ["Mail"];

const MailTestError = z
  .enum(["auth", "imap_unreachable", "smtp_unreachable", "tls", "blocked_host", "unknown"])
  .openapi("MailTestError");

const MailPreset = z
  .object({
    id: scalar.text,
    label: scalar.text,
    imapHost: scalar.text,
    imapPort: scalar.number,
    smtpHost: scalar.text,
    smtpPort: scalar.number,
    username: z.enum(["address", "local"]),
    appPasswordUrl: scalar.nullableText,
  })
  .openapi("MailPreset");

const MailActionName = z
  .enum(["search", "read", "folders", "draft", "organize", "send", "reply", "forward", "delete"])
  .openapi("MailAction");

const MailAccount = z
  .object({
    id: scalar.uuid,
    provider: z.enum(["gmail", "outlook", "imap"]),
    via: z.enum(["composio", "imap", "google"]),
    address: scalar.text,
    label: scalar.text,
    status: z.enum(["pending", "active", "needs_reconnect"]),
    lastError: scalar.nullableText,
    preset: scalar.nullableText,
    createdAt: scalar.text,
    offActions: z.array(MailActionName),
    askActions: z.array(MailActionName),
    aliases: z.array(scalar.text).openapi({ description: "Other addresses of this mailbox (lowercase)." }),
    defaultFrom: described.nullableText("What new mail goes out from; null = `address`."),
    ownerUserId: described.nullableText("Who connected it: the only person who gives agents access to it."),
    agents: z.array(
      z.object({ agentId: scalar.uuid, level: z.enum(["read", "read_write"]), canDelete: scalar.boolean }),
    ),
  })
  .openapi("MailAccount");

const MailFolder = z
  .object({
    id: scalar.text,
    name: scalar.text,
    role: z.enum(["inbox", "sent", "drafts", "trash", "archive", "spam", "all"]).optional(),
  })
  .openapi("MailFolder");

const MailPolicy = z
  .object({
    folders: z.array(z.string().max(300)).max(50),
    senders: z.array(z.string().max(320)).max(200),
    windowDays: z.number().int().min(1).max(3650).nullable(),
    allowedRecipients: z.array(z.string().max(320)).max(200),
    dailySendCap: z.number().int().min(0).max(1000),
    sendWithoutAsking: scalar.boolean,
    fromAddress: z.string().max(320).nullable(),
  })
  .openapi("MailPolicy");

const AgentMailbox = z
  .object({
    accountId: scalar.uuid,
    level: z.enum(["none", "read", "read_write"]),
    canDelete: scalar.boolean,
    policy: MailPolicy,
  })
  .openapi("AgentMailbox");

const testFailed = { 422: json(z.object({ error: MailTestError }), "The connection test failed") };
const AccountParams = OrgParams.extend({ accountId: scalar.uuid });
/** Composio's return needs no session. Per address, far above a person connecting mailboxes. */
const CALLBACK_PER_IP = { limit: 30, windowMs: 10 * 60_000 };

/**
 * People's mailboxes for agents (ADR 0038): the org connects Gmail/Outlook
 * (Composio) or any IMAP mailbox once; each agent gets a level and a policy
 * per mailbox.
 */
export function mailRoutes(deps: AppDeps, log: Logger) {
  const { db, config, adapters } = deps;
  const { app, workspace } = organizationRoutes(deps, tags);
  const oauthApps = connectorOAuthApps(config);
  const mailDeps: MailDeps = {
    db,
    keyWrappers: [adapters.keyWrapper, ...adapters.legacyKeyWrappers],
    mail: adapters.mail,
    oauthApps,
    http: deps.extras?.http,
    pubsubTopic: config.CONNECTOR_GOOGLE_PUBSUB_TOPIC,
    publicUrl: config.PUBLIC_URL,
    resolveHost: deps.extras?.resolveHost,
  };

  workspace.get(
    "/mail/providers",
    {
      summary:
        "Which mailboxes this server can connect (direct Google OAuth, Gmail/Outlook through Composio, IMAP presets)",
      responses: returns.object({
        google: scalar.boolean,
        composio: scalar.boolean,
        imap: scalar.boolean,
        presets: z.array(MailPreset),
      }),
    },
    async (c, { orgId }, userId) => {
      await requirePermission(db, userId, orgId, "read");
      return c.json(mailProviders(adapters.mail, oauthApps), 200);
    },
  );

  workspace.get(
    "/mail/accounts",
    {
      summary: "Connected mailboxes and which agents use them (no secrets)",
      description:
        "A mailbox is its person's (who connected it, ADR 0038): the person's own and any left with no person. With `others=1`, for who manages connectors, also everyone else's, with only their name, person and agents.",
      query: OthersQuery,
      responses: returns.object({ accounts: z.array(MailAccount) }),
    },
    async (c, { orgId }, userId) => {
      const accounts = await listMailAccounts(db, userId, orgId, {
        others: c.req.valid("query").others === "1",
      });
      return c.json({ accounts }, 200);
    },
  );

  workspace.post(
    "/mail/accounts/imap",
    {
      summary: "Connect an IMAP/SMTP mailbox with an app password (admins); tested before saving",
      body: objectBody({
        preset: z.string().min(1).max(40),
        address: z.string().min(3).max(320),
        password: z.string().min(1).max(500),
        label: z.string().max(80).optional(),
        username: z.string().max(320).optional(),
        imapHost: z.string().max(253).optional(),
        imapPort: z.number().int().min(1).max(65535).optional(),
        smtpHost: z.string().max(253).optional(),
        smtpPort: z.number().int().min(1).max(65535).optional(),
      }),
      responses: { 201: json(z.object({ account: MailAccount }), "Connected"), ...testFailed, ...errors },
    },
    async (c, { orgId }, userId) => {
      const r = await createImapAccount(mailDeps, userId, orgId, c.req.valid("json"));
      if (!r.ok) return c.json({ error: r.error }, 422);
      return c.json({ account: r.account }, 201);
    },
  );

  workspace.post(
    "/mail/accounts/composio",
    {
      summary: "Start connecting Gmail or Outlook (admins); open the returned URL",
      description:
        "409 when Gmail and Outlook are not configured on this server, or when `accountId` isn't a mailbox of `provider` that needs reconnecting.",
      body: objectBody({
        provider: z.enum(["gmail", "outlook"]),
        label: z.string().max(80).optional(),
        accountId: described.optionalUuid(
          "Reconnect this mailbox: the new sign-in takes its place, and its agents, rules and routines stay. It must be the same address.",
        ),
        desktop: described.optionalBoolean(
          "Started in the desktop app's window: the callback hands the return back to the app.",
        ),
      }),
      responses: returns.object({ accountId: scalar.uuid, redirectUrl: scalar.text }),
    },
    async (c, { orgId }, userId) => {
      const r = await startComposioConnect(mailDeps, userId, orgId, c.req.valid("json"));
      return c.json(r, 200);
    },
  );

  workspace.post(
    "/mail/accounts/google",
    {
      summary: "Start connecting Gmail directly via Google Workspace OAuth",
      body: objectBody({
        personal: scalar.optionalBoolean,
        returnTo: z.string().max(500).optional(),
      }),
      responses: returns.object({ authorizeUrl: scalar.text }),
    },
    async (c, { orgId }, userId) => {
      const r = await startGoogleMailConnect(mailDeps, userId, orgId, c.req.valid("json"));
      return c.json({ authorizeUrl: r.authorizeUrl }, 200);
    },
  );

  workspace.post(
    "/mail/accounts/{accountId}/migrate-google",
    {
      summary: "Switch an existing Composio Gmail mailbox to an active native Google Workspace connection",
      params: AccountParams,
      body: objectBody({ connectionId: scalar.uuid }),
      responses: returns.object({ account: MailAccount }),
    },
    async (c, { orgId, accountId }, userId) => {
      const { connectionId } = c.req.valid("json");
      const account = await migrateComposioGmailToGoogle(mailDeps, userId, orgId, accountId, connectionId);
      return c.json({ account }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/mail/composio/callback",
      tags,
      summary: "Where Composio sends the person back (browser navigation, no session needed)",
      description:
        "Reads the connected account, then redirects to the connectors screen with `mail=connected` or `mail=failed`, and `account=<id>`. Started in the desktop app (`from=desktop`): to the app's link instead (`dougbot://desktop/connectors/oauth?org=…&state=mail&code=connected|failed`), which opens the connectors screen in its window.",
      request: { query: z.object({ account: scalar.uuid, from: z.enum(["desktop"]).optional() }) },
      responses: {
        302: { description: "Back to the web app, or to the desktop app" },
        429: errorResponse("Too many attempts (`rate_limited`)"),
        ...errors,
      },
    }),
    async (c) => {
      const ip = requestLimitIp(c.req.raw.headers, config.TRUSTED_PROXIES);
      const limit = await adapters.rateLimiter.consume(`mail-callback:${ip}`, CALLBACK_PER_IP);
      if (!limit.allowed) return apiError(c, 429, "rate_limited", "Too many requests. Try again later.");
      const base = config.PUBLIC_URL.replace(/\/$/, "");
      const { account: accountId, from } = c.req.valid("query");
      const r = await completeComposioConnect(mailDeps, accountId).catch((error: unknown) => {
        log.warn("mail connect failed", { accountId, from, error: String(error) });
        return null;
      });
      // The person is in the app's window, which is signed in. This browser may not be.
      if (from === "desktop") return c.redirect(desktopMailRedirect(r?.orgId, r?.ok === true), 302);
      const account = `account=${encodeURIComponent(accountId)}`;
      if (!r) return c.redirect(`${base}/?mail=failed&${account}`, 302);
      return c.redirect(
        `${base}/org/${r.orgId}/settings/connectors?mail=${r.ok ? "connected" : "failed"}&${account}`,
        302,
      );
    },
  );

  workspace.patch(
    "/mail/accounts/{accountId}",
    {
      summary:
        "Rename a mailbox, turn its actions on or off for every agent, set its other addresses, or replace an IMAP mailbox's app password (tested first) (admins)",
      description:
        "Replies go out from the address a message arrived at (`address` or one of `aliases`); new mail from `defaultFrom`. 400 `mail.from_not_mailbox` when `defaultFrom` isn't one of them.",
      params: AccountParams,
      body: objectBody({
        label: z.string().max(80).optional(),
        password: z.string().min(1).max(500).optional(),
        offActions: z.array(MailActionName).max(9).optional(),
        askActions: z
          .array(z.enum(["draft", "organize"]))
          .max(2)
          .optional(),
        aliases: z.array(z.string().max(320)).max(20).optional(),
        defaultFrom: z.string().max(320).nullable().optional(),
      }),
      responses: { 200: json(z.object({ account: MailAccount })), ...testFailed, ...errors },
    },
    async (c, { orgId, accountId }, userId) => {
      const r = await updateMailAccount(mailDeps, userId, orgId, accountId, c.req.valid("json"));
      if (!r.ok) return c.json({ error: r.error }, 422);
      return c.json({ account: r.account }, 200);
    },
  );

  workspace.delete(
    "/mail/accounts/{accountId}",
    {
      summary: "Disconnect a mailbox (agents lose access; routines watching it stop) (admins)",
      params: AccountParams,
      responses: returns.done,
    },
    async (c, { orgId, accountId }, userId) => {
      await revokeMailAccount(mailDeps, userId, orgId, accountId);
      return c.body(null, 204);
    },
  );

  workspace.get(
    "/mail/accounts/{accountId}/folders",
    {
      summary: "A mailbox's folders (for limiting an agent to some of them) (admins)",
      params: AccountParams,
      responses: returns.object({ folders: z.array(MailFolder) }),
    },
    async (c, { orgId, accountId }, userId) => {
      const folders = await listMailFolders(mailDeps, userId, orgId, accountId);
      return c.json({ folders }, 200);
    },
  );

  workspace.get(
    "/mail/accounts/{accountId}/suggested-addresses",
    {
      summary:
        "Addresses this mailbox has sent from (its sent folder), to offer as its other addresses (its person only)",
      params: AccountParams,
      responses: returns.object({ addresses: z.array(scalar.text) }),
    },
    async (c, { orgId, accountId }, userId) => {
      const addresses = await suggestMailAddresses(mailDeps, userId, orgId, accountId);
      return c.json({ addresses }, 200);
    },
  );

  // ── Agents' access ─────────────────────────────────────────────────────────
  const AgentParams = OrgParams.extend({ agentId: scalar.uuid });
  workspace.get(
    "/agents/{agentId}/mail",
    {
      summary: "What an agent may do with each connected mailbox",
      params: AgentParams,
      responses: returns.object({ mailboxes: z.array(AgentMailbox) }),
    },
    async (c, { orgId, agentId }, userId) => c.json({ mailboxes: await getAgentMail(db, userId, orgId, agentId) }, 200),
  );

  workspace.put(
    "/agents/{agentId}/mail/{accountId}",
    {
      summary: "Set an agent's access to a mailbox: level, delete, and its policy",
      description:
        "Only the person who connected the mailbox gives access, to an agent they can talk to; admins and the agent's owner may only lower or remove it (403 `mail.owner_only` otherwise). `sendWithoutAsking` needs a non-empty `allowedRecipients` (422 otherwise). Addresses and domains are lowercased.",
      params: AgentParams.extend({ accountId: scalar.uuid }),
      body: objectBody({
        level: z.enum(["none", "read", "read_write"]),
        canDelete: scalar.boolean,
        policy: MailPolicy,
      }),
      responses: {
        200: json(AgentMailbox),
        422: json(z.object({ error: z.literal("send_without_recipients") }), "Sending without asking needs recipients"),
        ...errors,
      },
    },
    async (c, { orgId, agentId, accountId }, userId) => {
      try {
        const r = await setAgentMail(db, userId, orgId, agentId, accountId, c.req.valid("json"));
        return c.json(r, 200);
      } catch (error) {
        // The web app reads this plain code (like the IMAP test errors).
        if (error instanceof ValidationError && error.code === "mail.send_without_asking_needs_recipients") {
          return c.json({ error: "send_without_recipients" as const }, 422);
        }
        if (error instanceof ValidationError) return apiError(c, 400, error.code, error.message, error.params);
        throw error;
      }
    },
  );

  return app;
}
