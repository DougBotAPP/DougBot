/**
 * A company's number: twelve digits or capital letters (letters since July 2026) and two digits that check them. The
 * same arithmetic covers both: each character counts as its ASCII code less 48.
 */

/** The number alone, "12.ABC.345/01DE-35" as "12ABC34501DE35"; null when it isn't written as one or doesn't check. */
export function cnpjOf(raw: string): string | null {
  const c = raw.toUpperCase().replace(/[\s./-]/g, "");
  return isCnpj(c) ? c : null;
}

/** Whether these fourteen characters are a company's number. */
export function isCnpj(c: string): boolean {
  if (!/^[\dA-Z]{12}\d{2}$/.test(c) || /^(.)\1+$/.test(c)) return false;
  const check = (n: number) => {
    let sum = 0;
    for (let i = 0, w = n - 7; i < n; i++) {
      sum += (c.charCodeAt(i) - 48) * w;
      w = w === 2 ? 9 : w - 1;
    }
    const r = sum % 11;
    return r < 2 ? 0 : 11 - r;
  };
  return check(12) === Number(c[12]) && check(13) === Number(c[13]);
}

export const cnpjText = (c: string): string => c.replace(/^(.{2})(.{3})(.{3})(.{4})(.{2})$/, "$1.$2.$3/$4-$5");

/** The numbers a text names: fourteen digits however written, or one with letters in its full form. */
export function cnpjsIn(text: string): string[] {
  const found = [
    ...(text.match(/(?<![\d./-])\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}(?!\d)/g) ?? []),
    ...(text.match(/(?<![\w./-])[\dA-Z]{2}\.[\dA-Z]{3}\.[\dA-Z]{3}\/[\dA-Z]{4}-\d{2}(?!\w)/g) ?? []),
  ];
  return [...new Set(found.flatMap((f) => cnpjOf(f) ?? []))];
}
