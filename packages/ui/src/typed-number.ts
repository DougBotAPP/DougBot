/*
 * A number as people write it ("R$ 1.234,56", "1,234.50", "1 500"), in a typed field or a spreadsheet's cell. Only one
 * shape is ambiguous, a lone separator before exactly three digits ("1.500"): there the decimal mark decides.
 */

export type DecimalMark = "," | ".";

/** The decimal mark a language writes. */
export const decimalMarkFor = (locale: string): DecimalMark =>
  new Intl.NumberFormat(locale).format(1.5).includes(",") ? "," : ".";

function read(text: string) {
  const m = /^(\D*?)([.,]?\d[\d.,\s]*)(\D*)$/.exec(text.trim());
  if (!m) return null;
  const digits = (m[2] ?? "").replace(/\s/g, "").replace(/[.,]$/, "");
  const before = m[1] ?? "";
  return {
    digits,
    negative: /^\s*[-−(]|[-−(]\s*$/.test(before),
    marks: digits.match(/[.,]/g) ?? [],
  };
}

/** "1.500": one group of a thousand, or one and a half with three decimals. */
const isAmbiguous = (digits: string) => /^[1-9]\d{0,2}[.,]\d{3}$/.test(digits);

/** The decimal mark a text shows without doubt, or null. */
function markShown(text: string): DecimalMark | null {
  const n = read(text);
  if (!n || n.marks.length === 0 || isAmbiguous(n.digits)) return null;
  const last = n.marks.at(-1) as DecimalMark;
  // The same mark twice groups thousands, so the other one is the decimal.
  if (n.marks.length > 1 && n.marks.every((mark) => mark === last)) return last === "," ? "." : ",";
  return last;
}

/** The decimal mark a column of numbers is written with, from the first cell that shows it; null when none does. */
export function decimalMarkOf(texts: readonly string[]): DecimalMark | null {
  for (const text of texts) {
    const mark = markShown(text);
    if (mark) return mark;
  }
  return null;
}

/**
 * The number a text says, or undefined when it says none. `decimal` settles "1.500"; without one it is a thousand and
 * a half, as money is written.
 */
export function parseTypedNumber(text: string, decimal: DecimalMark | null): number | undefined {
  const n = read(text);
  if (!n) return undefined;
  const mark = markShown(text) ?? (n.marks.length ? (decimal ?? (n.marks[0] === "," ? "." : ",")) : ".");
  const [whole = "", fraction = "", ...more] = n.digits.split(mark);
  if (more.length > 0 || /[.,]/.test(fraction)) return undefined;
  if (/[.,]/.test(whole) && !/^\d{1,3}([.,]\d{3})+$/.test(whole)) return undefined;
  const value = Number(`${whole.replace(/[.,]/g, "") || "0"}.${fraction || "0"}`);
  return Number.isFinite(value) ? (n.negative ? -value : value) : undefined;
}
