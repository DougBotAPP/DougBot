import { expect, test } from "bun:test";
import { clipWhole } from "@dougbot/ui/clip";
import { plainLine } from "@dougbot/ui/markdown";
import { array, forAll, int, pick, tuple } from "@dougbot/ui/testing/property";
import { replyExcerpt } from "../src/messages";
import { notificationSnippet } from "../src/notifications";

// ac4bede1aa, 539859c570. Render the label before clipping so destinations and marked ids stay out of previews.
for (const render of [replyExcerpt, notificationSnippet]) {
  test(`${render.name} keeps Markdown labels and complete characters across the source window`, () => {
    for (const limit of [1, 2, 15, 80, 200, 280]) {
      const pad = " ".repeat(8 * limit - 1);
      for (const source of [
        `[file](https://example.test/${"x".repeat(8 * limit)}) done`,
        `${pad}💬 tail`,
        `${"1".repeat(8 * limit)}. item\n2. next`,
        `${"**Olá** e [guia](https://ex.org) ".repeat(limit)}|valor\n---|---`,
        `${" **Oi** como está?\n".repeat(limit)}fim`,
        `a () ${"text - ".repeat(2 * limit)} id=12345678-1234-1234-1234-123456789abc`,
        `${"**x** ".repeat(limit)}[link](${"a".repeat(8 * limit)})`,
        `${pad}id=12345678-1234-1234-1234-123456789abc ok`,
      ]) {
        expect(render(source, limit)).toBe(clipWhole(plainLine(source), limit));
      }
    }
  });
  test(`${render.name} uses the same visible prefix as the complete message`, () => {
    const fragments = [
      "abc",
      "A test. ",
      "A\u00a0B\u2002C ",
      "01. ",
      "**long**",
      "\r\n",
      "\n\n",
      "\n",
      "\t",
      "   ",
      "é",
      "a\u0301",
      "👩🏿‍💻",
      "\u200d",
      "|---|",
      "| a |",
      "[show](http://x.test)",
      "~~~",
      "<details>",
      "</details>",
      String.fromCharCode(96).repeat(3),
      "# title",
      "> a",
      "  - item",
      "[[wiki|label]]",
    ];
    forAll(
      tuple(int(1, 36), array(pick(fragments), { max: 120 })),
      ([limit, parts]) => {
        const source = parts.join("");
        expect(render(source, limit)).toBe(clipWhole(plainLine(source), limit));
      },
      { runs: 500, maxSize: 120 },
    );
  });
}
