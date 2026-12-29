/** Agents top to bottom, leaving room for the right hand and a specialist (ADR 0148). */
export const MAX_LINE_DEPTH = 3;

type Link = { id: string; reportsToAgentId?: string | null };

/** A snapshot for one picker or ordered edit. Update both directions after each accepted change. */
export function reportingLines(team: Iterable<Link>) {
  const parent = new Map<string, string>();
  const children = new Map<string, Set<string>>();
  function move(id: string, to: string | null) {
    const from = parent.get(id);
    if (from) children.get(from)?.delete(id);
    if (!to) {
      parent.delete(id);
      return;
    }
    parent.set(id, to);
    const reports = children.get(to) ?? new Set<string>();
    reports.add(id);
    children.set(to, reports);
  }
  for (const a of team) if (a.reportsToAgentId) move(a.id, a.reportsToAgentId);

  function descendants(id: string, limit = Infinity) {
    const seen = new Set([id]);
    let level = [id];
    let height = 0;
    while (level.length && height < limit) {
      const next: string[] = [];
      for (const current of level)
        for (const child of children.get(current) ?? [])
          if (!seen.has(child)) {
            seen.add(child);
            next.push(child);
          }
      height++;
      level = next;
    }
    seen.delete(id);
    return { seen, height };
  }

  // The subtree height is the same for every target while the picker is open.
  function check(id: string) {
    const { height, seen } = descendants(id, MAX_LINE_DEPTH);
    return (to: string) => {
      if (id === to || seen.has(to)) return "loop";
      const above = new Set<string>();
      for (let at: string | undefined = to; at; at = parent.get(at)) {
        if (at === id || above.has(at)) return "loop";
        above.add(at);
        if (above.size + height > MAX_LINE_DEPTH) return "depth";
      }
      return null;
    };
  }
  return { check, move, reportsUnder: (id: string) => descendants(id).seen };
}
