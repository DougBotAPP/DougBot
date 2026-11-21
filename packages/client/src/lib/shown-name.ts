/**
 * A name as the screens show it (docs/adr/doug-0055-redesign-vidro.md): a team's agents are often named in capitals
 * ("ROSA", the Doug team's habit), which the redesign shows as a name ("Rosa", "MAX" as "Max"). Only a name wholly in
 * capitals of three letters or more changes (two, as "IA", read as an acronym); handles, mentions and the stored name
 * stay as they are.
 */
export function shownName(name: string): string {
  const letters = name.replace(/[^\p{L}]/gu, "");
  if (letters.length < 3 || letters !== letters.toLocaleUpperCase()) return name;
  return name
    .toLocaleLowerCase()
    .replace(/(^|[\s-])(\p{L})/gu, (_m, sep: string, ch: string) => `${sep}${ch.toLocaleUpperCase()}`);
}

/**
 * A line that names agents in capitals ("MARK · radar", a routine named for its agent) with each of those names as
 * `shownName` shows it ("Mark · radar"); only whole words that are one of `names` in capitals change.
 */
export function shownNamesIn(text: string, names: readonly string[]): string {
  const caps = new Set(names.map((n) => n.trim()).filter((n) => n && n === n.toLocaleUpperCase()));
  if (caps.size === 0) return text;
  return text.replace(/[\p{L}][\p{L}\p{M}'-]*/gu, (word) => (caps.has(word) ? shownName(word) : word));
}
