import { describe, expect, test } from "bun:test";
import { blocksLength, blockText, clipBlocks, normalizeRuns } from "../src/document/blocks";
import type { DocBlock, DocRun } from "../src/document/types";

describe("document blocks length and run normalization", () => {
  test("blocksLength matches summed blockText lengths across all block types and nested structures", () => {
    const blocks: DocBlock[] = [
      { type: "paragraph", runs: [{ text: "Hello " }, { text: "world", bold: true }] },
      { type: "heading", level: 2, runs: [{ text: "Title" }] },
      { type: "horizontal_rule" },
      { type: "code_block", language: "ts", text: "const x = 1;\nconst y = 2;" },
      { type: "image", asset: "img-1", alt: "Diagram" },
      { type: "image", asset: "img-2" },
      {
        type: "blockquote",
        blocks: [
          { type: "paragraph", runs: [{ text: "Line one" }] },
          {
            type: "blockquote",
            blocks: [
              { type: "paragraph", runs: [{ text: "Nested A" }] },
              { type: "paragraph", runs: [{ text: "Nested B" }] },
            ],
          },
          { type: "paragraph", runs: [] },
        ],
      },
      {
        type: "table",
        rows: [
          [
            {
              blocks: [
                { type: "paragraph", runs: [{ text: "R1C1P1" }] },
                { type: "paragraph", runs: [{ text: "R1C1P2" }] },
              ],
            },
            { blocks: [{ type: "paragraph", runs: [{ text: "R1C2" }] }] },
          ],
          [
            { blocks: [{ type: "paragraph", runs: [] }] },
            { blocks: [{ type: "paragraph", runs: [{ text: "R2" }, { text: "C2", italic: true }] }] },
          ],
        ],
      },
      { type: "table", rows: [] },
      { type: "blockquote", blocks: [] },
    ];

    const expected = blocks.reduce((sum, block) => sum + blockText(block).length, 0);
    expect(blocksLength(blocks)).toBe(expected);
  });

  test("normalizeRuns handles marks, CRLF, hard breaks, invalid attrs and neighbor merging", () => {
    expect(normalizeRuns(null)).toEqual([]);
    expect(normalizeRuns([])).toEqual([]);
    expect(
      normalizeRuns([
        null,
        { text: "" },
        { text: "plain " },
        { text: "still plain", color: "not-a-color", link: "javascript:alert(1)" },
        { text: "bold\r\nline2\n\nline3\r", bold: true, color: "#123456", link: "https://example.com" },
        { text: "\n", bold: true },
        { text: "tail", bold: true, color: "#123456", link: "https://example.com" },
        { text: " more", bold: true, color: "#123456", link: "https://example.com" },
        { text: "plain\r\nwith\nbreaks" },
      ]),
    ).toEqual([
      { text: "plain still plain" },
      { text: "bold", bold: true, color: "#123456", link: "https://example.com" },
      { text: "\n" },
      { text: "line2", bold: true, color: "#123456", link: "https://example.com" },
      { text: "\n\n" },
      { text: "line3", bold: true, color: "#123456", link: "https://example.com" },
      { text: "\n\n" },
      { text: "tail more", bold: true, color: "#123456", link: "https://example.com" },
      { text: "plain\nwith\nbreaks" },
    ]);
  });

  test("normalizeRuns and blocksLength stay fast and exact on large documents", () => {
    const runs: DocRun[] = Array.from({ length: 2_000 }, (_, i) =>
      i % 2 === 0
        ? { text: `word${i} `, bold: true, color: "#112233" }
        : { text: `part${i} `, bold: true, color: "#112233" },
    );
    const normalized = normalizeRuns(runs);
    expect(normalized).toHaveLength(1);
    expect(normalized[0]?.bold).toBe(true);
    expect(normalized[0]?.color).toBe("#112233");

    const blocks: DocBlock[] = Array.from({ length: 1_000 }, (_, i) => ({
      type: "paragraph",
      runs: [{ text: `Paragraph ${i} ` }, { text: "body", italic: true }],
    }));
    const expected = blocks.reduce((sum, block) => sum + blockText(block).length, 0);
    expect(blocksLength(blocks)).toBe(expected);

    const clipped = clipBlocks(blocks, 50);
    expect(clipped.length).toBeGreaterThan(0);
    expect(clipped.length).toBeLessThan(10);
  });
});
