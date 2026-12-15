/** Only text already present in the answer and references the reader can resolve. */
export type Origin =
  | { kind: "chat"; id: string }
  | { kind: "document"; id: string; version?: number; page?: number }
  | { kind: "web"; url: string }
  | { kind: "integration"; label: string }
  | { kind: "memory"; date?: string }
  | { kind: "inference" };
export type Claim = { text: string; origin: Origin };

const value =
  /(?<![\p{L}\p{N}_])(?:(?:R\$|US\$|[$€£])\s*)?\d+(?:[.,:/-]\d+)*(?:\s*%|h(?:\d{2})?|\s+(?:milhões|milhão|mil|reais|dias?|horas?|minutos?|anos?|meses|de (?:janeiro|fevereiro|março|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)(?: de \d{4})?))?(?![\p{L}\p{N}_])/giu;
export const valueSpans = (text: string) => text.matchAll(value);
export const valuesIn = (text: string) => text.match(value) ?? [];
export const normalizeFact = (text: string) => text.toLowerCase().replace(/\s+/gu, " ").trim();
export const phrasesIn = (text: string) =>
  text
    .split(/[\n.!?;]+/u)
    .map((s) => s.replace(/[*_~`]/g, "").trim())
    .filter((s) => s.length >= 12 && s.length <= 300 && /\p{L}/u.test(s));
