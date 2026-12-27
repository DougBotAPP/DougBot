import { and, type Executor, eq, inArray, isNull, schema } from "@dougbot/db";
import { exposedToolName } from "../connectors/mcp";
import { GOOGLE_GMAIL_MODIFY_SCOPE } from "../connectors/native/google/oauth";
import { grantKey, toolAccess } from "../tools/scopes";
import { mailGrants } from "./accounts";

const GMAIL_READ_TOOLS = ["gmail_search", "gmail_read", "gmail_get_attachment"] as const;

// Both Gmail toggles in ADR doug-0099 are explicit read grants. Do not copy one
// into the other. Re-evaluate the live rows on scan and again on delivery.
export async function rondaMailReaders(db: Executor, orgId: string, userId: string, ids: string[]) {
  if (ids.length === 0) return () => false;
  const { mailAccounts: a, connectorConnections: c, agentScopes: s } = schema;
  const [grants, accounts] = await Promise.all([
    mailGrants(db, orgId, ids),
    db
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
      ),
  ]);
  const eligible = accounts.filter(
    ({ scopes, owner, createdBy, label, address }) =>
      (owner ?? createdBy) === userId &&
      label?.trim().toLowerCase() === address.toLowerCase() &&
      Boolean(scopes?.split(/[\s,]+/).includes(GOOGLE_GMAIL_MODIFY_SCOPE)),
  );
  if (eligible.length > 0) {
    const connectionIds = [...new Set(eligible.map((item) => item.connection))];
    const rows = await db
      .select({ connection: s.connectionId, agent: s.agentId, scope: s.scope })
      .from(s)
      .where(and(eq(s.orgId, orgId), inArray(s.connectionId, connectionIds)));
    const keysByConnection = new Map<string, Map<string, Set<string>>>();
    for (const row of rows) {
      if (!row.connection) continue;
      let byAgent = keysByConnection.get(row.connection);
      if (!byAgent) {
        byAgent = new Map();
        keysByConnection.set(row.connection, byAgent);
      }
      let held = byAgent.get(row.agent);
      if (!held) {
        held = new Set();
        byAgent.set(row.agent, held);
      }
      held.add(grantKey(row.connection, row.scope));
    }
    for (const account of eligible) {
      const keys = keysByConnection.get(account.connection);
      if (!keys) continue;
      for (const [agent, held] of keys) {
        if (
          !GMAIL_READ_TOOLS.every(
            (tool) =>
              toolAccess(held, {
                name: exposedToolName(account.prefix, tool),
                scope: "google-workspace:gmail.read",
                connectionId: account.connection,
              }) === "granted",
          )
        )
          continue;
        let byAgent = grants.get(account.id);
        if (!byAgent) {
          byAgent = new Map();
          grants.set(account.id, byAgent);
        }
        byAgent.set(agent, new Set(["mail:read"]));
      }
    }
  }
  return (accountId: string, agentId: string) => grants.get(accountId)?.get(agentId)?.has("mail:read") === true;
}
