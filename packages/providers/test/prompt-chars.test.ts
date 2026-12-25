import { describe, expect, test } from "bun:test";
import {
  blocksChars,
  type ContentBlock,
  IMAGE_CHARS,
  PDF_MEDIA_TYPE,
  PDF_PAGE_CHARS,
  promptChars,
  type ToolImage,
  type ToolSpec,
  toolImageChars,
} from "../src/types";

/** Original JSON.stringify + replacer reference implementation for parity checks. */
function referenceBlocksChars(content: ContentBlock[]): number {
  let images = 0;
  const json = JSON.stringify(content, (key, value) => {
    if (key !== "images" || !Array.isArray(value)) return value;
    for (const i of value as ToolImage[]) images += toolImageChars(i);
    return undefined;
  });
  return json.length + images;
}

describe("blocksChars and promptChars direct length sum", () => {
  test("exact parity with JSON.stringify reference on plain blocks without escapes", () => {
    const cases: ContentBlock[][] = [
      [],
      [{ type: "text", text: "Hello world" }],
      [{ type: "text", text: "Cached block", cache: true }],
      [{ type: "text", text: "Uncached restart", cache: false, restart: "anthropic" }],
      [
        {
          type: "tool_use",
          id: "toolu_01",
          name: "search_context",
          input: { query: "deploy", limit: 10, exact: true, filters: ["a", "b"], empty: null },
        },
      ],
      [
        {
          type: "tool_result",
          toolUseId: "toolu_01",
          content: "Found 3 items",
        },
      ],
      [
        {
          type: "tool_result",
          toolUseId: "toolu_02",
          content: "Permission denied",
          isError: true,
          restart: "anthropic",
        },
      ],
      [
        {
          type: "opaque",
          provider: "anthropic",
          data: { type: "thinking", thinking: "Step by step reasoning", signature: "sig_abc123" },
        },
      ],
      [
        { type: "text", text: "Let me check that." },
        {
          type: "tool_use",
          id: "toolu_99",
          name: "read_file",
          input: { path: "/app/src/index.ts", nested: { start: 1, end: 50, flags: [true, false, null] } },
        },
      ],
    ];
    for (const blocks of cases) {
      expect(blocksChars(blocks)).toBe(referenceBlocksChars(blocks));
    }
  });

  test("images and PDFs count via IMAGE_CHARS and PDF_PAGE_CHARS, never base64 length", () => {
    const hugeBase64 = "A".repeat(2_000_000);
    const png: ToolImage = { mediaType: "image/png", data: hugeBase64 };
    const pdf3: ToolImage = { mediaType: PDF_MEDIA_TYPE, data: hugeBase64, pages: 3, name: "report.pdf" };
    const pdfDefault: ToolImage = { mediaType: PDF_MEDIA_TYPE, data: hugeBase64 };

    const plain: ContentBlock[] = [{ type: "tool_result", toolUseId: "t1", content: "ok" }];
    const withPng: ContentBlock[] = [{ type: "tool_result", toolUseId: "t1", content: "ok", images: [png] }];
    const withMixed: ContentBlock[] = [
      { type: "tool_result", toolUseId: "t1", content: "ok", images: [png, pdf3, pdfDefault] },
    ];

    expect(blocksChars(withPng) - blocksChars(plain)).toBe(IMAGE_CHARS);
    expect(blocksChars(withMixed) - blocksChars(plain)).toBe(IMAGE_CHARS + 3 * PDF_PAGE_CHARS + PDF_PAGE_CHARS);
    expect(blocksChars(withPng)).toBe(referenceBlocksChars(withPng));
    expect(blocksChars(withMixed)).toBe(referenceBlocksChars(withMixed));
  });

  test("handles undefined properties, non-finite numbers, dates, nested images, and deep nesting safely", () => {
    const nested: ContentBlock[] = [
      {
        type: "tool_use",
        id: "tu_1",
        name: "complex",
        input: {
          keep: "val",
          omit: undefined,
          badNum: Number.NaN,
          infNum: Number.POSITIVE_INFINITY,
          arr: [1, undefined, "x"],
          when: new Date("2026-12-25T00:00:00.000Z"),
        },
      },
      {
        type: "opaque",
        provider: "anthropic",
        data: {
          nested: {
            images: [{ mediaType: "image/jpeg", data: "B".repeat(500_000) }],
          },
        },
      },
    ];
    expect(blocksChars(nested)).toBe(referenceBlocksChars(nested));

    // Deeply nested object stays bounded without stack overflow.
    const deep: Record<string, unknown> = {};
    let cur = deep;
    for (let i = 0; i < 100; i++) {
      const next: Record<string, unknown> = {};
      cur.child = next;
      cur = next;
    }
    expect(blocksChars([{ type: "tool_use", id: "d", name: "deep", input: deep }])).toBeGreaterThan(100);
  });

  test("promptChars matches system + messages + tools across strings, blocks, and tool specs", () => {
    const tools: ToolSpec[] = [
      {
        name: "search_context",
        description: "Search workspace memory.",
        inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
        stable: true,
      },
    ];
    const assistantBlocks: ContentBlock[] = [
      { type: "text", text: "Checking" },
      { type: "tool_use", id: "t1", name: "search_context", input: { query: "status" } },
    ];
    const toolResultBlocks: ContentBlock[] = [
      {
        type: "tool_result",
        toolUseId: "t1",
        content: "All systems green",
        images: [{ mediaType: "image/png", data: "X".repeat(100_000) }],
      },
    ];
    const request = {
      system: [{ text: "System block 1" }, { text: "System block 2", cache: true }],
      messages: [
        { role: "user" as const, content: "Hello" },
        { role: "assistant" as const, content: assistantBlocks },
        { role: "user" as const, content: toolResultBlocks },
      ],
      tools,
    };

    const expected =
      "System block 1".length +
      "System block 2".length +
      "Hello".length +
      referenceBlocksChars(assistantBlocks) +
      referenceBlocksChars(toolResultBlocks) +
      JSON.stringify(tools).length;

    expect(promptChars(request)).toBe(expected);
  });

  test("escaped multiline strings stay within tight accuracy without scanning or allocating copies", () => {
    const body = 'Line 1 "quoted"\nLine 2\tindented\n'.repeat(200);
    const blocks: ContentBlock[] = [{ type: "text", text: body }];
    const direct = blocksChars(blocks);
    const ref = referenceBlocksChars(blocks);
    // Unescaped direct length is slightly smaller than JSON-escaped length (no backslash inflation) and never larger.
    expect(direct).toBeLessThanOrEqual(ref);
    expect(direct).toBeGreaterThan(ref * 0.85);
  });
});
