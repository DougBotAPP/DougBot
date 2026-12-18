import { and, eq, isNull, schema, sql } from "@dougbot/db";
import { googleAccessAllowed } from "@dougbot/ui/google-bundles";
import { grantBrowserProfile, onSingleModeMachine } from "../browser/profiles";
import { CONNECTOR_CATALOG } from "../connectors/catalog";
import {
  ALL_TOOLS,
  BUILTIN_SCOPES,
  CONNECTOR_ALL,
  grantedScopeKeys,
  grantKey,
  grantScopes,
  impliedByWrite,
  isPrivateConnectorScope,
  mailConnectionIds,
  NOT_IN_ALL,
} from "./scopes";
import type { ToolContext, ToolDefinition, ToolSource } from "./types";

export const REQUEST_PERMISSION_TOOL = "request_permission";

/** `request_permission`'s id of one private scope of a connection (`connector:<id>:gmail.read`). */
export const privatePermissionId = (connectionId: string, scope: string) => `connector:${connectionId}:${scope}`;

/**
 * The permission `request_permission` would grant for a tool: its built-in scope, its connection's private scope
 * (Gmail), or its whole connection.
 */
export function permissionIdOf(tool: { connectionId?: string | null; scope: string }) {
  if (!tool.connectionId) return tool.scope;
  if (isPrivateConnectorScope(tool.scope))
    return privatePermissionId(tool.connectionId, tool.scope.slice(tool.scope.indexOf(":") + 1));
  return `connector:${tool.connectionId}`;
}

export interface MissingPermission {
  /** A built-in scope (`browser:use`) or `connector:<connectionId>`. */
  id: string;
  label: string;
  connectionId: string | null;
  scope: string;
  /** A browser profile of the workspace (ADR 0110): granted on its own, never through "all tools". */
  profileId?: string;
}

/**
 * What the agent could still be given: built-in scopes it doesn't hold (nor
 * through "all tools" or a write scope), the org's connectors it has no
 * grant on at all (mailboxes and databases have their own screens), and each
 * private scope of a team connection it lacks (Gmail on a Google sign-in, which
 * neither "all tools" nor the whole connection ever covers:
 * docs/adr/doug-0099-native-google-workspace.md, addendum 2026-12-17), as
 * `connector:<id>:<scope>`, only where the connection's sign-in allows it: Gmail
 * on a sign-in without it is never offered, since turning it on would give no
 * tool (the sign-in is widened first, through `request_connection`). A private
 * grant alone doesn't hold the connection: the rest of it is still offered.
 */
export async function missingPermissions(ctx: Pick<ToolContext, "db" | "orgId" | "agentId">) {
  const granted = await grantedScopeKeys(ctx.db, ctx.orgId, ctx.agentId);
  const all = granted.has(grantKey(null, ALL_TOOLS));
  const out: MissingPermission[] = [];
  for (const [scope, info] of Object.entries(BUILTIN_SCOPES)) {
    if (granted.has(grantKey(null, scope))) continue;
    const write = impliedByWrite(scope);
    if (write && granted.has(grantKey(null, write))) continue;
    if (all && !NOT_IN_ALL.has(scope)) continue;
    out.push({ id: scope, label: info.label, connectionId: null, scope });
  }
  const connections = await ctx.db
    .select({
      id: schema.connectorConnections.id,
      label: schema.connectorConnections.label,
      connector: schema.connectorConnections.connector,
      oauthScopes: schema.connectorConnections.oauthScopes,
    })
    .from(schema.connectorConnections)
    .where(
      and(
        eq(schema.connectorConnections.orgId, ctx.orgId),
        isNull(schema.connectorConnections.revokedAt),
        // A person's own connection reaches an agent only from that person, never through a card.
        isNull(schema.connectorConnections.ownerUserId),
      ),
    );
  const own = await mailConnectionIds(
    ctx.db,
    ctx.orgId,
    connections.map((c) => c.id),
  );
  const held = new Set(
    [...granted].filter((k) => !isPrivateConnectorScope(k.slice(k.indexOf("|") + 1))).map((k) => k.split("|")[0]),
  );
  for (const c of connections) {
    if (own.has(c.id)) continue;
    if (!held.has(c.id) && !all)
      out.push({ id: `connector:${c.id}`, label: c.label, connectionId: c.id, scope: CONNECTOR_ALL });
    for (const [id, info] of Object.entries(CONNECTOR_CATALOG[c.connector]?.scopes ?? {})) {
      const scope = `${c.connector}:${id}`;
      if (!isPrivateConnectorScope(scope) || granted.has(grantKey(c.id, scope))) continue;
      // A sign-in we don't know the scopes of asked for everything (made before they were recorded).
      if (c.oauthScopes !== null && !googleAccessAllowed(id, c.oauthScopes)) continue;
      out.push({ id: privatePermissionId(c.id, id), label: `${c.label}: ${info.label}`, connectionId: c.id, scope });
    }
  }
  const { browserProfiles: p, browserProfileGrants: g } = schema;
  const profiles = await ctx.db
    .select({ id: p.id, name: p.name })
    .from(p)
    .where(
      and(
        eq(p.orgId, ctx.orgId),
        isNull(p.deletedAt),
        onSingleModeMachine,
        sql`not exists (select 1 from ${g} where ${g.profileId} = ${p.id} and ${g.agentId} = ${ctx.agentId})`,
      ),
    );
  for (const pr of profiles) {
    out.push({
      id: `browser-profile:${pr.id}`,
      label: `Browser profile "${pr.name}"`,
      connectionId: null,
      scope: "",
      profileId: pr.id,
    });
  }
  return out;
}

