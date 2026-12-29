/** Lowercase and without accents ("São Paulo" → "sao paulo"): what a search compares. */
export const fold = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

let lastQuery = "";
let lastWords: string[] = [];

/** Whether every word of `query` is in `text`, ignoring case and accents ("glm flash" finds "GLM 5.3 Flash"). */
export function matchesWords(text: string, query: string): boolean {
  if (query !== lastQuery) {
    lastQuery = query;
    lastWords = fold(query).split(/\s+/).filter(Boolean);
  }
  if (lastWords.length === 0) return true;
  const hay = fold(text);
  for (let i = 0; i < lastWords.length; i++) {
    if (!hay.includes(lastWords[i] as string)) return false;
  }
  return true;
}
