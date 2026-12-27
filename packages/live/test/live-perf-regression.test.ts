import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import { readBlocks } from "../src/document/yjs";
import { FUNCTION_NAMES, functionNames } from "../src/spreadsheet/formula";
import { ptNameOf } from "../src/spreadsheet/formula/names-pt";
import { sheetLocale } from "../src/spreadsheet/locale";

describe("spreadsheet functionNames caching", () => {
  test("returns frozen cached lists per fnNames locale with identical sorted entries", () => {
    const enA = sheetLocale("en-US");
    const enB = sheetLocale("en-GB");
    const ptA = sheetLocale("pt-BR");
    const ptB = sheetLocale("pt-PT");

    const en1 = functionNames(enA);
    const en2 = functionNames(enB);
    const pt1 = functionNames(ptA);
    const pt2 = functionNames(ptB);

    expect(en1).toBe(en2);
    expect(pt1).toBe(pt2);
    expect(en1).not.toBe(pt1);
    expect(Object.isFrozen(en1)).toBe(true);
    expect(Object.isFrozen(pt1)).toBe(true);
    expect(Object.isFrozen(en1[0])).toBe(true);
    expect(Object.isFrozen(pt1[0])).toBe(true);

    const expectedEn = FUNCTION_NAMES.map((canonical) => ({ name: canonical, canonical })).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    const expectedPt = FUNCTION_NAMES.map((canonical) => ({ name: ptNameOf(canonical), canonical })).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    expect(en1).toEqual(expectedEn);
    expect(pt1).toEqual(expectedPt);
  });
});

describe("Yjs document reading parity and stack safety", () => {
  test("plainOf and wordsOf read raw text without XML tags, skipping embeds and respecting hard_break", () => {
    const doc = new Y.Doc();
    const frag = doc.getXmlFragment("content");
    doc.transact(() => {
      const code = new Y.XmlElement("code_block");
      code.setAttribute("id", "cb1");
      code.setAttribute("language", "ts");
      const xt = new Y.XmlText();
      xt.applyDelta([
        { insert: "const x = 1 < 2 && 3 > 0; \"hi\" & 'ok';", attributes: { bold: {}, code: {} } },
        { insert: { customEmbed: 1 } },
        { insert: " // emoji 🚀", attributes: { "link--aBcDeFgH": { href: "https://example.com" } } },
      ]);
      const br = new Y.XmlElement("hard_break");
      const xt2 = new Y.XmlText();
      xt2.applyDelta([{ insert: "next line", attributes: { italic: {} } }]);
      code.insert(0, [xt, br, xt2]);

      const table = new Y.XmlElement("table");
      table.setAttribute("id", "t1");
      const row = new Y.XmlElement("table_row");
      const cell = new Y.XmlElement("table_cell");
      const cellHeading = new Y.XmlElement("heading");
      cellHeading.setAttribute("level", "2");
      const cellText = new Y.XmlText();
      cellText.applyDelta([
        { insert: "<b>raw</b> ", attributes: { bold: {} } },
        { insert: "cell", attributes: { "underline--12345678": {} } },
      ]);
      cellHeading.insert(0, [cellText]);
      cell.insert(0, [cellHeading]);
      row.insert(0, [cell]);
      table.insert(0, [row]);

      frag.insert(0, [code, table]);
    });

    const blocks = readBlocks(frag);
    expect(blocks[0]).toEqual({
      id: "cb1",
      type: "code_block",
      language: "ts",
      text: "const x = 1 < 2 && 3 > 0; \"hi\" & 'ok'; // emoji 🚀\nnext line",
    });
    expect(blocks[1]).toEqual({
      id: "t1",
      type: "table",
      rows: [[{ blocks: [{ type: "paragraph", runs: [{ text: "<b>raw</b> cell" }] }] }]],
    });
  });

  test("decodes hashed and unhashed marks identically and handles large formatted text without stack overflow", () => {
    const doc = new Y.Doc();
    const frag = doc.getXmlFragment("content");
    doc.transact(() => {
      const pHashed = new Y.XmlElement("paragraph");
      const xtHashed = new Y.XmlText();
      xtHashed.applyDelta([
        { insert: "styled", attributes: { "bold--AbCd1234": {}, "link--+/=09aAZ": { href: "https://a.test" } } },
        { insert: " plain", attributes: { "color--12345678": { color: "#112233" } } },
      ]);
      pHashed.insert(0, [xtHashed]);

      // Exceeds typical JS call-argument spread limits (~65k) to verify no push(...arr) stack overflow.
      const pHuge = new Y.XmlElement("paragraph");
      const xtHuge = new Y.XmlText();
      const ops: { insert: string; attributes: Record<string, unknown> }[] = [];
      for (let i = 0; i < 70_000; i++) {
        ops.push({ insert: "a", attributes: i & 1 ? { bold: {} } : { italic: {} } });
      }
      xtHuge.applyDelta(ops);
      pHuge.insert(0, [xtHuge]);

      frag.insert(0, [pHashed, pHuge]);
    });

    const blocks = readBlocks(frag);
    expect(blocks[0]).toEqual({
      type: "paragraph",
      runs: [
        { text: "styled", bold: true, link: "https://a.test" },
        { text: " plain", color: "#112233" },
      ],
    });
    expect(blocks[1]?.type).toBe("paragraph");
    if (blocks[1]?.type === "paragraph") {
      expect(blocks[1].runs).toHaveLength(70_000);
    }
  });
});