/**
 * `request_permission`: an agent that lacks something a request needs asks
 * for it instead of failing. Always an approval (the existing card, "Esperando
 * você", push); approving turns it on for the agent (a connector: all its
 * tools, sensitive ones still ask every time). Only those who give it access on the agent's page decide
 * (`decidingKeys` in approvals.ts), and the grant is theirs. Always listed (an
 * approved card still finds it once nothing is missing), with what is.
 */
export function createPermissionToolSource(): ToolSource {
  return {
    name: "permissions",
    async tools(ctx) {
      const missing = await missingPermissions(ctx).catch(() => []);
      const labels = new Map(missing.map((m) => [m.id, m.label]));
      const tool: ToolDefinition = {
        name: REQUEST_PERMISSION_TOOL,
        description: `Ask a person to turn on something you don't have yet, when the request needs it: instead of giving up, working around it or telling the person to do it themselves. A card asks an admin; your turn pauses until they decide. ${
          missing.length
            ? `Not yet on for you: ${missing.map((m) => `${m.id} (${m.label})`).join("; ")}.`
            : "Everything you can be given is already on."
        }${labels.has("issues:write") ? " A task goes on our board: ask for issues:write, never make it in another tool the person didn't name." : ""}`,
        scope: "",
        sensitive: true,
        inputSchema: {
          type: "object",
          properties: {
            permission: missing.length
              ? { type: "string", enum: missing.map((m) => m.id) }
              : { type: "string", maxLength: 200 },
          },
          required: ["permission"],
          additionalProperties: false,
        },
        describe(input) {
          const id = String(input.permission ?? "");
          return { title: `Turn on: ${labels.get(id) ?? id}` };
        },
        async execute(input, c) {
          const id = String(input.permission ?? "");
          // Read again: it may have been turned on (or the connector removed) while the card waited.
          const wanted = (await missingPermissions(c)).find((m) => m.id === id);
          if (!wanted)
            return {
              content: `Nothing to turn on: ${labels.get(id) ?? id} is already on for you, or no longer exists.`,
            };
          // The person who approved the card gave it, as on the agent's page.
          const [approval] = await c.db
            .select({ by: schema.approvals.decidedByUserId })
            .from(schema.approvals)
            .where(and(eq(schema.approvals.runId, c.runId), eq(schema.approvals.toolUseId, c.toolUseId ?? "")));
          const by = approval?.by ?? null;
          if (wanted.profileId) {
            await grantBrowserProfile(
              c.db,
              c.orgId,
              wanted.profileId,
              c.agentId,
              by ? { type: "person", id: by } : { type: "agent", id: c.agentId },
            );
            return {
              content: `Turned on: ${wanted.label}. Switch to it with browser_profile; carry on with the request.`,
            };
          }
          await grantScopes(c.db, c.orgId, c.agentId, [{ connectionId: wanted.connectionId, scope: wanted.scope }], by);
          return {
            content: `Turned on: ${wanted.label}. Its tools are yours from your next step; carry on with the request.`,
          };
        },
      };
      return [tool];
    },
  };
}
