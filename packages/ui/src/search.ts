/** Lowercase and without accents ("São Paulo" → "sao paulo"): what a search compares. */
export const fold = (s: string) =>
  /^[ -~]*$/.test(s) ? s.toLowerCase() : s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

/** Split once for every row in a list. A blank query matches everything. */
export function wordMatcher(query: string) {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return () => true;
  return (text: string) => {
    const hay = fold(text);
    return words.every((word) => hay.includes(word));
  };
}

export const matchesWords = (text: string, query: string) => wordMatcher(query)(text);
