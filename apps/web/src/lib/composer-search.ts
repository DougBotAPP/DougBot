/** The editors promote prefixes. Chat keeps the server's order, even for an exact match. */
export function wikiSuggestions<T extends { title: string }>(
  pages: readonly T[],
  raw: string,
  order: "prefix" | "source" = "prefix",
): T[] {
  const q = raw.trim().toLowerCase();
  if (!q) return pages.slice(0, 8);
  const first: T[] = [],
    other: T[] = [];
  for (const page of pages) {
    const at = page.title.toLowerCase().indexOf(q);
    if (at < 0) continue;
    if (at === 0 || order === "source") {
      first.push(page);
      if (first.length === 8) return first;
    } else if (other.length < 8) other.push(page);
  }
  return first.concat(other.slice(0, 8 - first.length));
}

export function skillSuggestions<T extends { name: string; description: string; enabled?: boolean }>(
  skills: readonly T[],
  raw: string,
  scope: "agent" | "org",
  limit: 8 | 12,
): T[] {
  const q = raw.trim().toLowerCase();
  const found: T[] = [];
  for (const skill of skills) {
    if (scope === "agent" && !skill.enabled) continue;
    if (!q || skill.name.toLowerCase().includes(q) || skill.description.toLowerCase().includes(q)) {
      found.push(skill);
      if (found.length === limit) break;
    }
  }
  return found;
}
