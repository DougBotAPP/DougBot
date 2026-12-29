type Room = { name: string; displayName?: string | null };
type Client = { client: string; name?: string | null };
type Portal = { team: boolean; portalOn: boolean; clients: readonly Client[] | undefined; failed: boolean };

// "Café Aurora" and "cafe-aurora" read alike. Keep the two fields separate so a match can't span their boundary.
const plain = (s?: string | null) =>
  s
    ?.normalize("NFD")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "") ?? "";
const names = (room: Room) => [plain(room.name), plain(room.displayName)];
const keys = (c: Client) => [plain(c.client), plain(c.name)].filter((k) => k.length >= 3);

/** The conversation header takes the first matching client in portal order. */
export function clientRoomOf<C extends Client>(room: Room, clients: readonly C[]): C | null {
  const here = names(room);
  return clients.find((c) => keys(c).some((k) => here.some((h) => h.includes(k)))) ?? null;
}

/** The reverse lookup for a change request takes the first matching channel in workspace order. */
export function roomForClient<C extends Room>(rooms: readonly C[] | undefined, client: Client): C | null {
  const matches = roomMatcher([client]);
  return rooms?.find(matches) ?? null;
}

// A list needs only membership. Index each client's keys on first use, stopping at the first hit.
// Later rows probe only the key lengths seen so far before continuing with any remaining clients.
function roomMatcher(clients: readonly Client[]) {
  const seen = new Set<string>(),
    sizes = new Set<number>();
  let next = 0;
  const indexed = (s: string) => {
    for (const n of sizes) for (let i = 0; i <= s.length - n; i++) if (seen.has(s.slice(i, i + n))) return true;
    return false;
  };
  return (room: Room) => {
    if (!clients.length) return false;
    const here = names(room);
    if (here.some(indexed)) return true;
    while (next < clients.length) {
      const client = clients[next++];
      if (!client) continue;
      const terms = keys(client);
      for (const k of terms) {
        seen.add(k);
        sizes.add(k.length);
      }
      if (terms.some((k) => here.some((h) => h.includes(k)))) return true;
    }
    return false;
  };
}

/** While loading, keep the current order under a pending title. Ignore stale cache data when the portal is off. */
function portalRooms(at: Portal) {
  const enabled = at.team && at.portalOn;
  const known = !enabled || at.clients !== undefined || at.failed;
  return { known, matches: roomMatcher(enabled ? (at.clients ?? []) : []) };
}

export function groupsAreClients(channels: readonly Room[], at: Portal) {
  const { known, matches } = portalRooms(at);
  return !known || channels.some(matches);
}

/** Classify once for both the list order and the faces on individual rows. */
export function clientRooms<C extends Room>(channels: readonly C[], at: Portal) {
  const { known, matches } = portalRooms(at);
  const clients = new Set(channels.filter(matches));
  const isClientRoom = (c: C) => clients.has(c);
  const split = (rows: C[], limit = Infinity) => {
    const rooms: C[] = [],
      groups: C[] = [];
    for (const row of rows) {
      const list = !known || isClientRoom(row) ? rooms : groups;
      if (list.length < limit) list.push(row);
      if (rooms.length === limit && groups.length === limit) break;
    }
    return [rooms, groups] as const;
  };
  return { known, isClientRoom, split, any: clients.size > 0 };
}
