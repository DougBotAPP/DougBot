import { expect, test } from "bun:test";
import { parseRates, rateForm, resultView, returnEstimate } from "../src/lib/work-results";

const rates = { hourly: 60, manual: 30, review: 5, rework: 1, fixed: 100, exchange: 5, restart: 15 };
test("includes review, rework, plans and converted AI spend once, no artificial cap or division by zero", () => {
  expect(returnEstimate(10, 8, rates)).toEqual({ hours: 5, human: 1, gross: 300, costs: 200, net: 100, roi: 50 });
  expect(returnEstimate(0, 0, rates).net).toBe(-100);
  expect(returnEstimate(0, 0, { ...rates, fixed: 0 }).roi).toBeNull();
  const data = {
    month: "2026-12",
    rates,
    agents: [
      { id: "a", name: "B", tasks: 10, autonomous: 8, usd: 7 },
      { id: null, name: null, tasks: 0, autonomous: 0, usd: 1 },
    ],
    continuity: { attention: 0, resumed: 5, events: [] },
  };
  const view = resultView(data, "pt-BR");
  expect(view.gains[1]?.[1]).toBe("50%");
  expect(view.byAgent[0]?.detail).toContain("Retorno sobre o custo 216%");
  expect(view.byAgent[0]?.detail).toContain("Sem intervenção registrada 80%");
  expect(view.byAgent[1]?.detail).not.toContain("Retorno");
  expect(view.recovery[2]?.[1]).toBe("1,25 h");
  expect(view.totals[1]?.[1]).toBe("80% (8/10)");
  expect(resultView({ ...data, rates: null }, "en").gains).toEqual([]);
});
test("no invented rates, decimal comma accepted, nonfinite and negative input blocked", () => {
  expect(parseRates(rateForm(null))).toBeNull();
  const form = rateForm(rates);
  expect(parseRates({ ...form, exchange: "5,25" })?.exchange).toBe(5.25);
  for (const hourly of ["", "-2", "Infinity", "1,0,1", "1e18", "0", "999999999"])
    expect(parseRates({ ...form, hourly })).toBeNull();
});

test("cached Intl formatters in resultView match fresh Intl.NumberFormat output across locales", () => {
  const data = {
    month: "2026-12",
    rates,
    agents: [{ id: "a", name: "Ada", tasks: 7, autonomous: 6, usd: 4.5 }],
    continuity: { attention: 1, resumed: 3, events: [] },
  };
  for (const locale of ["pt-BR", "en"]) {
    const first = resultView(data, locale);
    const second = resultView(data, locale);
    expect(second).toEqual(first);
    const est = returnEstimate(7, 4.5, rates);
    const expectedCash = new Intl.NumberFormat(locale, { style: "currency", currency: "BRL" }).format(est.net);
    const expectedHours = `${new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(est.hours)} h`;
    expect(first.gains[0]?.[1]).toBe(expectedCash);
    expect(first.gains[2]?.[1]).toBe(expectedHours);
  }
});
