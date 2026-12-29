import { describe, expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { act, fireEvent, render, within } from "@testing-library/react";
import { useState } from "react";
import { DatePicker, Field } from "../src";
import { monthGrid, parseYmd, ymd } from "../src/components/DatePicker";

const body = () => within(document.body);
const click = (el: Element) => act(async () => fireEvent.click(el));

describe("DatePicker", () => {
  test("size sm matches Select sm; with a date, the grid ends with a clear action", async () => {
    const cleared: string[] = [];
    function Harness() {
      const [value, setValue] = useState<string | null>("2026-10-20");
      return (
        <Field label="Prazo" id="due">
          <DatePicker
            size="sm"
            value={value}
            onChange={setValue}
            onClear={() => {
              cleared.push("x");
              setValue(null);
            }}
            placeholder="Sem prazo"
            locale="pt-BR"
            labels={{
              previousMonth: "Mês anterior",
              nextMonth: "Próximo mês",
              choose: "Escolher data",
              clear: "Tirar o prazo",
            }}
          />
        </Field>
      );
    }
    render(<Harness />);
    const trigger = body().getByRole("button", { name: /Prazo/ });
    expect(trigger.className).toContain("ac-date__trigger--sm");
    await click(trigger);
    await click(await body().findByRole("button", { name: "Tirar o prazo" }));
    expect(cleared).toEqual(["x"]);
    expect(trigger.textContent).toContain("Sem prazo");
    // Without a date there's nothing to clear.
    await click(trigger);
    expect(body().queryByRole("button", { name: "Tirar o prazo" })).toBeNull();
    const css = await Bun.file(new URL("../src/styles/components.css", import.meta.url).pathname).text();
    expect(css).toMatch(
      /\.ac-select--sm \.ac-select__trigger,\s*\.ac-date__trigger--sm \{\s*height: var\(--control-h-sm\);/,
    );
  });

  test("a footer goes under the month, before the clear action, with or without a date", async () => {
    function Harness({ value }: { value: string | null }) {
      return (
        <DatePicker
          size="sm"
          value={value}
          onChange={() => {}}
          onClear={() => {}}
          aria-label="Prazo"
          locale="pt-BR"
          labels={{ previousMonth: "Mês anterior", nextMonth: "Próximo mês", choose: "Escolher data", clear: "Tirar" }}
          footer={<a href="/calendar">Ver no calendário</a>}
        />
      );
    }
    const { unmount } = render(<Harness value="2026-10-20" />);
    await click(body().getByRole("button", { name: "Prazo" }));
    const dialog = await body().findByRole("dialog", { name: "Escolher data" });
    const foot = dialog.querySelector(".ac-date__foot") as HTMLElement;
    expect(dialog.querySelector(".ac-date__grid")?.compareDocumentPosition(foot)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect([...foot.children].map((c) => c.textContent)).toEqual(["Ver no calendário", "Tirar"]);
    unmount();
    render(<Harness value={null} />);
    await click(body().getByRole("button", { name: "Prazo" }));
    const empty = await body().findByRole("dialog", { name: "Escolher data" });
    expect(empty.querySelector(".ac-date__foot")?.textContent).toBe("Ver no calendário");
  });
});

test("picker keys round trip exactly and every valid day is reachable in both week layouts", () => {
  for (const y of ["0000", "0001", "0099", "0100", "1900", "2000", "2026", "2100", "9999"])
    for (const m of ["01", "02", "03", "12"]) {
      const first = parseYmd(`${y}-${m}-01`) as Date;
      for (const start of [0, 1] as const) {
        const grid = monthGrid(first, start);
        expect(grid[0]?.getDay()).toBe(start);
        const keys = grid.map(ymd);
        for (let d = 1; d <= 32; d++) {
          const key = `${y}-${m}-${String(d).padStart(2, "0")}`;
          const valid = new Date(key).toJSON()?.startsWith(key);
          const value = parseYmd(key);
          expect(value && ymd(value)).toBe(valid ? key : null);
          if (valid) expect(keys).toContain(key);
        }
      }
    }
});
