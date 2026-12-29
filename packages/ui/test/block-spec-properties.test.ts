import { expect, test } from "bun:test";
import {
  BLOCK_LIMITS,
  compileBlock,
  formatBlockValue,
  inputValue,
  parseBlockSpec,
  viewBlock,
} from "../src/blocks/spec";
import { array, bool, forAll, int, pick, tuple } from "../testing/property";

const words = { locale: "pt-BR", thousand: "mil" };
const compile = (parts: unknown[]) => compileBlock(parseBlockSpec({ parts }));

test("initial field and switch values reach formulas, including when nested; explicit overrides win", () => {
  forAll(tuple(int(-1000, 1000), bool, bool), ([value, on, nested]) => {
    const inputs = [
      { type: "field", name: "amount", input: "number", label: "Preço", value },
      { type: "switch", name: "active", label: "Ativo", value: on },
    ];
    const block = compileBlock(
      parseBlockSpec({
        parts: nested ? [{ type: "more", parts: inputs }] : inputs,
        compute: { bill: "active ? amount : 0" },
      }),
    );
    expect(viewBlock(block, {}, words).values).toMatchObject({ amount: value, active: on, bill: on ? value : 0 });
    expect(viewBlock(block, { amount: 0, active: false }, words).values).toMatchObject({
      amount: 0,
      active: false,
      bill: 0,
    });
  });
});

test("number formatters retain the reader's locale and precision when blocks alternate", () => {
  forAll(
    tuple(
      pick(["en", "pt-BR", "zh-Hans", "fr", "ar", "ja"]),
      pick(["int", "brl", "mil", "pct", "number"]),
      int(-1234567, 1234567),
    ),
    ([locale, format, n]) => {
      const amount = n / 10;
      const digits = format === "brl" || format === "int" ? 0 : 1;
      const value = new Intl.NumberFormat(locale, { maximumFractionDigits: digits }).format(amount);
      const prefix = format === "brl" || format === "mil" ? "R$ " : "";
      const suffix = format === "pct" ? "%" : format === "mil" ? " mil" : format === "number" ? " kg" : "";
      expect(formatBlockValue(amount, format, "kg", { ...words, locale })).toBe(prefix + value + suffix);
    },
  );
});

test("field and send limits preserve the last whole character", () => {
  const compiled = compileBlock(
    parseBlockSpec({
      parts: [
        { type: "field", name: "title", label: "Title" },
        { type: "actions", buttons: [{ label: "Go", say: "{title}" }] },
      ],
      send: { label: "Send", text: "{title}" },
    }),
  );
  forAll(tuple(pick(["🚀", "🍩", "𠮷"]), int(0, 8)), ([letter, pad]) => {
    const prefix = (n: number) => "a".repeat(n - pad - 1) + "z".repeat(pad);
    const text = prefix(BLOCK_LIMITS.sendChars);
    const view = viewBlock(compiled, { title: text + letter }, words);
    expect(view.send?.text).toBe(text);
    expect(view.parts[1]).toMatchObject({ buttons: [{ say: text }] });
    const field = view.parts[0];
    if (!field) throw Error();
    const shorter = prefix(BLOCK_LIMITS.text);
    expect(inputValue(field, shorter + letter)).toBe(shorter);
  });
});

test("a schedule's selected titles and count fill the handoff once, even with literal replacement symbols", () => {
  forAll(array(bool, { min: 1, max: 10 }), (flags) => {
    const items = flags.map((selected, i) => ({ id: `i${i}`, title: `$&${i}`, day: "Mon", selected }));
    const block = compile([{ type: "schedule_grid", items, commitSay: "{count} • {selected}" }]);
    const part = viewBlock(block, {}, words).parts[0];
    const chosen = items.filter((x) => x.selected);
    expect(part).toMatchObject({ commitSay: `${chosen.length} • ${chosen.map((x) => `Mon: ${x.title}`).join(", ")}` });
  });
});

test("2843279231: the only visible action leads even inside a group; otherwise only explicit leads do", () => {
  forAll(array(tuple(bool, bool), { min: 1, max: 6 }), (entries) => {
    const buttons = entries.map(([visible, primary], i) => ({
      label: `B${i}`,
      when: visible ? "1" : "0",
      primary,
      say: "Yes",
    }));
    const block = compile([{ type: "row", parts: [{ type: "actions", buttons }] }]);
    const row = viewBlock(block, {}, words).parts[0];
    if (row?.kind !== "row") throw Error();
    const actions = row.parts[0];
    const visible = buttons.filter((_, i) => entries[i]?.[0]);
    expect(actions?.kind === "actions" ? actions.buttons.map((b) => b.lead) : []).toEqual(
      visible.map((b) => visible.length === 1 || b.primary),
    );
  });
});
