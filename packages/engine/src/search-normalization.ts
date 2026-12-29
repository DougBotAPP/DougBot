import { SEARCH_NORMAL_ACCENTED, SEARCH_NORMAL_PLAIN, sql } from "@dougbot/db";

/** Lower case without accents: the same in TypeScript and in SQL (`normalSql`), so `ilike` needs no extension. */
export const normalOf = (v: string) => v.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
export const normalSql = (column: ReturnType<typeof sql>) =>
  sql`translate(lower(${column}), ${SEARCH_NORMAL_ACCENTED}, ${SEARCH_NORMAL_PLAIN})`;
/**
 * Constant-literal `translate(lower(...))` matching `EXTRA_COLUMNS` expression indexes (Postgres only matches an
 * expression index when the query AST contains the same literal constants rather than bound parameters).
 */
export const normalLiteralSql = (expr: ReturnType<typeof sql>) =>
  sql`translate(lower(${expr}), '${sql.raw(SEARCH_NORMAL_ACCENTED)}', '${sql.raw(SEARCH_NORMAL_PLAIN)}')`;

// For long notes, let Postgres match the few letters in an identifier instead of
// translating every character in the note. Use the same alphabet as normalSql,
// including decomposed accents and upper case under the C locale.
const marks = SEARCH_NORMAL_ACCENTED.slice(SEARCH_NORMAL_PLAIN.length);
const variants = new Map<string, string>();
for (const [i, letter] of [...SEARCH_NORMAL_PLAIN].entries()) {
  variants.set(letter, (variants.get(letter) ?? "") + SEARCH_NORMAL_ACCENTED[i]);
}
const separator = `[^[:alnum:]_${SEARCH_NORMAL_ACCENTED}]`;
export function numberedNamePattern(names: readonly string[]) {
  const patterns = names.map((name) => {
    if (!/^[a-z]{2,16}-?\d{1,12}$/.test(name)) throw new Error("Invalid numbered name");
    return name.replace(/[a-z]/g, (c) => {
      const accents = variants.get(c);
      return accents ? `[${c}${c.toUpperCase()}${accents}][${marks}]*` : `[${c}${c.toUpperCase()}]`;
    });
  });
  // substring returns the first capturing group, excluding the surrounding separators.
  return `(?:^|${separator})(${patterns.join("|")})(?:$|${separator})`;
}
