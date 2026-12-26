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

function isSpace(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  if (code === 32 || (code >= 9 && code <= 13)) return true;
  return code >= 0xa0 && /\s/.test(text[index] ?? "");
}

/**
 * A role as a message's author line shows it, beside the time (the mock's "Rosa · Design · 09:19"): its first part,
 * whole words, up to the first " e " / " and " / " y " / " & " / "," / "·" / "/" / " - " ("Design e capas" → "Design").
 * The profile and the lists keep the whole role.
 */
export function shortRole(role: string): string {
  const whole = role.trim();
  const len = whole.length;
  let cut = len;
  let i = 0;
  while (i < len) {
    const c = whole.charCodeAt(i);
    if (c === 44 || c === 0xb7 || c === 47 || c === 59) {
      cut = i;
      break;
    }
    if (isSpace(whole, i)) {
      const wsStart = i;
      while (i < len && isSpace(whole, i)) i++;
      if (i >= len) break;
      const next = whole.charCodeAt(i);
      if (next === 44 || next === 0xb7 || next === 47 || next === 59) {
        cut = wsStart;
        break;
      }
      if (
        next === 101 || // e
        next === 69 || // E
        next === 121 || // y
        next === 89 || // Y
        next === 38 || // &
        next === 45 || // -
        next === 0x2013 || // –
        next === 0x2014 // —
      ) {
        if (i + 1 < len && isSpace(whole, i + 1)) {
          cut = wsStart;
          break;
        }
      } else if (
        (next === 97 || next === 65) && // a/A
        i + 3 < len &&
        (whole.charCodeAt(i + 1) === 110 || whole.charCodeAt(i + 1) === 78) && // n/N
        (whole.charCodeAt(i + 2) === 100 || whole.charCodeAt(i + 2) === 68) && // d/D
        isSpace(whole, i + 3)
      ) {
        cut = wsStart;
        break;
      }
      continue;
    }
    i++;
  }
  const first = whole.slice(0, cut).trim();
  return first.length >= 2 ? first : whole;
}
