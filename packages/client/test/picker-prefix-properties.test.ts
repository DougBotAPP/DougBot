import { expect, test } from "bun:test";
import { array, forAll, pick, tuple } from "@dougbot/ui/testing/property";
import { createSuggestions, markTerms, type SearchActor } from "../src/lib/search-filters";
import { norm } from "../src/lib/search-fold";

test("typing, erasing, editing and sorting results preserve the first matching directory rows", () => {
  const value = pick(["", "@", "#", "A", "a", "a-b", "Ação", "ação", "ΟΣ", "ΟΣΑ", "森", "😀", "  ab", "foo bar", "z"]);
  forAll(
    tuple(
      array(tuple(value, value), { max: 50 }),
      array(tuple(value, pick([0, 1, 2, 8, 12, -2, 2.5, NaN, Infinity])), { max: 18 }),
    ),
    ([names, queries]) => {
      const rows: SearchActor[] = names.map(([name, handle], i) => ({ id: String(i), type: "agent", name, handle }));
      const picker = createSuggestions();
      for (const [q, max] of queries) {
        const who = norm(q.replace(/^@/, ""));
        const where = norm(q.replace(/^[#@]/, ""));
        const people = picker.suggestActors(q, rows, max);
        const places = picker.suggestPlaces(q, rows, max);
        expect(people).toEqual(
          rows
            .filter((a) => [a.handle ?? "", ...a.name.split(/\s+/)].some((x) => norm(x).startsWith(who)))
            .slice(0, max),
        );
        expect(places).toEqual(
          rows.filter((p) => p.name.split(/[\s-]+/).some((x) => norm(x).startsWith(where))).slice(0, max),
        );
        people.reverse();
        places.length = 0;
      }
    },
  );
});

test("a full page may hide a later hit, a complete page can narrow without reading other rows", () => {
  let reads = 0;
  const rows = Array.from({ length: 500 }, (_, i) => ({
    id: String(i),
    type: "agent" as const,
    get name() {
      reads++;
      return i === 499 ? "Alpha" : "Ana";
    },
  }));
  const { suggestActors } = createSuggestions();
  expect(suggestActors("a", rows)).toHaveLength(8);
  const only = suggestActors("al", rows);
  expect(only[0]?.id).toBe("499");
  only.length = 0;
  reads = 0;
  expect(suggestActors("alp", rows)[0]?.id).toBe("499");
  expect(reads).toBe(1);
  expect(suggestActors("alpha", [{ id: "new", name: "Alpha", type: "agent" }])[0]?.id).toBe("new");
  expect(suggestActors("missing", rows)).toHaveLength(0);
  reads = 0;
  expect(suggestActors("missing too", rows)).toHaveLength(0);
  expect(reads).toBe(0);
});

test("the entire direct-offset alphabet keeps one UTF-16 unit per character after folding", () => {
  const chars = [];
  for (let i = 0; i <= 0x9fff; i++) {
    if ((i < 32 && ![9, 10, 13].includes(i)) || (i > 255 && i < 0x3400)) continue;
    chars.push(String.fromCharCode(i));
  }
  const input = chars.join("");
  const units = chars.map(norm);
  expect(units.every((x) => x.length === 1)).toBe(true);
  expect(norm(input)).toBe(units.join(""));
  expect(markTerms(input, ["森"])).toEqual([
    { text: input.slice(0, input.indexOf("森")) },
    { text: "森", mark: true },
    { text: input.slice(input.indexOf("森") + 1) },
  ]);
});
