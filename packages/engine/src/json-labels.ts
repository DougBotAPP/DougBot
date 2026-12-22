/** A direct request for one label per item from an explicit list of simple names.
 * The choices stay in the person's message. Never put them into instructions. */
export function jsonLabels(request: string) {
  if (!/\bjson\b/i.test(request)) return;
  const [list, other] = request.matchAll(
    /(?:^|[.?!;\n])[ \t]*use (?:um r[oó]tulo por \p{L}+ entre|one label per \p{L}+ (?:from|among)) ([^.!?;\n()]{3,512})(?=[ \t]*(?:\([^()\n]{1,80}\))?[.?!;\n]|$)/giu,
  );
  if (!list?.[1] || other) return;
  const names = list[1].trim().split(/\s*,\s*(?:(?:and|or|ou|e)\s+)?|\s+(?:and|or|ou|e)\s+/iu);
  if (names.length < 2 || !names.every((name) => /^[\p{L}_][\p{L}\p{M}\d_-]{0,39}$/u.test(name))) return;
  const choices = new Set(names);
  return choices.size === names.length ? choices : undefined;
}

/** Only membership in the requested set is decidable here. Leave the classification to the agent. */
export function invalidLabel(request: string, reply: string) {
  if (!/^\s*\{/.test(reply)) return;
  const names = jsonLabels(request);
  if (!names) return;
  try {
    const data = JSON.parse(reply);
    const [values, other] = Object.entries(data)
      .filter(([key]) => /^(?:classes|labels|r[oó]tulos)$/iu.test(key))
      .map(([, value]) => value);
    if (other !== undefined || !Array.isArray(values) || !values.every((v) => typeof v === "string")) return;
    const index = values.findIndex((v) => !names.has(v));
    if (index >= 0) return index + 1;
  } catch {
    // A partial answer has no reliable field positions.
  }
}
