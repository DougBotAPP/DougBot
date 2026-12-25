import { sql } from "@dougbot/db";

/** Lower case without accents: the same in TypeScript and in SQL (`normalSql`), so `ilike` needs no extension. */
// Upper case too: `lower` leaves accented capitals alone under the C locale.
// Extra characters at the end of translate's input alphabet are dropped: the decomposed accents below.
const ACCENTED = "áàâãäåéèêëíìîïóòôõöúùûüçñÁÀÂÃÄÅÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ\u0300\u0301\u0302\u0303\u0308\u030a\u0327";
const PLAIN = "aaaaaaeeeeiiiiooooouuuucnaaaaaaeeeeiiiiooooouuuucn";
export const normalOf = (v: string) => v.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
export const normalSql = (column: ReturnType<typeof sql>) => sql`translate(lower(${column}), ${ACCENTED}, ${PLAIN})`;
