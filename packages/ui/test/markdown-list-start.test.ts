import { describe, expect, test } from "bun:test";
import { parseMarkdown } from "../src/markdown";

describe("an ordered list split by paragraphs", () => {
  test("each part keeps the number it was written with", () => {
    const blocks = parseMarkdown("1. MAGI-2\n\nA paragraph.\n\n2. Opus\n\nAnother.\n\n3. Muse");
    const lists = blocks.filter((b) => b.type === "list");
    expect(lists.map((b) => (b.type === "list" ? (b.start ?? 1) : 0))).toEqual([1, 2, 3]);
  });

  test("a list from 1 and an unordered one carry no start", () => {
    const [ordered, , bullets] = parseMarkdown("1. a\n2. b\n\npara\n\n- x");
    expect(ordered).toEqual({ type: "list", ordered: true, items: ["a", "b"] });
    expect(bullets).toEqual({ type: "list", ordered: false, items: ["x"] });
  });
});

describe("a reply that opens with a large number", () => {
  test("is a sentence, not the 144th item of a list", () => {
    expect(parseMarkdown("144. Tudo pronto por aqui após o reinício.")).toEqual([
      { type: "paragraph", text: "144. Tudo pronto por aqui após o reinício." },
    ]);
  });

  test("a real list that far keeps being one", () => {
    const [list] = parseMarkdown("144. a\n145. b");
    expect(list).toEqual({ type: "list", ordered: true, items: ["a", "b"], start: 144 });
  });
});
