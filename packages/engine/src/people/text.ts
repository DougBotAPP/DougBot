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

const isWordChar = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;

/** Equivalent to `.replace(/\S+@\S+\.\w+/g, " ")` in O(n) without regex backtracking. */
function stripEmails(text: string): string {
  if (!text.includes("@")) return text;
  return text.replace(/\S+/g, (token) => {
    const at = token.indexOf("@", 1);
    if (at < 0) return token;
    let dot = -1;
    for (let i = token.length - 2; i >= at + 2; i--) {
      if (token.charCodeAt(i) === 46 /* . */ && isWordChar(token.charCodeAt(i + 1))) {
        dot = i;
        break;
      }
    }
    if (dot < 0) return token;
    let end = dot + 2;
    while (end < token.length && isWordChar(token.charCodeAt(end))) end++;
    return ` ${token.slice(end)}`;
  });
}

/**
 * A name without a person's tax number, however it is written: whole, with its marks, or masked. The register puts
 * one after the name of many people who are their own business.
 */
export const withoutCpf = (name: string): string =>
  name
    .replace(/\d{3}[. ]\d{3}[. ]\d{3}[-/ ]?\d{2}/g, " ")
    .replace(/[\d*.-]+/g, (t) => (t.includes("**") ? " " : t))
    .replace(/\d{8,}(?:-\d{2})?/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** A name for the index, which holds no way to reach anyone: some register a mailbox or a phone as their trade name. */
export const nameAlone = (name: string): string =>
  stripEmails(withoutCpf(name))
    .replace(/(?:\(?\d{2}\)?[ .-]*)?(?:9[ .-]?)?\d{4}[ .-]\d{4}(?!\d)/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/**
 * The trade name of someone who is their own business, or "" when it is missing or is the person's name: every word
 * of it theirs, or two of their names in it.
 */
export function tradeNameOnly(trade: string, person: string): string {
  const clean = withoutCpf(trade);
  const own = new Set(plain(withoutCpf(person)).split(" "));
  const words = plain(clean).split(" ");
  if (plain(clean).length < 2 || words.every((w) => own.has(w))) return "";
  return words.filter((w) => w.length > 2 && own.has(w)).length > 1 ? "" : clean;
}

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
