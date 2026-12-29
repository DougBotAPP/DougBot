import { expect, test } from "bun:test";
import { type DiffLine, diffBlocks, diffLines } from "@dougbot/ui/diff";
import { lineDiff, mergeLines } from "../src/context/proposals";
import { unifiedPatch, diffLines as wikiDiff } from "../src/wiki";

// Try all edit scripts on small inputs. Among equally short ones, keep, then delete, then insert.
function shortest(a: string[], b: string[]): string {
  if (!a.length) return "+".repeat(b.length);
  if (!b.length) return "-".repeat(a.length);
  const choices = [
    ...(a[0] === b[0] ? [` ${shortest(a.slice(1), b.slice(1))}`] : []),
    `-${shortest(a.slice(1), b)}`,
    `+${shortest(a, b.slice(1))}`,
  ];
  return choices.reduce((x, y) => (x.length <= y.length ? x : y));
}

test("all binary line sequences through length four choose the canonical shortest script, even with repeated blank lines", () => {
  const samples: string[][] = [[]];
  for (let n = 0; n < 4; n++)
    for (const lines of samples.filter((s) => s.length === n))
      for (const text of ["", "+x"]) samples.push([...lines, text]);
  for (const x of samples)
    for (const y of samples) {
      const diff = diffLines(x, y);
      expect(diff.map((l) => (l.kind === "same" ? " " : l.kind === "add" ? "+" : "-")).join("")).toBe(shortest(x, y));
      expect(diff.filter((l) => l.kind !== "add").map((l) => l.text)).toEqual(x);
      expect(diff.filter((l) => l.kind !== "del").map((l) => l.text)).toEqual(y);
      if (!x.length || !y.length) continue;
      const before = x.join("\n"),
        after = y.join("\n");
      expect(lineDiff(before, after)).toBe(
        diff.map((l) => (l.kind === "same" ? " " : l.kind === "add" ? "+" : "-") + l.text).join("\n"),
      );
      const wiki = wikiDiff(before, after);
      expect(wiki.filter((l) => l.type !== "add").map((l) => l.text)).toEqual(x);
      expect(wiki.filter((l) => l.type !== "del").map((l) => l.text)).toEqual(y);
    }
});

test("a587bd9440 49e3692855: independent edits commute, overlapping replacements or insertions at the same place conflict", () => {
  const lines = ["first", "bravo", "chárlie", "例", "last"];
  const edits: { start: number; end: number }[] = [];
  for (let start = 0; start <= lines.length; start++)
    for (let end = start; end <= lines.length; end++) edits.push({ start, end });
  const apply = (s: string[], edit: (typeof edits)[number], text: string) => [
    ...s.slice(0, edit.start),
    text,
    ...s.slice(edit.end),
  ];
  for (const x of edits)
    for (const y of edits) {
      const left = apply(lines, x, "ours"),
        right = apply(lines, y, "theirs");
      const merged =
        x.start === y.start
          ? null
          : x.end <= y.start
            ? apply(right, x, "ours")
            : y.end <= x.start
              ? apply(left, y, "theirs")
              : null;
      for (const [a, b] of [
        [left, right],
        [right, left],
      ] as const)
        expect(mergeLines(lines.join("\n"), a.join("\n"), b.join("\n"))).toBe(merged?.join("\n") ?? null);
    }
});

test("unchanged lines are shown or folded exactly once, including zero and overlapping context", () => {
  for (let n = 1; n < 12; n++)
    for (let context = 0; context <= 6; context++)
      for (let fold = 0; fold <= 5; fold++) {
        const body = Array.from({ length: n }, (_, i) => String(i));
        const blocks = diffBlocks(diffLines(body, ["first", ...body, "last"]), context, fold);
        let pos = 0;
        for (const block of blocks) {
          if (block.kind === "fold") {
            expect(block.count).toBeGreaterThan(0);
            pos += block.count;
          }
          if (block.kind === "same")
            for (const line of block.text.split("\n")) expect(line).toBe(body[pos++] as string);
        }
        expect(pos).toBe(n);
        expect(blocks.filter((b) => b.kind === "fold").map((b) => b.count)).toEqual(
          n > fold && n > 2 * context ? [n - 2 * context] : [],
        );
      }
});

