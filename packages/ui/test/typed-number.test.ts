import { expect, test } from "bun:test";
import { type DecimalMark, decimalMarkFor, decimalMarkOf, parseTypedNumber } from "../src/typed-number";

test("a number as people write it, thousands and decimals told apart", () => {
  const cases: [string, DecimalMark | null, number | undefined][] = [
    ["1.500", ",", 1500],
    ["1.500", ".", 1.5],
    ["1,500", ".", 1500],
    ["1,500", ",", 1.5],
    ["1.500", null, 1500],
    ["R$ 1.234,56", null, 1234.56],
    ["1,234.50", null, 1234.5],
    ["1.234.567", ".", 1234567],
    ["1500,5", ".", 1500.5],
    ["0.125", ",", 0.125],
    ["1 500,50", null, 1500.5],
    ["3500", null, 3500],
    ["-R$ 40,5", null, -40.5],
    ["R$ -40", null, -40],
    ["(1.200,00)", null, -1200],
    ["12 un", null, 12],
    ["N/A", null, undefined],
    ["", ",", undefined],
    ["12/05/2026", ",", undefined],
    ["1.23.4", ",", undefined],
    ["1,2,3.4", ",", undefined],
  ];
  expect(cases.map(([text, mark]) => [text, mark, parseTypedNumber(text, mark)])).toEqual(cases);
});

test("the decimal mark, from the language or from the column", () => {
  expect([decimalMarkFor("pt-BR"), decimalMarkFor("en"), decimalMarkFor("de")]).toEqual([",", ".", ","]);
  expect(decimalMarkOf(["1.500", "12.345", "7.5"])).toBe(".");
  expect(decimalMarkOf(["1.500", "1.000.000"])).toBe(",");
  expect(decimalMarkOf(["1.500", "300", "N/A"])).toBeNull();
});
