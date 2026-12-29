/**
 * Who is online in an organization. Ephemeral and write-heavy, so it never
 * goes to Postgres in the default build. Core: in-memory (accurate for a single
 * instance). Cloud: Redis with TTL.
 */
export interface Presence {
  connect(orgId: string, userId: string, connectionId: string): Promise<void>;
  disconnect(orgId: string, userId: string, connectionId: string): Promise<void>;
  /** User ids with at least one open connection. */
  online(orgId: string): Promise<string[]>;
  /** O(1) check whether a specific user has at least one open connection in `orgId`. Optional for custom adapters. */
  has?(orgId: string, userId: string): Promise<boolean>;
}

/** O(1) presence lookup when the adapter implements `has`, falling back to `online(orgId).includes(userId)`. */
export async function isPresenceConnected(presence: Presence, orgId: string, userId: string): Promise<boolean> {
  if (presence.has) return presence.has(orgId, userId);
  return (await presence.online(orgId)).includes(userId);
}

export function createMemoryPresence(): Presence {
  const orgs = new Map<string, Map<string, Set<string>>>();
  return {
    async connect(orgId, userId, connectionId) {
      let users = orgs.get(orgId);
      if (!users) {
        users = new Map<string, Set<string>>();
        orgs.set(orgId, users);
      }
      let conns = users.get(userId);
      if (!conns) {
        conns = new Set<string>();
        users.set(userId, conns);
      }
      conns.add(connectionId);
    },
    async disconnect(orgId, userId, connectionId) {
      const users = orgs.get(orgId);
      if (!users) return;
      const conns = users.get(userId);
      if (!conns) return;
      conns.delete(connectionId);
      if (conns.size === 0) {
        users.delete(userId);
        if (users.size === 0) orgs.delete(orgId);
      }
    },
    async online(orgId) {
      return [...(orgs.get(orgId)?.keys() ?? [])].sort();
    },
    async has(orgId, userId) {
      const conns = orgs.get(orgId)?.get(userId);
      return conns !== undefined && conns.size > 0;
    },
  };
}
