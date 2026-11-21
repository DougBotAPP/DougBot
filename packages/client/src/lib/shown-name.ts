/**
 * A name as the screens show it (docs/adr/doug-0055-redesign-vidro.md): a team's agents are often named in capitals
 * ("ROSA", the Doug team's habit), which the redesign shows as a name ("Rosa"). Only a name wholly in capitals and
 * longer than an acronym changes; handles, mentions and the stored name stay as they are.
 */
export function shownName(name: string): string {
  const letters = name.replace(/[^\p{L}]/gu, "");
  if (letters.length < 4 || letters !== letters.toLocaleUpperCase()) return name;
  return name
    .toLocaleLowerCase()
    .replace(/(^|[\s-])(\p{L})/gu, (_m, sep: string, ch: string) => `${sep}${ch.toLocaleUpperCase()}`);
}
