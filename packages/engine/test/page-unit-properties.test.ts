import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { pagePreview } from "../src/page-evidence";
import { fixedPageFormat, longPageText, pageMeasurement, pagePart } from "../src/page-parts";

const url = "https://www.rfc-editor.org/rfc/rfc4861.txt";
const intro = readFileSync(new URL("../../../SELF_HOSTING.md", import.meta.url), "utf8")
  .split("\n")
  .filter((l) => l.length > 32 && l.length < 120 && !/\d/.test(l))
  .slice(0, 100);
const base = { url, headings: [], budget: 4096 };
const forms = [
  ["bits", "bit"],
  ["bytes", "byte"],
  ["octets", "octet"],
  ["octetos", "octeto"],
  ["digits", "digit"],
  ["dígitos", "dígito"],
  ["characters", "character"],
  ["caracteres", "caractere"],
  ["pixels", "pixel"],
  ["milliseconds", "millisecond"],
  ["milissegundos", "milissegundo"],
  ["seconds", "second"],
  ["segundos", "segundo"],
  ["minutes", "minute"],
  ["minutos", "minuto"],
  ["hours", "hour"],
  ["horas", "hora"],
  ["days", "day"],
  ["dias", "dia"],
  ["weeks", "week"],
  ["semanas", "semana"],
  ["months", "month"],
  ["meses", "mês"],
  ["years", "year"],
  ["anos", "ano"],
  ["kilometers", "kilometer"],
  ["quilômetros", "quilômetro"],
  ["meters", "meter"],
  ["metros", "metro"],
  ["liters", "liter"],
  ["litros", "litro"],
  ["grams", "gram"],
  ["gramas", "grama"],
  ["kilograms", "kilogram"],
  ["quilogramas", "quilograma"],
  ["pages", "page"],
  ["páginas", "página"],
  ["words", "word"],
  ["palavras", "palavra"],
] as const;

test("d131726adb dc8290bcd0: a question in plural units can require one unit, including a wrapped value", () => {
  expect(intro.join("\n").length).toBeGreaterThan(base.budget);
  for (const [plural, one] of forms) {
    const question = `Leia ${url}. Qual o limite em ${plural}? Cite o trecho literal. Use o formato exato N=valor.`;
    expect(fixedPageFormat(question)).toBe(true);
    const scope = pageMeasurement(question);
    const measure = scope?.(url);
    expect(measure).toBeDefined();
    expect(scope?.(`${url}?other`)).toBeUndefined();
    for (const gap of [" ", "\t", "\n ", " \r\n\t"]) {
      const single = `MAX_ANYCAST_DELAY_TIME 1${gap}${one}`;
      const many = `Default: 600 ${plural}`;
      for (const rows of [[single], [many, ...intro.slice(0, 10), single], [single, ...intro.slice(0, 10), many]]) {
        const text = [...intro, ...rows].join("\n");
        const shown = longPageText({ ...base, text, measure });
        expect(shown.length).toBeLessThanOrEqual(base.budget);
        const preview = pagePreview(shown);
        expect(preview).toContain(`MAX_ANYCAST_DELAY_TIME 1 ${one}`);
        if (rows.includes(many)) expect(preview).toContain(many);
        expect(preview).not.toContain("selected excerpts");
      }
    }
    for (const prefix of ["11", "21", "2011", "0.1", "1,1", "x1", "/1", "1-1"])
      expect(measure?.test(`${prefix} ${one}`)).toBe(false);
    for (const suffix of ["/s", "-based", "_field", "XYZ", "2", "\u0301"])
      expect(measure?.test(`1 ${one}${suffix}`)).toBe(false);
    expect(measure?.test(`1\n\n${one}`)).toBe(false);
  }
});

test("ccde99322d: a nearby one-unit default supplements a named setting without counting as a literal match", () => {
  const measure = pageMeasurement(`Read ${url}. Quote the value in seconds.`)?.(url);
  for (const gap of [" ", "\n", "\r\n  "]) {
    for (const found of [false, true]) {
      const exact = "Anycast reply interval is described in the next table.";
      const text = [
        ...intro,
        ...(found ? [exact] : []),
        ...intro.slice(0, 12),
        "The delay for anycast replies",
        `MAX_ANYCAST_DELAY_TIME 1${gap}second`,
      ].join("\n");
      const result = pagePart({ ...base, text, pick: { find: "anycast reply interval" }, requestedUnit: measure });
      expect(result.found).toBe(found);
      expect(result.text).toContain("related measurements");
      expect(pagePreview(result.text)).toContain("MAX_ANYCAST_DELAY_TIME 1 second");
      expect(pagePreview(result.text).includes(exact)).toBe(found);
    }
  }
});

test("8593454a01: one-unit results never mix different languages, unrelated periods or rates", () => {
  const measure = pageMeasurement(`Read ${url}. Quote the limit in seconds.`)?.(url);
  for (const line of [
    "1 second\n2 segundos",
    "1 segundo\n2 seconds",
    "1 second\n1 segundo",
    "1 minute",
    "1 second/day",
  ]) {
    const o = { ...base, text: [...intro, line].join("\n") };
    expect(longPageText({ ...o, measure })).toBe(longPageText(o));
  }
});
