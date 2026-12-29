/**
 * Lower-case accent folding alphabet shared by `EXTRA_COLUMNS` FTS expression indexes and SQL search queries so
 * Postgres matches the expression index AST identically (`translate(lower(...), ACCENTED, PLAIN)`).
 * Upper case is included because `lower` leaves accented capitals unchanged under the C locale; the trailing
 * combining marks are dropped by `translate` because `PLAIN` is shorter than `ACCENTED`.
 */
export const SEARCH_NORMAL_ACCENTED =
  "áàâãäåéèêëíìîïóòôõöúùûüçñÁÀÂÃÄÅÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ\u0300\u0301\u0302\u0303\u0308\u030a\u0327";
export const SEARCH_NORMAL_PLAIN = "aaaaaaeeeeiiiiooooouuuucnaaaaaaeeeeiiiiooooouuuucn";
