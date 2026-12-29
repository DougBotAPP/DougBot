/**
 * A company's number: twelve digits or capital letters (letters since July 2026) and two digits that check them. The
 * same arithmetic covers both: each character counts as its ASCII code less 48.
 */

const RE_SEP = /[\s./-]/g;
const RE_DIGITS = /(?<![\d./-])\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}(?!\d)/g;
const RE_ALNUM = /(?<![\w./-])[\dA-Z]{2}\.[\dA-Z]{3}\.[\dA-Z]{3}\/[\dA-Z]{4}-\d{2}(?!\w)/g;

function checkDigit(c: string, n: number): number {
  let sum = 0;
  for (let i = 0, w = n - 7; i < n; i++) {
    sum += (c.charCodeAt(i) - 48) * w;
    w = w === 2 ? 9 : w - 1;
  }
  const r = sum % 11;
  return r < 2 ? 0 : 11 - r;
}

/** The number alone, "12.ABC.345/01DE-35" as "12ABC34501DE35"; null when it isn't written as one or doesn't check. */
export function cnpjOf(raw: string): string | null {
  if (raw.length === 14 && isCnpj(raw)) return raw;
  const c = raw.toUpperCase().replace(RE_SEP, "");
  return isCnpj(c) ? c : null;
}

/** Whether these fourteen characters are a company's number. */
export function isCnpj(c: string): boolean {
  if (c.length !== 14) return false;
  const first = c.charCodeAt(0);
  let allSame = true;
  for (let i = 0; i < 12; i++) {
    const code = c.charCodeAt(i);
    if (!((code >= 48 && code <= 57) || (code >= 65 && code <= 90))) return false;
    if (code !== first) allSame = false;
  }
  const d12 = c.charCodeAt(12);
  const d13 = c.charCodeAt(13);
  if (d12 < 48 || d12 > 57 || d13 < 48 || d13 > 57) return false;
  if (allSame && d12 === first && d13 === first) return false;
  return checkDigit(c, 12) === d12 - 48 && checkDigit(c, 13) === d13 - 48;
}

export const cnpjText = (c: string): string =>
  c.length === 14 && !c.includes("\n")
    ? `${c.slice(0, 2)}.${c.slice(2, 5)}.${c.slice(5, 8)}/${c.slice(8, 12)}-${c.slice(12)}`
    : c.replace(/^(.{2})(.{3})(.{3})(.{4})(.{2})$/, "$1.$2.$3/$4-$5");

/** The numbers a text names: fourteen digits however written, or one with letters in its full form. */
export function cnpjsIn(text: string): string[] {
  const seen = new Set<string>();
  RE_DIGITS.lastIndex = 0;
  for (let m = RE_DIGITS.exec(text); m !== null; m = RE_DIGITS.exec(text)) {
    const c = cnpjOf(m[0]);
    if (c) seen.add(c);
  }
  if (text.includes("/")) {
    RE_ALNUM.lastIndex = 0;
    for (let m = RE_ALNUM.exec(text); m !== null; m = RE_ALNUM.exec(text)) {
      const c = cnpjOf(m[0]);
      if (c) seen.add(c);
    }
  }
  return Array.from(seen);
}
