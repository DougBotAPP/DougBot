import { sql } from "@dougbot/db";

/** Lower case without accents: the same in TypeScript and in SQL (`normalSql`), so `ilike` needs no extension. */
// Upper case too: `lower` leaves accented capitals alone under the C locale.
// Extra characters at the end of translate's input alphabet are dropped: the decomposed accents below.
const ACCENTED = "áàâãäåéèêëíìîïóòôõöúùûüçñÁÀÂÃÄÅÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ\u0300\u0301\u0302\u0303\u0308\u030a\u0327";
const PLAIN = "aaaaaaeeeeiiiiooooouuuucnaaaaaaeeeeiiiiooooouuuucn";
export const normalOf = (v: string) => v.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
export const normalSql = (column: ReturnType<typeof sql>) => sql`translate(lower(${column}), ${ACCENTED}, ${PLAIN})`;

// For long notes, let Postgres match the few letters in an identifier instead of
// translating every character in the note. Use the same alphabet as normalSql,
// including decomposed accents and upper case under the C locale.
const marks = ACCENTED.slice(PLAIN.length);
const variants = new Map<string, string>();
for (const [i, letter] of [...PLAIN].entries()) {
  variants.set(letter, (variants.get(letter) ?? "") + ACCENTED[i]);
}
const separator = `[^[:alnum:]_${ACCENTED}]`;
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
