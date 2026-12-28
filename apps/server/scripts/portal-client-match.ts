/** A portal client as `portal-client-logo.ts` finds it: its id and the name the team gave it, if any. */
export interface NamedClient {
  id: string;
  name: string | null;
}

/** Lower case, no accents, letters and digits only: "Globex Inc." and "globex-inc" read the same. */
export const plainName = (s: string) =>
  s
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");

/**
 * The one client `wanted` names: its shown name or its id, ignoring case, accents and punctuation; failing that, the one
 * whose name or id starts with it. Throws, listing the clients, when it names none or several.
 */
export function matchPortalClient(clients: readonly NamedClient[], wanted: string): NamedClient {
  const key = plainName(wanted);
  const exact: NamedClient[] = [];
  const start: NamedClient[] = [];
  for (const c of clients) {
    const idKey = plainName(c.id);
    const nameKey = c.name ? plainName(c.name) : null;
    if (idKey === key || nameKey === key) {
      exact.push(c);
    } else if (exact.length === 0 && (idKey.startsWith(key) || (nameKey !== null && nameKey.startsWith(key)))) {
      start.push(c);
    }
  }
  if (exact.length === 1 && exact[0]) return exact[0];
  if (exact.length === 0 && start.length === 1 && start[0]) return start[0];
  const total = exact.length > 0 ? exact.length : start.length;
  const seen = clients.map((c) => (c.name ? `${c.name} (${c.id})` : c.id)).join(", ");
  throw new Error(`"${wanted}" is ${total > 0 ? "more than one client" : "no client"}: ${seen}`);
}
