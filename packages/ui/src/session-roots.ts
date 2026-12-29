/** The server and local previews use the same tab identity (doug-0056). */
export const FIRST_SESSION_KEY = "first";
export const SPANS_KEPT = 8;

type Node = {
  id: string | null;
  continuesId: string | null;
  spans: readonly { from: string }[];
  pending?: boolean;
  startedAt?: string | Date;
  iso?: string;
};

// A stretch saved by an earlier release has only milliseconds. Normalize UTC
// strings before comparing them so the trailing Z does not sort after a digit.
export function micros(iso: string) {
  if (iso.length >= 27 || iso.length < 20 || !iso.endsWith("Z")) return iso;
  if (iso.length === 20) return `${iso.slice(0, -1)}.000000Z`;
  return iso[19] === "." ? `${iso.slice(0, -1).padEnd(26, "0")}Z` : iso;
}

/** Equal-width UTC timestamps already sort chronologically, including sub-millisecond digits. */
export function compareUtc(a: string, b: string) {
  if (a.length !== b.length) {
    a = micros(a);
    b = micros(b);
  }
  return a === b ? 0 : a < b ? -1 : 1;
}

type Start = Pick<Node, "id" | "iso" | "startedAt">;
export function compareSessionStarts(a: Start, b: Start) {
  // The initial session displays its first message time, which can be a late reply.
  if (a.id === null || b.id === null) return Number(b.id === null) - Number(a.id === null);
  const x = a.iso ?? a.startedAt;
  const y = b.iso ?? b.startedAt;
  const ms = (at: Start["startedAt"]) => {
    const value = at ? +new Date(at) : Infinity;
    return Number.isFinite(value) ? value : Infinity;
  };
  const fraction = (at: Start["startedAt"]) =>
    typeof at === "string" ? Number(/\.\d{3}(\d{1,3})/.exec(at)?.[1]?.padEnd(3, "0") ?? 0) : 0;
  return ms(x) - ms(y) || fraction(x) - fraction(y) || (a.id ?? "").localeCompare(b.id ?? "");
}

export interface SessionSpan {
  from: string;
  until: string;
  skip?: string[];
  late?: string[];
}

type Visit = {
  id: string | null;
  startedAt: string;
  endedAt: string | null;
  spans: SessionSpan[];
  heldRunIds: string[];
  ownMessages?: number;
  messages: number;
};

/** Empty visits must not displace real history from the eight saved stretches. */
export function reopenedSpans(visit: Visit, late: string[], now: string): SessionSpan[] {
  const first = visit.id === null;
  if (!first && (visit.ownMessages ?? visit.messages) === 0 && !late.length) return [...visit.spans];
  const skip = first ? [] : visit.heldRunIds;
  return [
    ...(first ? [] : visit.spans),
    {
      from: first ? new Date(0).toISOString() : visit.startedAt,
      until: visit.endedAt ?? now,
      ...(skip.length ? { skip: [...skip] } : {}),
      ...(late.length ? { late: [...late] } : {}),
    },
  ];
}

/** The first committed continuation inherits the tab. Other forks start new tabs.
 * A local preview follows its target without competing with committed children. */
export function tabResolver(rows: readonly Node[], extra?: Node) {
  const byId = new Map<string, Node>();
  for (const row of rows) if (row.id) byId.set(row.id, row);
  if (extra?.id && !byId.has(extra.id)) byId.set(extra.id, extra);
  function parent(row: Node) {
    if (row.continuesId && byId.has(row.continuesId)) return row.continuesId;
    return row.spans.some((span) => Date.parse(span.from) === 0) ? FIRST_SESSION_KEY : row.continuesId;
  }
  const primary = new Map<string, Node>();
  for (const row of byId.values()) {
    if (row.pending) continue;
    const key = parent(row);
    if (!key) continue;
    const kept = primary.get(key);
    if (!kept || compareSessionStarts(row, kept) < 0) primary.set(key, row);
  }
  const roots = new Map<Node, string>();
  return (row: Node): string => {
    const path = new Set<Node>();
    let node = row;
    let key: string;
    for (;;) {
      if (!node.id) return FIRST_SESSION_KEY;
      if (path.has(node)) return node.id;
      const hit = roots.get(node);
      if (hit) {
        key = hit;
        break;
      }
      path.add(node);
      const id = parent(node);
      if (!id || (!node.pending && primary.has(id) && primary.get(id)?.id !== node.id)) {
        key = node.id;
        break;
      }
      const next = byId.get(id);
      if (!next) {
        key = id;
        break;
      }
      node = next;
    }
    for (const entry of path) roots.set(entry, key);
    return key;
  };
}
