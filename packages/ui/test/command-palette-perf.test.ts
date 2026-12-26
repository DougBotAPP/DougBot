import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { createElement } from "react";
import { CommandPalette, filterPalette, type PaletteItem } from "../src";

afterEach(cleanup);

function makeItems(count: number, onPick?: (key: string) => void): PaletteItem[] {
  return Array.from({ length: count }, (_, i) => ({
    key: `item-${i}`,
    group: i < count / 2 ? "Ir para" : "Configurações",
    label: i === 295 ? "Relatório Produção 295" : `Canal #projeto-ção-${i}`,
    sub: i % 2 === 0 ? "canal" : "configurações",
    keywords: `equipe revisão ${i}`,
    onSelect: () => onPick?.(`item-${i}`),
  }));
}

describe("CommandPalette pre-folded search & DOM cap", () => {
  test("filterPalette preserves accent folding, multi-word AND, searchOnly and ranking parity", () => {
    const items: PaletteItem[] = [
      { key: "a", group: "G", label: "Ação rápida", sub: "atalho", onSelect: () => {} },
      { key: "b", group: "G", label: "Configurações", keywords: "acao tema", onSelect: () => {} },
      { key: "c", group: "G", label: "Busca oculta", searchOnly: true, keywords: "acao secreta", onSelect: () => {} },
      { key: "d", group: "G", label: "Outra ação", onSelect: () => {} },
    ];

    // Empty query omits searchOnly items and keeps declaration order.
    expect(filterPalette(items, "").map((x) => x.key)).toEqual(["a", "b", "d"]);

    // Accent-insensitive query reveals searchOnly items and preserves exact declaration order.
    expect(filterPalette(items, "acao").map((x) => x.key)).toEqual(["a", "b", "c", "d"]);
    expect(filterPalette(items, "AÇÃO").map((x) => x.key)).toEqual(["a", "b", "c", "d"]);

    // Multi-word AND across label + keywords.
    expect(filterPalette(items, "acao secreta").map((x) => x.key)).toEqual(["c"]);
    expect(filterPalette(items, "acao tema").map((x) => x.key)).toEqual(["b"]);
  });

  test("caps simultaneous DOM options while still searching all items and preserving extra(q)", async () => {
    const picked: string[] = [];
    const items = makeItems(300, (k) => picked.push(k));

    render(
      createElement(CommandPalette, {
        open: true,
        onOpenChange: () => {},
        items,
        label: "Ir para",
        placeholder: "Buscar…",
        listLabel: "Resultados",
        emptyText: (q: string) => `Nada com ${q}`,
        extra: (q: string) =>
          q.trim()
            ? [
                {
                  key: `extra-${q}`,
                  group: "Buscar",
                  label: `Pesquisar "${q}"`,
                  onSelect: () => picked.push(`extra:${q}`),
                },
              ]
            : [],
      }),
    );

    // Initial open caps DOM options at 80 instead of mounting all 300.
    const initialOptions = document.body.querySelectorAll('[role="option"]');
    expect(initialOptions.length).toBe(80);

    // Searching with a broad query still appends extra(q) at the end even when regular matches exceed 80.
    const input = document.body.querySelector('input[role="combobox"]') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(input, { target: { value: "projeto" } });
    });
    const broadOptions = [...document.body.querySelectorAll('[role="option"]')];
    expect(broadOptions.length).toBe(80);
    expect(broadOptions[broadOptions.length - 1]?.textContent).toContain('Pesquisar "projeto"');

    // Searching for item #295 (well past the 80 DOM cap) still finds and selects it cleanly.
    await act(async () => {
      fireEvent.change(input, { target: { value: "producao 295" } });
    });
    const narrowOptions = [...document.body.querySelectorAll('[role="option"]')];
    expect(narrowOptions.some((el) => el.textContent?.includes("Relatório Produção 295"))).toBe(true);
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });
    expect(picked).toEqual(["item-295"]);
  });

  test("pointermove updates only the active option and Enter selects the hovered row", async () => {
    const picked: string[] = [];
    const items = makeItems(20, (k) => picked.push(k));

    render(
      createElement(CommandPalette, {
        open: true,
        onOpenChange: () => {},
        items,
        label: "Ir para",
        placeholder: "Buscar…",
        listLabel: "Resultados",
        emptyText: (q: string) => `Nada com ${q}`,
      }),
    );

    const options = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(options[0]?.getAttribute("aria-selected")).toBe("true");
    expect(options[5]?.getAttribute("aria-selected")).toBe("false");

    await act(async () => {
      fireEvent.pointerMove(options[5] as HTMLElement);
    });
    expect(options[0]?.getAttribute("aria-selected")).toBe("false");
    expect(options[5]?.getAttribute("aria-selected")).toBe("true");

    const input = document.body.querySelector('input[role="combobox"]') as HTMLInputElement;
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });
    expect(picked).toEqual(["item-5"]);
  });
});
