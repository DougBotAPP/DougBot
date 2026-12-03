import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { useState } from "react";
import { CommandPalette, DatePicker, DetailsDialog, Field, Input, SearchSelect } from "../src";

afterEach(cleanup);

const body = () => within(document.body);
const click = (el: Element) => act(async () => fireEvent.click(el));
const key = async (el: Element, k: string) => {
  await act(async () => {
    fireEvent.keyDown(el, { key: k });
    fireEvent.keyUp(el, { key: k });
  });
  await act(() => new Promise((r) => setTimeout(r, 0)));
};

describe("UX audit regressions — UI Kit", () => {
  test("DatePicker: Sunday-first Home/End, month step keeps button focus, aria-disabled day keeps grid focusable", async () => {
    function Harness() {
      const [value, setValue] = useState<string | null>("2026-10-21");
      return (
        <DatePicker
          value={value}
          onChange={setValue}
          min="2026-10-10"
          max="2026-10-25"
          locale="pt-BR"
          labels={{
            previousMonth: "Mês anterior",
            nextMonth: "Próximo mês",
            choose: "Escolher data",
          }}
        />
      );
    }
    render(<Harness />);
    await click(body().getByRole("button", { name: /2026|out/i }));
    const grid = await body().findByRole("grid");
    const wed = grid.querySelector('[data-day="2026-10-21"]') as HTMLButtonElement;
    wed.focus();
    await key(wed, "Home");
    // Sunday-first week: Oct 21 (Wed) -> Oct 18 (Sun).
    expect((grid.querySelector('[data-day="2026-10-18"]') as HTMLElement).getAttribute("tabindex")).toBe("0");
    await key(grid.querySelector('[data-day="2026-10-18"]') as Element, "End");
    // Oct 24 (Sat).
    expect((grid.querySelector('[data-day="2026-10-24"]') as HTMLElement).getAttribute("tabindex")).toBe("0");

    // Disabled out-of-range days use aria-disabled rather than native disabled so roving focus stays intact.
    const outDay = grid.querySelector('[data-day="2026-10-28"]') as HTMLButtonElement;
    expect(outDay.disabled).toBe(false);
    expect(outDay.getAttribute("aria-disabled")).toBe("true");
    await click(outDay);
    expect(outDay.getAttribute("aria-pressed")).toBe("false");
    expect((grid.querySelector('[aria-pressed="true"]') as HTMLElement).getAttribute("data-day")).toBe("2026-10-21");

    // Stepping months via Next month button keeps DOM focus on that button instead of yanking to grid.
    const nextBtn = body().getByRole("button", { name: "Próximo mês" });
    nextBtn.focus();
    await click(nextBtn);
    expect(document.activeElement).toBe(nextBtn);
  });

  test("SearchSelect: aria-controls on trigger, skips disabled options, Home/End work inside search box", async () => {
    const picked: string[] = [];
    render(
      <SearchSelect<string>
        aria-label="Modelo"
        value="a"
        onValueChange={(v) => picked.push(v)}
        options={[
          { value: "a", label: "Alpha" },
          { value: "b", label: "Beta (em falta)", disabled: true },
          { value: "c", label: "Gamma" },
        ]}
        labels={{
          search: "Filtrar modelos",
          searchPlaceholder: "Buscar…",
          noResults: "Nada",
          list: "Modelos",
        }}
      />,
    );
    const trigger = body().getByRole("combobox", { name: "Modelo" });
    expect(trigger.getAttribute("aria-haspopup")).toBe("listbox");
    await click(trigger);
    const search = await body().findByRole("combobox", { name: "Filtrar modelos" });
    expect(trigger.getAttribute("aria-controls")).toBe(search.getAttribute("aria-controls"));

    // Home/End should NOT call preventDefault so input caret moves naturally.
    let homeDefaultPrevented = false;
    await act(async () => {
      const ev = new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true });
      search.dispatchEvent(ev);
      homeDefaultPrevented = ev.defaultPrevented;
    });
    expect(homeDefaultPrevented).toBe(false);

    // ArrowDown from index 0 skips disabled index 1 and lands on index 2 ("Gamma").
    await key(search, "ArrowDown");
    await key(search, "Enter");
    expect(picked).toEqual(["c"]);
  });

  test("CommandPalette: Home/End navigation moves active option and calls scrollIntoView", async () => {
    const scrollSpy = spyOn(HTMLElement.prototype, "scrollIntoView");
    try {
      const selected: string[] = [];
      render(
        <CommandPalette
          open
          onOpenChange={() => {}}
          label="Ir para"
          placeholder="Buscar…"
          listLabel="Comandos"
          emptyText={() => "Sem resultados"}
          items={[
            { key: "k1", group: "G", label: "Primeiro", onSelect: () => selected.push("k1") },
            { key: "k2", group: "G", label: "Segundo", onSelect: () => selected.push("k2") },
            { key: "k3", group: "G", label: "Terceiro", onSelect: () => selected.push("k3") },
          ]}
        />,
      );
      const input = await body().findByRole("combobox", { name: "Ir para" });
      await key(input, "End");
      const opts = body().getAllByRole("option");
      expect(opts[2]?.getAttribute("aria-selected")).toBe("true");
      await key(input, "Home");
      expect(opts[0]?.getAttribute("aria-selected")).toBe("true");
      expect(scrollSpy).toHaveBeenCalled();
    } finally {
      scrollSpy.mockRestore();
    }
  });

  test("Field: error message carries role=alert", () => {
    render(
      <Field label="Nome" id="n-err" error="Campo obrigatório">
        <Input value="" onChange={() => {}} />
      </Field>,
    );
    const alert = body().getByRole("alert");
    expect(alert.textContent).toBe("Campo obrigatório");
  });

  test("DetailsDialog: guards outside clicks on .ac-toasts", async () => {
    let closed = 0;
    render(
      <>
        <DetailsDialog open onOpenChange={(o) => !o && closed++} closeLabel="Fechar" title="Teste">
          <p>Conteúdo</p>
        </DetailsDialog>
        <div className="ac-toasts">
          <button type="button">Desfazer</button>
        </div>
      </>,
    );
    await body().findByRole("dialog", { name: "Teste" });
    const undo = document.querySelector(".ac-toasts button") as HTMLElement;
    expect(undo).toBeTruthy();
    await act(async () => {
      fireEvent.pointerDown(undo);
      fireEvent.click(undo);
    });
    expect(closed).toBe(0);
  });
});
