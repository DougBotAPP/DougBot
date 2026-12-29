import { BoundedMap } from "./bounded-map";

// Shared by widgets and declarative blocks. Keep the formatter, never the displayed value.
const formats = new BoundedMap<string, Intl.NumberFormat>(96);

export function decimal(value: number, locale: string, digits: number): string {
  const key = `${locale}|${digits}`;
  let f = formats.get(key);
  if (!f) {
    f = new Intl.NumberFormat(locale, { maximumFractionDigits: digits });
    formats.set(key, f);
  }
  return f.format(value);
}
