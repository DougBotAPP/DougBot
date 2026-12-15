/** Words compared without accents, case or punctuation. */
export const plain = (text: string): string =>
  text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** The same with no spaces: how a name turns into an address. */
export const squeezed = (text: string): string => plain(text).replace(/ /g, "");

export const digits = (text: string): string => text.replace(/\D/g, "");

const SMALL = new Set(["de", "da", "do", "das", "dos", "e", "em", "com", "para", "por"]);
/** Kept in capitals in a company's name. */
const CAPITALS = new Set(["LTDA", "ME", "EPP", "SA", "S/A", "MEI", "CIA", "SS", "SLU", "EIRELI"]);

/** The register writes in capitals ("MARIA DA SILVA"): a name as people write it. */
export function nameCase(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean !== clean.toUpperCase()) return clean;
  return clean
    .split(" ")
    .map((word, i) => {
      if (CAPITALS.has(word)) return word === "LTDA" ? "Ltda" : word;
      const low = word.toLowerCase();
      if (i > 0 && SMALL.has(low)) return low;
      // Initials ("JR", "TI") and codes ("3D") stay as they are.
      if (/\d/.test(word) || (word.length <= 3 && !/[aeiouáéíóúâêôãõ]/i.test(word))) return word;
      return low.replace(/(^|[-'’./&(])(\p{L})/gu, (_, a: string, b: string) => a + b.toUpperCase());
    })
    .join(" ");
}
