import { expect, test } from "bun:test";
import { lineChanges } from "../src/lib/agent-edit";
import { draftComparison, draftEdits, draftValues } from "../src/lib/approval-draft";
import { restoreHunk, revisionHunks } from "../src/lib/copy-craft";

function sequences(alphabet: string[], depth: number): string[][] {
  if (!depth) return [[]];
  const shorter = sequences(alphabet, depth - 1);
  return [[], ...shorter.flatMap((s) => alphabet.map((c) => [...s, c]))];
}

test("line counts retain the largest shared subsequence, including empty and trailing lines", () => {
  const cases = sequences(["", "a", "a\r"], 4)
    .filter((s) => s.length)
    .map((lines) => {
      const subsets = Array.from({ length: 1 << lines.length }, (_, mask) => lines.filter((_, i) => mask & (1 << i)));
      return { lines, subsets: new Map(subsets.map((s) => [JSON.stringify(s), s.length])) };
    });
  for (const a of cases)
    for (const b of cases) {
      let same = 0;
      for (const [s, n] of a.subsets) if (b.subsets.has(s)) same = Math.max(same, n);
      expect(lineChanges(a.lines.join("\n"), b.lines.join("\n"))).toEqual({
        added: b.lines.length - same,
        removed: a.lines.length - same,
      });
    }
});

test("one change among thousands of blank lines counts only the changed line", () => {
  for (const n of [128, 4096, 24_999]) {
    const edge = "\n".repeat(n);
    expect(lineChanges(`${edge}a${edge}`, `${edge}b${edge}`)).toEqual({ added: 1, removed: 1 });
  }
});

test("04957afed4: revision details refer to disjoint UTF-16 ranges and undo exactly the edits", () => {
  const cases = sequences(["a", " ", "\r\n", "🙂", "e\u0301"], 3).map((s) => s.join(""));
  for (const before of cases)
    for (const now of cases) {
      const changes = revisionHunks(before, now);
      let end = 0;
      for (const h of changes) {
        expect(h.at).toBeGreaterThanOrEqual(end);
        end = h.at + h.now.length;
        expect(now.slice(h.at, end)).toBe(h.now);
        expect(restoreHunk(now, h)).toBe(now.slice(0, h.at) + h.before + now.slice(end));
      }
      expect(changes.reduceRight(restoreHunk, now)).toBe(before);
    }
});

test("unequal whitespace tokens still share individual characters at their edges", () => {
  for (const prefix of ["", "🙂", "e\u0301"]) {
    for (const spaces of [" ", "\t", "\r\n", " \t "]) {
      const shorter = prefix + spaces;
      const longer = `${shorter} `;
      expect(revisionHunks(shorter, longer)).toEqual([{ before: "", now: " ", at: shorter.length }]);
      expect(revisionHunks(longer, shorter)).toEqual([{ before: " ", now: "", at: shorter.length }]);
    }
  }
});

test("a repeated word pins the suffix and favors an insertion on ties for each individual undo", () => {
  for (const prefix of ["", "🙂 ", "x\n\n", "e\u0301\t"]) {
    expect(revisionHunks(`${prefix}a`, `${prefix}b a a`)).toEqual([{ before: "", now: "b a ", at: prefix.length }]);
    const now = `${prefix}b a a b`;
    expect(revisionHunks(`${prefix}a b a`, now).map((h) => restoreHunk(now, h))).toEqual(
      ["a a b", "b a b", "b a a b a"].map((text) => prefix + text),
    );
  }
});

test("the 400,000 token-pair cutoff is inclusive and applies only to the middle", () => {
  const tokens = (n: number, word: string) =>
    Array.from({ length: n }, (_, i) => (i % 2 ? " " : i === 100 ? "shared" : word)).join("");
  for (const n of [639, 640, 641]) {
    const a = tokens(625, "a"),
      b = tokens(n, "b");
    const start = "keep ".repeat(500);
    const hunks = revisionHunks(start + a, start + b);
    if (n === 641) expect(hunks).toEqual([{ before: a, now: b, at: start.length }]);
    else expect(hunks.length).toBeGreaterThan(1);
    expect(hunks.reduceRight(restoreHunk, start + b)).toBe(start + a);
  }
});

test("566fd6383f: an approval compares even edits after the first twelve and sends the full normalized body", () => {
  for (const n of [1, 12, 13, 35]) {
    const body = (word: string, nl: string) => Array.from({ length: n }, (_, i) => `${word} keep${i}`).join(nl);
    const editable = {
      from: null,
      subject: null,
      bcc: null,
      body: { value: body("old", "\r\n"), maxLength: 5000, required: true },
    };
    const values = { ...draftValues(editable), body: body("new", "\r\n") };
    const comparison = draftComparison({ editable, values });
    expect(comparison.count).toBe(n);
    expect(comparison.fields[0]?.sides.map(({ parts }) => parts.map((p) => p.text).join(""))).toEqual([
      body("old", "\n"),
      body("new", "\n"),
    ]);
    expect(draftEdits(editable, values)).toEqual({ body: body("new", "\n") });
  }
});
