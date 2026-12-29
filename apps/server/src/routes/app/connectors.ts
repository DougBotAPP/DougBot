import { connectorOAuthApps } from "@dougbot/config";
import {
  abandonComposioOAuth,
  acceptCustomSuggestion,
  agentScopesFor,
  appOAuthRedirect,
  BUILTIN_SCOPES,
  type ConnectorDeps,
  completeOAuth,
  composioConnectorsOf,
  composioUsageOf,
  connectionFor,
  connectionViewFor,
  connectOverHttp,
  connectorGrantValidator,
  connectorListing,
  createApiKeyConnection,
  desktopOAuthRedirect,
  desktopReturnPath,
  GITHUB_APP_AUTH,
  isAgentesCloud,
  isAppReturn,
  isCustom,
  isDesktopReturn,
  isPasteReturn,
  listConnections,
  listGitHubAppInstallations,
  moveConnectionToTeam,
  NotFoundError,
  pasteReturnPath,
  peekOAuthState,
  personalAgents,
  presetForServer,
  renameConnection,
  revokeAtProvider,
  revokeConnection,
  setAgentScopes,
  startOAuth,
  syncCustomTools,
  takeConnectionOffAgent,
  uninstallInstallation,
  ValidationError,
  withComposio,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { sessionUser } from "../../auth";
import { isExpectedError } from "../../http/errors";
import { githubAccess } from "../github-app";
import { OthersQuery, Outcome, Personal } from "./connectors-custom";
import {
  type AppDeps,
  described,
  errors,
  json,
  OrgParams,
  oauthFailedUrl,
  oauthFailure,
  objectBody,
  organizationRoutes,
  requireSession,
  returns,
  scalar,
  signInPage,
} from "./context";

const tags = ["Connectors"];
/** Refusals of one account's sign-in that the callback hands back as their code (`connector_error=other_account`). */
const ACCOUNT_REFUSALS = [
  "connector.other_account",
  "connector.account_unknown",
  "connector.gone",
  "connector.unfinished",
  "connector.unavailable",
];

const Connection = z
  .object({
    id: scalar.uuid,
    connector: scalar.text,
    label: scalar.text,
    serverUrl: scalar.text,
    authType: described.text(
      "`oauth`, `api_key`, `none`, or `github_app`: GitHub through the workspace's GitHub App installations alone (ADR 0156), whose accounts are `accountLabel`; it has no Reconectar.",
    ),
    accountLabel: scalar.nullableText,
    tokenExpiresAt: scalar.nullableText,
    createdAt: scalar.text,
    revokedAt: scalar.nullableText,
    reconnectAdds: z.array(scalar.text).openapi({
      description:
        "OAuth scopes this sign-in lacks that the connector asks for now (GitHub's `project`): reconnecting adds them.",
    }),
    grantedBundles: z.array(scalar.text).optional().openapi({
      description:
        "Granted incremental OAuth permission bundles (for Google Workspace: calendar, drive, drive_file, gmail).",
    }),
    status: z.enum(["active", "needs_reconnect"]).openapi({
      description:
        "`needs_reconnect`: its sign-in stopped working (a refresh refused, a 401): no tools until reconnected.",
    }),
    ownerUserId: described.nullableText(
      "A personal connection's person (ADR 0099 addendum): only they see its details and give it to agents, and its tools serve runs that person is behind. Someone else's comes with its service, name and person only (no address, account or sign-in), to who manages connectors. Null: the team's.",
    ),
    agentIds: z.array(scalar.uuid).optional().openapi({
      description: "A personal connection's agents (a grant of their own on it), in the list only.",
    }),
  })
  .openapi("ConnectorConnection");

const ScopeInfo = z.object({
  id: scalar.text,
  label: scalar.text,
  description: scalar.text,
  sensitive: scalar.boolean,
});

const CatalogEntry = z
  .object({
    id: scalar.text,
    label: scalar.text,
    description: scalar.text,
    kind: z.enum(["catalog", "remote_mcp"]).openapi({
      description:
        "`catalog`: our connector with its own scopes; `remote_mcp`: a server connected by its address in one click, the vendor's MCP server or the service through Composio (`via`).",
    }),
    category: z.enum([
      "dev",
      "product",
      "docs",
      "data",
      "payments",
      "sales",
      "support",
      "marketing",
      "automation",
      "social",
    ]),
    auth: z.array(z.enum(["oauth", "api_key"])),
    oauthConfigured: described.boolean(
      "Signs in with OAuth here: our OAuth app, the vendor's MCP OAuth, or Composio's.",
    ),
    available: described.boolean("Can be connected on this server."),
    availableBundles: z.array(scalar.text).optional().openapi({
      description: "Optional OAuth permission bundles enabled on this server (`google-workspace`).",
    }),
    soon: described.boolean("A one-click server whose vendor hasn't approved DougBot yet: listed, not connectable."),
    needsApp: described.optionalBoolean(
      "A connector of ours that signs in only through a developer app this self-hosted server hasn't registered (its `CONNECTOR_*` variables).",
    ),
    via: z.literal("composio").optional().openapi({
      description:
        "Connects through Composio (ADR 0107): its page signs in. Unavailable when this server has no `COMPOSIO_API_KEY`.",
    }),
    serverUrl: described.text(
      "Where it connects, by the way this server picked: a `remote_mcp` entry's address goes to `POST …/connectors/custom`.",
    ),
    iconUrl: described.nullableText(
      "Brand icon served by the web app, null for a monogram: `/connectors/…` has one color, drawn in `brandColor`, and `/brands/…` keeps its maker's colors.",
    ),
    brandColor: described.nullableText("Tint of the icon; null = the ink."),
    scopes: z.array(ScopeInfo),
    tools: z.array(z.object({ name: scalar.text, scope: scalar.text, sensitive: scalar.boolean })),
  })
  .openapi("Connector");

const Grant = z.object({ connectionId: scalar.nullableUuid, scope: scalar.text }).openapi("ScopeGrant");

/**
 * Connectors in two layers (ADR 0016): the organization connects an MCP server once
 * (OAuth or API key, stored encrypted); each agent gets a subset of its
 * scopes. Also lists the built-in scopes.
 */
export function connectorRoutes(deps: AppDeps) {
  const { db, config, adapters } = deps;
  const { app, endpoints, workspace } = organizationRoutes(deps, tags);
  // The OAuth callback is a browser navigation: from the web app it carries our session; from the phone app
  // (the system browser) it doesn't, and it only hands the code back to the app (see the callback).
  const session = requireSession(deps.auth);
  app.use("/connectors/*", (c, next) =>
    c.req.path.endsWith("/connectors/oauth/callback") ? next() : session(c, next),
  );
  const oauthApps = connectorOAuthApps(config);
  const composio = composioConnectorsOf(adapters.mail);
  const connectorDeps: ConnectorDeps = {
    db,
    keyWrappers: [adapters.keyWrapper, ...adapters.legacyKeyWrappers],
    oauthApps,
    publicUrl: config.PUBLIC_URL,
    http: deps.extras?.http,
    resolveHost: deps.extras?.resolveHost,
    // A sign-in's account is asked of the server before it's stored (two accounts are told apart by it).
    connect: withComposio(deps.extras?.mcpConnect ?? connectOverHttp, composio),
    composio,
  };

  endpoints.get(
    "/connectors/catalog",
    {
      summary:
        "Connectors DougBot knows (ours and one-click MCP servers), their scopes and tools; plus built-in scopes",
      responses: {
        200: json(z.object({ connectors: z.array(CatalogEntry), builtinScopes: z.array(ScopeInfo) })),
        401: errors[401],
      },
    },
    (c) =>
      c.json(
        {
          connectors: connectorListing({
            oauthApps,
            mail: adapters.mail,
            composio,
            cloud: isAgentesCloud(config.PUBLIC_URL),
          }),
          builtinScopes: Object.entries(BUILTIN_SCOPES).map(([id, s]) => ({
            id,
            label: s.label,
            description: s.description,
            sensitive: s.sensitive === true,
          })),
        },
        200,
      ),
  );

  workspace.get(
    "/connectors",
    {
      summary: "Connected MCP servers (no secrets)",
      description:
        "The team's connections and the person's own personal ones. With `others=1`, for who manages connectors, also everyone else's personal ones, with only their service, name and person.",
      query: OthersQuery,
      responses: returns.object({ connections: z.array(Connection) }),
    },
    async (c, params, userId) => {
      const { orgId } = params;
      const others = c.req.valid("query").others === "1";
      const rows = await listConnections(db, userId, orgId, { others });
      const agents = await personalAgents(db, orgId, rows);
      return c.json({ connections: rows.map((r) => connectionViewFor(r, userId, agents, oauthApps)) }, 200);
    },
  );

  workspace.post(
    "/connectors",
    {
      summary: "Connect with an API key (the team's by admins, a personal one by any member)",
      description:
        "Replaces an existing connection of the same connector and owner (the team, or the person with `personal`); agents keep their grants. A first connection is every agent's, whole (`connector:*`), a personal one its person's own agents'; sensitive tools still ask for approval.",
      body: objectBody({
        connector: scalar.text,
        apiKey: z.string().min(8).max(2000).optional(),
        label: z.string().max(80).optional(),
        personal: Personal,
      }),
      responses: returns.created(Connection),
    },
    async (c, { orgId }, userId) => {
      const row = await createApiKeyConnection(connectorDeps, userId, orgId, c.req.valid("json"));
      return c.json(connectionViewFor(row, userId, undefined, oauthApps), 201);
    },
  );

  workspace.patch(
    "/connectors/{connectionId}",
    {
      summary: "Rename a connection, any kind, or move a personal one to the team",
      description:
        "`label`: 1 to 80 characters, and no other live connection of the workspace has it (409 `connector.label_taken`). Its tools keep their names, so grants and denials of single tools keep applying. The team's by who manages connectors, a personal one by its person. `personal: false` moves the person's own connection to the team, when they also manage connectors (409 when the team already has that catalog connector).",
      params: OrgParams.extend({ connectionId: scalar.uuid }),
      body: objectBody({ label: z.string().max(200).optional(), personal: z.literal(false).optional() }),
      responses: returns.ok(Connection),
    },
    async (c, { orgId, connectionId }, userId) => {
      const { label, personal } = c.req.valid("json");
      let row = label === undefined ? null : await renameConnection(db, userId, orgId, connectionId, label);
      if (personal === false) row = await moveConnectionToTeam(db, userId, orgId, connectionId);
      if (!row) throw new ValidationError("Nothing to change: send a label, or personal: false");
      return c.json(connectionViewFor(row, userId, undefined, oauthApps), 200);
    },
  );

  workspace.delete(
    "/connectors/{connectionId}",
    {
      summary: "Disconnect (agents lose its scopes)",
      description:
        "The team's by who manages connectors; a personal one by its person, or by who manages connectors. GitHub (ADR 0156): an account's connection in a workspace with GitHub App installations stays as GitHub through the app alone (`authType: github_app`, the same id, grants kept); disconnecting that removes the installations too, and uninstalls the app from their GitHub accounts.",
      params: OrgParams.extend({ connectionId: scalar.uuid }),
      responses: returns.done,
    },
    async (c, { orgId, connectionId }, userId) => {
      // Who may remove it, before anything is undone at GitHub.
      await connectionFor(db, userId, orgId, connectionId, "remove");
      const rows = await listConnections(db, userId, orgId, { others: true });
      const github = githubAccess(deps);
      const githubApp = github.app;
      if (githubApp && rows.find((r) => r.id === connectionId)?.authType === GITHUB_APP_AUTH) {
        for (const i of await listGitHubAppInstallations(db, userId, orgId)) {
          await uninstallInstallation(githubApp, github.http, i.installationId);
        }
      }
      await revokeAtProvider(connectorDeps, orgId, connectionId).catch(() => false);
      await revokeConnection(db, userId, orgId, connectionId, composio);
      return c.body(null, 204);
    },
  );

  workspace.delete(
    "/connectors/{connectionId}/agents/{agentId}",
    {
      summary: "Take a connection off one agent",
      description:
        "Its person, who manages connectors or agents, or the agent's owner. Every grant the agent has on it goes; the connection stays. Someone else's personal connection reads as not found to anyone else.",
      params: OrgParams.extend({ connectionId: scalar.uuid, agentId: scalar.uuid }),
      responses: returns.done,
    },
    async (c, { orgId, connectionId, agentId }, userId) => {
      await takeConnectionOffAgent(db, userId, orgId, connectionId, agentId);
      return c.body(null, 204);
    },
  );

  workspace.post(
    "/connectors/{connector}/oauth/start",
    {
      summary:
        "Start connecting over OAuth (the team's by admins, a personal one by any member); open the returned URL",
      params: OrgParams.extend({ connector: scalar.text }),
      body: objectBody({
        personal: Personal,
        bundles: z.array(z.string().max(40)).max(10).optional().openapi({
          description:
            "Optional OAuth permission bundles to request (for Google Workspace: calendar, drive, drive_file, gmail).",
        }),
        returnTo: z.string().max(500).optional().openapi({
          description:
            'Path to land on afterwards; "app:dougbot" from the phone app (back on `dougbot://connectors/oauth`; its older builds send "app:connectors" and come back on `agenteschat://connectors/oauth`), "desktop:" + the path from the desktop app\'s window (the callback hands the code back to the app, which finishes with `oauth/complete`).',
        }),
      }),
      responses: returns.object({ authorizeUrl: scalar.text }),
    },
    async (c, { orgId, connector }, userId) => {
      const { authorizeUrl } = await startOAuth(connectorDeps, userId, orgId, connector, c.req.valid("json"));
      return c.json({ authorizeUrl }, 200);
    },
  );

  endpoints.get(
    "/connectors/oauth/callback",
    {
      summary: "OAuth redirect target (browser navigation)",
      description:
        "Validates state and PKCE, stores the tokens encrypted, then redirects to the web app with `connected` and `outcome` (`connected`, `reconnected`, `same_account`). It lands back on the page that started it; a Reconectar that signed in to another account comes back with `connector_error=connector.other_account`, one whose account couldn't be checked with `connector.account_unknown` (try again), one for an account disconnected meanwhile with `connector.gone`. When the provider refuses this server's own OAuth app (its client id or secret is wrong, which is logged as an error), it comes back with `connector_error=misconfigured` and `connector`, the connector's id. Composio's return (ADR 0107) adds `status` and `connected_account_id`, which stands for the code: it must be the account the link made, and `status=failed` comes back as `connector.unfinished`.",
      request: {
        query: z.object({
          state: scalar.optionalText,
          code: scalar.optionalText,
          error: scalar.optionalText,
          status: scalar.optionalText,
          connected_account_id: z.string().max(200).optional(),
        }),
      },
      responses: { 302: { description: "Back to the web app" }, ...errors },
    },
    async (c) => {
      const query = c.req.valid("query");
      // Composio's return: its account stands for the code, and a sign-in that failed there is an error.
      const q = {
        ...query,
        code: query.code ?? query.connected_account_id,
        error: query.error ?? (query.status === "failed" ? "connector.unfinished" : undefined),
      };
      const base = config.PUBLIC_URL.replace(/\/$/, "");
      // Started by the phone app: the system browser has no session of ours. Hand what the provider sent back
      // to the app, which finishes with its own session (the state stays bound to the person who started it).
      const started = q.state ? await peekOAuthState(connectorDeps, q.state) : null;
      if (query.status === "failed" && q.state) {
        await abandonComposioOAuth(connectorDeps, q.state);
      }
      if (started && isAppReturn(started.returnTo)) {
        const back = started.returnTo;
        if (q.error || !q.code) return c.redirect(appOAuthRedirect(back, { error: q.error ?? "missing_code" }), 302);
        return c.redirect(appOAuthRedirect(back, { state: q.state, code: q.code }), 302);
      }
      // Started in the desktop app's window: the browser the provider opened in isn't signed in either. The app
      // opens what the provider sent back in its window, which finishes with the window's session.
      if (started && isDesktopReturn(started.returnTo)) {
        const org = started.orgId;
        if (q.error || !q.code) return c.redirect(desktopOAuthRedirect({ org, error: q.error ?? "missing_code" }), 302);
        return c.redirect(desktopOAuthRedirect({ org, state: q.state, code: q.code }), 302);
      }
      // The web app's: back where it started (its state's page) while the state can still be read, else the start.
      // A misconfigured one names which connector's app it is, for the app to say.
      const fail = (reason: string) => {
        const url = oauthFailedUrl(base, started?.returnTo ?? "/", "connector_error", reason);
        const connector = reason === "misconfigured" ? started?.connector : undefined;
        return c.redirect(connector ? `${url}&connector=${encodeURIComponent(connector)}` : url, 302);
      };
      // Composio's failed sign-in says so; any other refusal at the provider is a cancel.
      if (q.error) return fail(q.error === "connector.unfinished" ? q.error : "cancelled");
      if (!q.state || !q.code) return fail("failed");
      const user = c.get("user") ?? (await sessionUser(deps.auth, c.req.raw.headers));
      // No session in this browser: the sign-in page first, and the return finishes once signed in.
      if (!user) return c.redirect(signInPage(config.PUBLIC_URL, c.req.url), 302);
      try {
        const { connection, returnTo, outcome } = await completeOAuth(connectorDeps, user, {
          state: q.state,
          code: q.code,
        });
        await afterConnected(connection, user.id);
        const sep = returnTo.includes("?") ? "&" : "?";
        const landing = `connected=${encodeURIComponent(connection.connector)}&outcome=${outcome}`;
        return c.redirect(`${base}${returnTo}${sep}${landing}`, 302);
      } catch (error) {
        // An account's own refusals go back as their code: the app says them in the person's language.
        const reason = oauthFailure(error, ACCOUNT_REFUSALS);
        if (reason === "failed" || reason === "misconfigured") {
          const log = isExpectedError(error) ? deps.log?.warn : deps.log?.error;
          log?.("connector oauth failed", { error });
        }
        return fail(reason);
      }
    },
  );

  workspace.post(
    "/connectors/oauth/complete",
    {
      summary: "Finish an OAuth connection the phone app, the desktop app or a pasted address started (admins)",
      description:
        'The phone app opened the authorize URL in the system browser (`returnTo: "app:dougbot"`, or "app:connectors" from its older builds), or the desktop app\'s window did (`returnTo: "desktop:"` + a path); the callback handed `state` and `code` back to the app, which sends them here with its own session. The state must be this person\'s and this organization\'s, unused and not expired. `returnTo`: the path a desktop authorization lands on. `connector.misconfigured` (500, with `provider`): the provider refused this server\'s own OAuth app, reported as an error.',
      body: objectBody({ state: z.string().min(1).max(200), code: z.string().min(1).max(8192) }),
      responses: returns.object({
        connectionId: scalar.uuid,
        connector: scalar.text,
        outcome: Outcome,
        returnTo: scalar.optionalText,
      }),
    },
    async (c, { orgId }) => {
      const input = c.req.valid("json");
      const user = c.get("user");
      const started = await peekOAuthState(connectorDeps, input.state);
      // Another organization's (or an unknown) state reads as not found: nothing about it leaks.
      if (
        !started ||
        started.orgId !== orgId ||
        !(isAppReturn(started.returnTo) || isDesktopReturn(started.returnTo) || isPasteReturn(started.returnTo))
      ) {
        throw new NotFoundError("This authorization link is invalid or expired");
      }
      const { connection, returnTo, outcome } = await completeOAuth(connectorDeps, user, input);
      await afterConnected(connection, user.id);
      const landing = isDesktopReturn(returnTo)
        ? { returnTo: desktopReturnPath(returnTo) }
        : isPasteReturn(returnTo)
          ? { returnTo: pasteReturnPath(returnTo) }
          : {};
      return c.json({ connectionId: connection.id, connector: connection.connector, outcome, ...landing }, 200);
    },
  );

  workspace.get(
    "/usage/composio",
    {
      summary: "The workspace's Composio calls this month (UTC) and its cap (any member: calls, not money)",
      description:
        "Every Composio tool call counts before it is made (connectors and mailboxes, ADR 0107 §7). `limit` is `COMPOSIO_CALLS_PER_MONTH`, null with none; `month` is `YYYY-MM`.",
      responses: returns.object({ calls: scalar.integer, limit: scalar.nullableInteger, month: scalar.text }),
    },
    async (c, { orgId }, userId) => {
      const usage = await composioUsageOf(db, userId, orgId, config.COMPOSIO_CALLS_PER_MONTH);
      return c.json(usage, 200);
    },
  );

  /** A server connected by address: its tools are read; a one-click one gets our classification right away. */
  async function afterConnected(connection: Awaited<ReturnType<typeof completeOAuth>>["connection"], userId: string) {
    if (!isCustom(connection)) return;
    const judge = deps.extras?.context?.judge;
    const custom = { ...connectorDeps, judge, blobs: adapters.platformBlobs, log: deps.log };
    // Its tools come in on the first listing that works; until then, why they didn't is in the log.
    const failed = (step: string) => (error: unknown) =>
      deps.log?.warn("a new connection's tools didn't come in", {
        orgId: connection.orgId,
        connectionId: connection.id,
        step,
        error: error instanceof Error ? error.message : String(error),
      });
    await syncCustomTools(custom, connection).catch(failed("list"));
    if (presetForServer(connection.serverUrl)) {
      await acceptCustomSuggestion(connectorDeps, userId, connection.orgId, connection.id).catch(failed("accept"));
    }
  }

  // ── Agent permissions (layer 2) ───────────────────────────────────────────
  const AgentParams = OrgParams.extend({ agentId: scalar.uuid });
  workspace.get(
    "/agents/{agentId}/scopes",
    {
      summary: "What an agent may do",
      params: AgentParams,
      responses: returns.object({ scopes: z.array(Grant) }),
    },
    async (c, { orgId, agentId }, userId) => c.json({ scopes: await agentScopesFor(db, userId, orgId, agentId) }, 200),
  );

  workspace.put(
    "/agents/{agentId}/scopes",
    {
      summary: "Replace an agent's scopes (admins)",
      description: "Only scopes from the built-in list or the connected connectors' catalogs can be granted.",
      params: AgentParams,
      body: objectBody({ scopes: z.array(Grant).max(200) }),
      responses: returns.object({ scopes: z.array(Grant) }),
    },
    async (c, { orgId, agentId }, userId) => {
      await setAgentScopes(db, userId, orgId, agentId, c.req.valid("json").scopes, connectorGrantValidator);
      return c.json({ scopes: await agentScopesFor(db, userId, orgId, agentId) }, 200);
    },
  );

  return app;
}
