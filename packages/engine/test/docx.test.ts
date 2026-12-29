import { afterEach, expect, test } from "bun:test";
import { artifactFile, crc32, createArtifact, markdownToDocx, readZip } from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const parts = (docx: Uint8Array) =>
  Object.fromEntries(
    readZip(docx, { maxFiles: 50, maxBytes: 5_000_000 }).map((e) => [e.path, new TextDecoder().decode(e.data)]),
  );

test("crc32 matches the standard check value", () => {
  expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
});

test("crc32 matches reference IEEE-802.3 across empty, 1-byte, odd, subarray, and multi-MB buffers", () => {
  const refTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    refTable[n] = c >>> 0;
  }
  const refCrc32 = (data: Uint8Array) => {
    let c = 0xffffffff;
    for (let i = 0; i < data.length; i++) c = (refTable[(c ^ (data[i] as number)) & 0xff] as number) ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };

  // Empty buffer
  expect(crc32(new Uint8Array(0))).toBe(0);
  // Every single byte 0..255 (verifies unsigned 32-bit parity including high-bit results like 0xff000000)
  for (let b = 0; b < 256; b++) {
    const buf = new Uint8Array([b]);
    const got = crc32(buf);
    expect(got).toBe(refCrc32(buf));
    expect(got).toBeGreaterThanOrEqual(0);
    expect(got).toBeLessThanOrEqual(0xffffffff);
  }
  // Odd and boundary lengths
  for (const len of [1, 2, 3, 7, 13, 63, 64, 65, 257, 1023, 65_537]) {
    const buf = new Uint8Array(len);
    for (let i = 0; i < len; i++) buf[i] = (i * 131 + 17) & 255;
    expect(crc32(buf)).toBe(refCrc32(buf));
  }
  // Non-zero byteOffset subarrays surrounded by non-zero sentinel bytes
  const backing = new Uint8Array(4096);
  for (let i = 0; i < backing.length; i++) backing[i] = (i * 73 + 29) & 255;
  for (const [start, end] of [
    [1, 1],
    [1, 2],
    [3, 12],
    [7, 1031],
    [255, 4095],
  ] as const) {
    const sub = backing.subarray(start, end);
    expect(crc32(sub)).toBe(refCrc32(sub));
  }
  // Multi-MB buffer
  const big = new Uint8Array(2 * 1024 * 1024 + 13);
  for (let i = 0; i < big.length; i++) big[i] = (i * 37 + (i >> 8)) & 255;
  expect(crc32(big)).toBe(refCrc32(big));
});

test("markdown becomes a Word document: headings, inline styles, links, lists, quotes, code, tables, rules", () => {
  const docx = markdownToDocx(
    [
      "# Relatório & resumo",
      "",
      "Texto com **negrito**, *itálico*, `código` e [o site](https://agentes.chat).",
      "",
      "- um",
      "- dois",
      "",
      "1. primeiro",
      "2. segundo",
      "",
      "> uma citação",
      "",
      "```",
      "const x = 1 < 2;",
      "```",
      "",
      "| mês | total |",
      "|---|---|",
      "| jan | 10 |",
      "",
      "---",
    ].join("\n"),
    { title: "Março" },
  );
  expect(Array.from(docx.slice(0, 2))).toEqual([0x50, 0x4b]); // a zip
  const p = parts(docx);
  expect(Object.keys(p).sort()).toEqual([
    "[Content_Types].xml",
    "_rels/.rels",
    "docProps/core.xml",
    "word/_rels/document.xml.rels",
    "word/document.xml",
    "word/numbering.xml",
    "word/styles.xml",
  ]);
  const doc = p["word/document.xml"] ?? "";
  expect(doc).toContain('<w:pStyle w:val="Title"/>');
  expect(doc).toContain('<w:pStyle w:val="Heading1"/>');
  expect(doc).toContain("Relatório &amp; resumo");
  expect(doc).toContain('<w:b/></w:rPr><w:t xml:space="preserve">negrito</w:t>');
  expect(doc).toContain('<w:i/></w:rPr><w:t xml:space="preserve">itálico</w:t>');
  expect(doc).toContain('w:ascii="Martian Mono"');
  expect(doc).toContain('<w:hyperlink r:id="rLink1">');
  expect(p["word/_rels/document.xml.rels"]).toContain('Target="https://agentes.chat" TargetMode="External"');
  expect(doc).toContain('<w:numId w:val="1"/>'); // bullets
  expect(doc).toContain('<w:numId w:val="4"/>'); // the second list (numbered) restarts
  expect(p["word/numbering.xml"]).toContain('<w:numFmt w:val="decimal"/>');
  expect(doc).toContain('<w:pStyle w:val="Quote"/>');
  expect(doc).toContain('<w:pStyle w:val="Code"/>');
  expect(doc).toContain("const x = 1 &lt; 2;");
  expect(doc).toContain("<w:tbl>");
  expect(doc).toContain("<w:tblHeader/>");
  expect(doc).toContain('<w:bottom w:val="single" w:sz="6"');
  expect(p["word/styles.xml"]).toContain('w:ascii="Onest"');
  expect(p["docProps/core.xml"]).toContain("<dc:title>Março</dc:title>");
});

test("inline marks are read in linear time, however many are never closed", () => {
  const doc = parts(markdownToDocx("a [b](https://c.example) **d** [e](f"))["word/document.xml"] ?? "";
  expect(doc).toContain('<w:hyperlink r:id="rLink1">');
  expect(doc).toContain('<w:b/></w:rPr><w:t xml:space="preserve">d</w:t>');
  expect(doc).toContain("[e](f");
  const started = performance.now();
  for (const text of [
    "[".repeat(100_000),
    "[a](".repeat(30_000),
    "*a".repeat(50_000),
    "_a ".repeat(30_000),
    "`".repeat(100_000),
  ])
    markdownToDocx(text);
  expect(performance.now() - started).toBeLessThan(1000);
});

test("documents and tables download as .docx; other kinds can't", async () => {
  f = await setup();
  const person = { type: "person" as const, userId: f.owner.id };
  const doc = await createArtifact(f.artifactDeps, person, f.org.id, {
    title: "Plano",
    content: { kind: "document", markdown: "# Plano\n\n- item" },
  });
  const file = await artifactFile(f.artifactDeps, f.owner.id, f.org.id, doc.id, { format: "docx" });
  expect(file.contentType).toBe("application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  expect(file.filename).toBe("Plano-v1.docx");
  expect(parts(file.body)["word/document.xml"]).toContain("Plano");
  const table = await createArtifact(f.artifactDeps, person, f.org.id, {
    title: "Metas",
    content: { kind: "table", columns: ["mês"], rows: [["jan"]] },
  });
  const t = await artifactFile(f.artifactDeps, f.owner.id, f.org.id, table.id, { format: "docx" });
  expect(parts(t.body)["word/document.xml"]).toContain("<w:tbl>");
  const diagram = await createArtifact(f.artifactDeps, person, f.org.id, {
    title: "Fluxo",
    content: { kind: "diagram", mermaid: "graph TD; A-->B" },
  });
  await expect(artifactFile(f.artifactDeps, f.owner.id, f.org.id, diagram.id, { format: "docx" })).rejects.toThrow(
    "DOCX",
  );
});
