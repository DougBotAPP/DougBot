import { expect, test } from "bun:test";
import { consultSubject } from "@dougbot/ui/agent-talk";
import { array, forAll, int, pick, tuple } from "@dougbot/ui/testing/property";
import { clipText } from "@dougbot/ui/widgets/spec";
import { foldTalk } from "../src/lib/agent-talk";
import { cleanStem } from "../src/lib/delivery-kit";
import { shortTarget } from "../src/lib/format";
import { parseMarkdown, plainLines } from "../src/lib/markdown";
import { routineTitle } from "../src/lib/routine-view";
import { excerpt } from "../src/lib/text";

test("ee85905491 929fd19a88: a subject, team card and page start at the same lines of prose", () => {
  const lines = [
    "",
    "  ",
    "## Header",
    "---",
    "***",
    "```txt",
    "```",
    "**Some** words.",
    "> Heading?",
    "- **Do** this",
    "    continue",
    "144. Done",
    "145. Next",
    "[guide](doc)",
    "![[image.png]]",
    "| a | b |",
    "| --- | --- |",
    "Ana💡",
    "```js```",
    "<details>",
    "~~gone~~",
    "👩🏿‍💻",
  ];
  forAll(
    tuple(int(0, 535), array(pick(lines), { max: 40 }), pick(["\r\n", "\n", "\r"])),
    ([pad, parts, nl]) => {
      const source = [`# ${"h".repeat(pad)}`, ...parts, "", "Next", "line", "last", "", "More ".repeat(110)].join(nl);
      const all = plainLines(source);
      const blocks = parseMarkdown(source, { breaks: true });
      for (const n of [1, 3]) {
        const wanted = all.slice(0, n);
        expect(plainLines(source, n)).toEqual(wanted);
        expect(plainLines(blocks, n)).toEqual(wanted);
        expect(excerpt(source, 10000, n)).toBe(wanted.join("\n"));
      }
      const first = all[0] ?? "";
      expect(consultSubject(source)).toBe(clipText(first.match(/^.*?[.!?…](?=\s|$)/)?.[0] ?? first, 120));
    },
    { runs: 800, maxSize: 40 },
  );
});

test("ee85905491: blank lines inside a fence never turn the rest of the code into prose", () => {
  for (const nl of ["\n", "\r", "\r\n"])
    for (const padding of [0, 1, 240, 248, 253, 254, 255, 256, 257, 490, 500, 509, 510, 511, 512, 513, 900]) {
      const prefix = [
        "# T",
        "Ana💡",
        "",
        "```",
        "x".repeat(padding),
        "",
        "not prose",
        "```",
        "",
        "> Answer.",
        "- Next",
      ].join(nl);
      const source = prefix + nl + "tail".repeat(300);
      expect(excerpt(source, 160, 1)).toBe("Ana💡");
      expect(excerpt(source, 280)).toBe("Ana💡\nAnswer.\nNext");
    }
});

test("8d7f9ec74d: complete lines and sentences take precedence over a longer fragment", () => {
  for (const end of [".", "!", "?", "…", ""])
    for (const gap of end ? [" ", "\n"] : ["\n"])
      for (const length of [1, 10, 40, 120]) {
        const first = "a".repeat(length) + end;
        const source = first + gap + "later ".repeat(90);
        for (let extra = 0; extra < 10; extra++) expect(excerpt(source, first.length + extra)).toBe(first);
        expect(excerpt(source, 0)).toBe("");
      }
});

test("64fb3c7be4: a clipped emoji or combining sequence stays whole across surfaces", () => {
  for (const cluster of ["🚀", "👩🏿‍💻", "🇧🇷", "1️⃣", "q\u0308"]) {
    for (let inside = 1; inside < cluster.length; inside++) {
      const fill = (n: number) => "z".repeat(n - inside);
      const source = (n: number) => fill(n) + cluster + "x".repeat(1500);
      expect(excerpt(source(159), 160, 1)).toBe(`${fill(159)}…`);
      expect(foldTalk(source(360), 40)?.lead).toBe(`${fill(360)}…`);
      expect(consultSubject(source(119))).toBe(`${fill(119)}…`);
      expect(cleanStem(source(90))).toBe(fill(90));
      expect(shortTarget(source(40))).toBe(fill(40));
      expect(routineTitle({ name: source(40), prompt: source(40) })).toBe(`${fill(40)}…`);
    }
  }
});

test("word thresholds retain each surface's original strict or inclusive midpoint", () => {
  for (let at = 1; at < 360; at++) {
    const prefix = "x".repeat(at);
    const text = `${prefix} ${"y".repeat(1600)}`;
    const expected = (limit: number, after: number) => (at > after && at < limit ? prefix : text.slice(0, limit));
    expect(clipText(text, 120)).toBe(`${expected(119, 59).trimEnd()}…`);
    expect(cleanStem(text)).toBe(expected(90, 54));
    expect(shortTarget(text)).toBe(expected(40, 20));
    expect(foldTalk(text, 40)?.lead).toBe(`${expected(360, 216).trimEnd()}…`);
    expect(excerpt(text, 160, 1)).toBe(`${expected(159, 0)}…`);
  }
});

test("reusing parsed blocks stops after the last requested nonempty line", () => {
  for (const n of [1, 3, 10]) {
    const source = [
      "# Title",
      "",
      "```",
      "body",
      "```",
      ...Array.from({ length: n }, (_, i) => `- **Word** ${i}`),
    ].join("\n");
    const blocks = parseMarkdown(source, { breaks: true });
    const expected = plainLines(source);
    expect(expected).toHaveLength(n);
    const missing = blocks.length;
    Object.defineProperty(blocks, missing, {
      get() {
        throw new Error("read past the requested prose");
      },
    });
    expect(plainLines(blocks, n)).toEqual(expected);
  }
});
