import { and, type Executor, eq, inArray, isNull, schema } from "@dougbot/db";
import { exposedToolName } from "../connectors/mcp";
import { GOOGLE_GMAIL_MODIFY_SCOPE } from "../connectors/native/google/oauth";
import { grantKey, toolAccess } from "../tools/scopes";
import { mailGrants } from "./accounts";

// Both Gmail toggles in ADR doug-0099 are explicit read grants. Do not copy one
// into the other. Re-evaluate the live rows on scan and again on delivery.
export async function rondaMailReaders(db: Executor, orgId: string, userId: string, ids: string[]) {
  const { mailAccounts: a, connectorConnections: c, agentScopes: s } = schema;
  const grants = await mailGrants(db, orgId, ids);
  const accounts = await db
    .select({
      id: a.id,
      connection: c.id,
      prefix: c.toolPrefix,
      scopes: c.oauthScopes,
      owner: c.ownerUserId,
      createdBy: c.createdByUserId,
      label: c.accountLabel,
      address: a.address,
    })
    .from(a)
    .innerJoin(c, and(eq(a.connectorConnectionId, c.id), eq(c.orgId, orgId)))
    .where(
      and(
        eq(a.orgId, orgId),
        inArray(a.id, ids),
        eq(a.via, "google"),
        eq(a.provider, "gmail"),
        eq(a.createdByUserId, userId),
        eq(c.connector, "google-workspace"),
        eq(c.status, "active"),
        isNull(c.revokedAt),
      ),
    );
  if (accounts.length) {
    const rows = await db
      .select({ connection: s.connectionId, agent: s.agentId, scope: s.scope })
      .from(s)
      .where(
        and(
          eq(s.orgId, orgId),
          inArray(
            s.connectionId,
            accounts.map((a) => a.connection),
          ),
        ),
      );
    for (const account of accounts) {
      const { connection, prefix, scopes, owner, createdBy, label, address } = account;
      if (
        (owner ?? createdBy) !== userId ||
        label?.trim().toLowerCase() !== address.toLowerCase() ||
        !scopes?.split(/[\s,]+/).includes(GOOGLE_GMAIL_MODIFY_SCOPE)
      )
        continue;
      const keys = new Map<string, Set<string>>();
      for (const row of rows) {
        if (row.connection !== connection) continue;
        const held = keys.get(row.agent) ?? new Set<string>();
        held.add(grantKey(connection, row.scope));
        keys.set(row.agent, held);
      }
      for (const [agent, held] of keys) {
        if (
          !["gmail_search", "gmail_read", "gmail_get_attachment"].every(
            (tool) =>
              toolAccess(held, {
                name: exposedToolName(prefix, tool),
                scope: "google-workspace:gmail.read",
                connectionId: connection,
              }) === "granted",
          )
        )
          continue;
        const byAgent = grants.get(account.id) ?? new Map<string, Set<string>>();
        byAgent.set(agent, new Set(["mail:read"]));
        grants.set(account.id, byAgent);
      }
    }
  }
  return (accountId: string, agentId: string) => grants.get(accountId)?.get(agentId)?.has("mail:read") === true;
}
