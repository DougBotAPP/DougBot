import { afterEach, expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { ChipField, CommandPalette, Locked, SearchSelect, Select } from "../src";
import { optionGroups, separatesAction } from "../src/components/ComboboxList";
import { paletteSearch } from "../src/components/CommandPalette";
import { fromRadix, toRadix } from "../src/components/Select";

afterEach(cleanup);

const labels = { search: "Find", list: "Choices", searchPlaceholder: "Type", noResults: "Empty" };
const rows = Array.from({ length: 6 }, (_, i) => ({
  value: String(i),
  label: `Row ${i}`,
  group: i % 2 ? "Other" : "Group",
}));
const input = () => within(document.body).getByRole("combobox", { name: "Find" });
const key = (el: Element, key: string) => act(async () => fireEvent.keyDown(el, { key }));

// b222081068
test("every run keeps its offsets and only a transition from a choice to an action adds a separator", () => {
  for (let size = 0; size <= 5; size++) {
    for (let n = 0; n < 6 ** size; n++) {
      const options = Array.from({ length: size }, (_, i) => {
        const digit = Math.floor(n / 6 ** i) % 6;
        return { group: [undefined, "A", "B"][digit % 3], action: digit >= 3 };
      });
      let seen = 0;
      const keys = new Set<string>();
      for (const { key, group, items, start } of optionGroups(options)) {
        expect(keys.has(key)).toBe(false);
        keys.add(key);
        expect(start).toBe(seen);
        if (start) expect(group).not.toBe(options[start - 1]?.group);
        for (const [j, item] of items.entries()) {
          const index = start + j;
          expect(options[index]).toBe(item);
          expect(item.group).toBe(group);
          expect(separatesAction(options, index)).toBe(item.action && options[index - 1]?.action === false);
          seen++;
        }
      }
      expect(seen).toBe(size);
    }
  }
});

// 5d188b39fe
test("empty, missing, and sentinel-prefixed values stay distinct on the way to Radix and back", () => {
  const values = Array.from({ length: 10 }, (_, i) => ["", "x", "0", "😀", "é"].map((v) => "\0".repeat(i) + v)).flat();
  const encoded = values.map(toRadix);
  expect(encoded).not.toContain("");
  expect(new Set(encoded).size).toBe(values.length);
  expect(encoded.map(fromRadix)).toEqual(values);
  const options = values.slice(0, 7).map((value, i) => ({ value, label: `Item ${i}` }));
  const view = (v: string) => <Select value={v} options={options} onValueChange={() => {}} placeholder="Choose" />;
  const { rerender } = render(view(""));
  for (const value of [...options.map((o) => o.value), "absent", ""]) {
    rerender(view(value));
    expect(document.querySelector(".ac-select__value")?.textContent).toBe(
      options.find((o) => o.value === value)?.label ?? "Choose",
    );
  }
});

// 3db03e9f3e
test("closed lists render no rows. Each result keeps a trailing check slot in both layouts", async () => {
  for (const custom of [true, false]) {
    let built = 0;
    const view = (value: string) => (
      <SearchSelect
        aria-label="Select"
        labels={labels}
        value={value}
        onValueChange={() => {}}
        options={rows}
        renderOption={
          custom
            ? (o) => {
                built++;
                return <span>{o.label}</span>;
              }
            : undefined
        }
      />
    );
    const { rerender } = render(view("0"));
    expect(built).toBe(0);
    await key(within(document.body).getByRole("combobox"), "Enter");
    for (const item of rows) {
      rerender(view(item.value));
      const options = within(document.body).getAllByRole("option");
      expect(options.length).toBe(rows.length);
      for (const [i, option] of options.entries()) {
        const last = option.lastElementChild;
        expect(last?.classList.contains("ac-tz__check")).toBe(true);
        expect(Boolean(last?.querySelector("svg"))).toBe(String(i) === item.value);
      }
    }
    cleanup();
  }
});

// 0bf18a4426
test("locking the form also closes the portal, including when a parent lock changes during a search", async () => {
  for (const kind of ["chip", "search", "short"])
    for (const outer of [true, false]) {
      const picked: string[] = [];
      const view = (locked: boolean) => (
        <Locked when={outer && locked}>
          <Locked when={!outer && locked}>
            {kind === "chip" ? (
              <ChipField
                aria-label="Find"
                tokens={[]}
                placeholder="Find"
                onRemove={() => {}}
                options={rows}
                onPick={(o) => picked.push(o.value)}
              />
            ) : kind === "short" ? (
              <Select value="0" options={rows} onValueChange={(v) => picked.push(v)} />
            ) : (
              <SearchSelect<string> labels={labels} value="0" onValueChange={(v) => picked.push(v)} options={rows} />
            )}
          </Locked>
        </Locked>
      );
      const { rerender } = render(view(false));
      await key(within(document.body).getByRole("combobox"), "ArrowDown");
      expect(document.querySelectorAll('[role="option"]').length).toBe(rows.length);
      rerender(view(true));
      expect(document.querySelector('[role="listbox"]')).toBeNull();
      rerender(view(false));
      expect(document.querySelector('[role="listbox"]')).toBeNull();
      expect(picked).toEqual([]);
      cleanup();
    }
});

test("after a list contracts, arrow keys and Enter still use the announced row", async () => {
  for (const chip of [true, false]) {
    const picked: string[] = [];
    const view = (length: number) =>
      chip ? (
        <ChipField
          tokens={[]}
          placeholder="Find"
          onRemove={() => {}}
          options={rows.slice(0, length)}
          onPick={(o) => picked.push(o.value)}
        />
      ) : (
        <SearchSelect<string>
          labels={labels}
          value="0"
          onValueChange={(v) => picked.push(v)}
          options={rows.slice(0, length)}
        />
      );
    const { rerender } = render(view(6));
    await key(within(document.body).getByRole("combobox"), "ArrowDown");
    const field = chip ? within(document.body).getByRole("combobox") : input();
    for (let i = 0; i < 5; i++) await key(field, "ArrowDown");
    for (const size of [4, 2, 0, 1, 3]) {
      rerender(view(size));
      await key(field, "ArrowUp");
      const id = field.getAttribute("aria-activedescendant");
      if (!size) expect(id).toBeNull();
      else expect(document.getElementById(id ?? "")?.getAttribute("data-active")).toBe("true");
    }
    const before = field.getAttribute("aria-activedescendant");
    for (const [property, value] of [
      ["isComposing", true],
      ["keyCode", 229],
    ] as const) {
      for (const key of ["ArrowDown", "ArrowUp", "Enter"]) {
        const composing = new KeyboardEvent("keydown", { key, bubbles: true });
        Object.defineProperty(composing, property, { value });
        await act(async () => fireEvent(field, composing));
        expect(field.getAttribute("aria-activedescendant")).toBe(before);
        expect(picked).toEqual([]);
      }
    }
    const announced = document.getElementById(field.getAttribute("aria-activedescendant") ?? "")?.textContent;
    await key(field, "Enter");
    expect(announced).toBe(`Row ${picked[0]}`);
    cleanup();
  }
});

const palette = rows.map(({ value, label, group }, i) => ({
  key: value,
  label,
  group,
  keywords: "São Paulo",
  sub: i % 2 ? "東京" : "Ελλάδα",
  searchOnly: i % 3 === 0,
  onSelect() {},
}));
test("reusing a palette preserves visible rows, order and Unicode case folding for arbitrary query order", () => {
  const search = paletteSearch(palette);
  const fold = (s: string) =>
    s
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
  for (const a of ["", "SÃO", "ΑΔΑ", "\u0301", "東京", "Row", "1"])
    for (const b of ["", "sao", "Paulo", "3", "ω", "ε", "京"]) {
      const q = `${a}\n\t${b}`;
      const words = fold(q).split(/\s+/).filter(Boolean);
      expect(search(q)).toEqual(
        palette.filter((p) =>
          words.length ? words.every((w) => fold([p.label, p.sub, p.keywords].join(" ")).includes(w)) : !p.searchOnly,
        ),
      );
    }
});

test("closed palettes never read item labels. Reopening and changing the list invalidate prepared text", async () => {
  let reads = 0;
  const sample = palette[1];
  if (!sample) throw new Error("Missing test item");
  const items = [
    {
      ...sample,
      get label() {
        reads++;
        return "Águia";
      },
    },
  ];
  const view = (open: boolean, entries = items) => (
    <CommandPalette
      open={open}
      onOpenChange={() => {}}
      items={entries}
      label="Find"
      placeholder=""
      emptyText={() => ""}
      listLabel="Results"
    />
  );
  const { rerender } = render(view(false));
  expect(reads).toBe(0);
  rerender(view(true));
  await act(async () => fireEvent.change(input(), { target: { value: "aguia" } }));
  expect(document.querySelector(".ac-palette__label")?.textContent).toBe("Águia");
  rerender(view(true, [{ ...sample, label: "Lobo" }]));
  expect(document.querySelector(".ac-palette__label")).toBeNull();
  rerender(view(false));
  rerender(view(true));
  expect((input() as HTMLInputElement).value).toBe("");
  expect(document.querySelector(".ac-palette__label")?.textContent).toBe("Águia");
});

// 4c45ea32ea, 740e995fca and 1ee8d50413
test("both pickers keep the face beside the label, align the list and hand focus off once after selection", async () => {
  const options = rows.map((o) => ({ ...o, leading: <span>★</span> }));
  for (const searchable of [true, false])
    for (const align of ["start", "end"] as const) {
      const events: string[] = [];
      const props = {
        value: "0",
        options,
        align,
        onValueChange: (v: string) => events.push(v),
        onCloseAutoFocus: (e: Event) => {
          e.preventDefault();
          events.push("closed");
        },
      };
      render(searchable ? <SearchSelect {...props} labels={labels} /> : <Select {...props} />);
      const trigger = within(document.body).getByRole("combobox");
      const lead = trigger.querySelector(".ac-select__lead");
      expect(lead?.nextElementSibling?.textContent).toBe("Row 0");
      expect(lead?.parentElement?.parentElement?.className).toBe("ac-select__value");
      await key(trigger, "Enter");
      const list = within(document.body).getByRole("listbox");
      expect(list.closest("[data-align]")?.getAttribute("data-align")).toBe(align);
      await act(async () => fireEvent.click(within(list).getByRole("option", { name: /Row 2/ })));
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 5)));
      expect(events).toEqual(["2", "closed"]);
      cleanup();
    }
});