test("wiki patch offsets refer to both original sequences across separated insertions and deletions", () => {
  for (let spacing = 7; spacing < 19; spacing++) {
    const a = Array.from({ length: 200 }, (_, i) => String(i));
    const b = a.flatMap((line, i) => (i % spacing ? [line] : i % (spacing * 2) ? [] : [line, "extra"]));
    const patch = unifiedPatch(wikiDiff(a.join("\n"), b.join("\n")), "a", "b");
    let hunks = 0;
    for (const match of patch.matchAll(/^@@ -(\d+),(\d+) \+(\d+),(\d+) @@\n((?:[+ -].*\n)+)/gm)) {
      const [, start, count, to, size, body] = match;
      const rows = body?.slice(0, -1).split("\n") ?? [];
      const portion = (s: string[], at = "", n = "") => s.slice(Number(at) - 1, Number(at) - 1 + Number(n));
      expect(rows.filter((l) => l[0] !== "+").map((l) => l.slice(1))).toEqual(portion(a, start, count));
      expect(rows.filter((l) => l[0] !== "-").map((l) => l.slice(1))).toEqual(portion(b, to, size));
      hunks++;
    }
    expect(hunks).toBeGreaterThan(1);
    expect(hunks).toBe(patch.split("\n@@ -").length - 1);
  }
});

test("reordered unique lines keep the first possible new column and repeated lines prefer equal heads", () => {
  for (const n of [2, 3, 8, 64, 2000]) {
    const lines = Array.from({ length: n }, (_, i) => String(i));
    const reverse = diffLines(lines, lines.slice().reverse());
    expect(reverse.filter((l) => l.kind === "same").map((l) => l.text)).toEqual([String(n - 1)]);
    const repeated = Array.from({ length: n }, (_, i) => String(i % 2));
    const shifted = repeated.slice(1).concat(repeated[0] as string);
    expect(diffLines(repeated, shifted)).toEqual([
      { kind: "del", text: "0" },
      ...repeated.slice(1).map((text) => ({ kind: "same" as const, text })),
      { kind: "add", text: "0" },
    ]);
  }
});

test("across word and block boundaries every edit agrees with a scalar LCS walk", () => {
  for (const n of [31, 32, 33, 127, 128, 129, 257])
    for (const m of [31, 32, 33, 65, 129, 259])
      for (const alphabet of [11, Math.floor((n * m) / (n + m)), Math.ceil((n * m) / (n + m)) + 1, 521]) {
        // Straddle the match budget with repeated and almost unique rows.
        const a = Array.from({ length: n }, (_, i) => String((3 * i + Math.floor(i / 7)) % alphabet));
        const b = Array.from({ length: m }, (_, i) => String((7 * i + Math.floor(i / 5) + 2) % alphabet));
        const table = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
        const at = (i: number, j: number) => table[i]?.[j] ?? 0;
        for (let i = n - 1; i >= 0; i--) {
          const row = table[i] as Uint16Array;
          for (let j = m - 1; j >= 0; j--)
            row[j] = a[i] === b[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
        }
        let i = 0,
          j = 0;
        const expected: DiffLine[] = [];
        while (i < n || j < m) {
          if (a[i] === b[j]) {
            expected.push({ kind: "same", text: a[i++] as string });
            j++;
          } else if (i < n && (j === m || at(i + 1, j) >= at(i, j + 1)))
            expected.push({ kind: "del", text: a[i++] as string });
          else expected.push({ kind: "add", text: b[j++] as string });
        }
        expect(diffLines(a, b)).toEqual(expected);
      }
});
