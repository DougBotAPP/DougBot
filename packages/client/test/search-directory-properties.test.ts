import { expect, test } from "bun:test";
import { array, forAll, int, pick, tuple } from "@dougbot/ui/testing/property";
import {
  dedupe,
  markTerms,
  parseSearch,
  periodOf,
  type SearchActor,
  searchFilterInput,
} from "../src/lib/search-filters";

test("local periods keep all four digits, including years before 0100, and cover exactly the requested month", () => {
  forAll(tuple(int(0, 99), int(1, 12)), ([year, month]) => {
    const key = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`;
    const span = periodOf(key);
    expect(span?.start.getFullYear()).toBe(year);
    expect(span?.start.getMonth()).toBe(month - 1);
    expect(span?.end.getFullYear()).toBe(year + Number(month === 12));
    expect(span?.end.getMonth()).toBe(month % 12);
    expect(periodOf(`${key}-00`)).toBeNull();
    expect(periodOf(`${key}-01`)?.start).toEqual(span?.start);
  });
  expect(periodOf("0000-02-29")).toBeTruthy();
  expect(periodOf("0100-02-29")).toBeNull();
  const year = periodOf("0099");
  expect(year?.end.getFullYear()).toBe(100);
});

test("a partial match inside a decomposed syllable marks the entire source character exactly once", () => {
  forAll(
    tuple(pick(["각", "갔", "값", "갉"]), pick(["", "Café ", "😀 ", "Ω"]), pick(["", "⛄", " abc"])),
    ([char, left, right]) => {
      for (const unit of char.normalize("NFD")) {
        expect(markTerms(left + char + right, [unit, unit])).toEqual([
          ...(left ? [{ text: left }] : []),
          { text: char, mark: true },
          ...(right ? [{ text: right }] : []),
        ]);
      }
    },
  );
});

test("marks cover the union of matches, preserve case and never introduce empty spans", () => {
  forAll(
    tuple(
      array(pick(["a", "b", "A", "B", " ", "á", "ã", "👋", "c"])),
      array(pick(["a", "b", "ab", "BA", "👋", " ", "", "Á", "bc"])),
    ),
    ([chars, terms]) => {
      const text = chars.join("");
      const folded = text.toLowerCase().replace(/[áã]/g, "a");
      const expected = Array<boolean>(text.length).fill(false);
      for (const raw of terms) {
        const word = raw === "Á" ? "a" : raw.toLowerCase();
        if (word)
          for (let start = folded.indexOf(word); start >= 0; start = folded.indexOf(word, start + word.length))
            expected.fill(true, start, start + word.length);
      }
      const parts = markTerms(text, terms);
      expect(parts.map((p) => p.text).join("")).toBe(text);
      expect(parts.flatMap((p) => Array(p.text.length).fill(!!p.mark))).toEqual(expected);
      expect(parts.every((p, i) => (!text || p.text.length > 0) && (!i || p.mark !== parts[i - 1]?.mark))).toBe(true);
    },
    { runs: 500 },
  );
});

test("handles beat earlier names, duplicates keep their first row and new directories invalidate old hits", () => {
  const token = pick(["Ada", "lia", "São", "sao", "東京", "x", ""]);
  const fold = (s: string) =>
    s
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
  forAll(array(tuple(token, token), { min: 22, max: 70 }), (data) => {
    const rows: SearchActor[] = data.map(([name, handle], i) => ({
      id: String(i),
      type: i % 2 ? "person" : "agent",
      name,
      handle,
    }));
    for (const actors of [rows, rows.toReversed(), rows.slice(0, 6)]) {
      const dir = { actors, places: actors };
      for (const q of ["x", "lia", "sao", "東京", "absent", "ada", "x"]) {
        const named = actors.find((a) => fold(a.name) === q);
        const actor = actors.find((a) => a.handle && fold(a.handle) === q) ?? named;
        const parsed = parseSearch(`from:@${q} in:#${q}`, dir);
        expect(parsed.chips).toEqual([
          ...(actor ? [{ op: "from" as const, actor }] : []),
          ...(named ? [{ op: "in" as const, place: named }] : []),
        ]);
      }
    }
  });
});

test("one place per id survives at its last position and filter arrays belong to their own request", () => {
  forAll(array(int(0, 40), { max: 120 }), (ids) => {
    const chips = ids.map((id) => ({ op: "in" as const, place: { id: String(id), name: "same" } }));
    const expected = ids.filter((id, i) => i === ids.lastIndexOf(id)).map(String);
    const once = dedupe(chips);
    expect(dedupe(once)).toEqual(once);
    const out = searchFilterInput(once);
    expect(out.in ?? []).toEqual(expected);
    out.in?.push("extra");
    expect(searchFilterInput(once).in ?? []).toEqual(expected);
  });
});

test("each Latin-1 character keeps its own source boundaries between other scripts, cold or warm", () => {
  const alphabet = Array.from({ length: 256 }, (_, i) => String.fromCodePoint(i));
  for (const ch of [...alphabet, ...alphabet.reverse()]) {
    const word = ch
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
    expect(markTerms(`🎈${ch}東京`, [word])).toEqual([{ text: "🎈" }, { text: ch, mark: true }, { text: "東京" }]);
  }
});