// e48fd2fddd
test("the Enter confirming a word never activates a command, including after compositionend on Safari", async () => {
  const picked: string[] = [];
  render(
    <CommandPalette
      open
      items={[{ key: "one", label: "One", group: "Group", onSelect: () => picked.push("one") }]}
      label="Find"
      emptyText={() => ""}
      placeholder=""
      listLabel="Results"
      onOpenChange={() => {}}
    />,
  );
  for (const [field, value] of [
    ["isComposing", true],
    ["keyCode", 229],
  ] as const) {
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true });
    Object.defineProperty(event, field, { value });
    await act(async () => fireEvent(input(), event));
    expect(picked).toEqual([]);
  }
  await key(input(), "Enter");
  expect(picked).toEqual(["one"]);
});

test("filtering away a group's first item retains the remaining options and their DOM identity", async () => {
  for (const multiple of [false, true]) {
    const options = rows.map((o) => ({ ...o, group: "Group" }));
    render(
      multiple ? (
        <ChipField tokens={[]} placeholder="Find" onRemove={() => {}} options={options} />
      ) : (
        <SearchSelect<string> labels={labels} value="0" onValueChange={() => {}} options={options} />
      ),
    );
    await key(within(document.body).getByRole("combobox"), "ArrowDown");
    const field = multiple ? within(document.body).getByRole("combobox") : input();
    const existing = within(document.body).getByRole("option", { name: "Row 3" });
    await act(async () => fireEvent.change(field, { target: { value: "3" } }));
    expect(within(document.body).getByRole("option")).toBe(existing);
    expect(field.getAttribute("aria-activedescendant")).toBe(existing.id);
    cleanup();
  }
});
