import { describe, expect, test } from "bun:test";
import { deflateRawSync, deflateSync } from "node:zlib";
import { PDF_MEDIA_TYPE } from "@dougbot/providers";
import {
  bytesToLatin1,
  crc32,
  extractZipLocalFileData,
  extractZipLocalFileDataAsync,
  inflateZipEntry,
  inflateZipEntryAsync,
  listZip,
  markdownToDocx,
  markdownToDocxAsync,
  markdownToPdf,
  markdownToPdfAsync,
  pdfPages,
  pdfPagesAsync,
  readForModel,
  readForModelAsync,
  readOds,
  readOdsAsync,
  readWorkbook,
  readXlsx,
  readXlsxAsync,
  readZip,
  readZipAsync,
  slidesPdf,
  writeXlsx,
  writeXlsxAsync,
  zip,
  zipAsync,
} from "../src";
import { docxToHtml, docxToMarkdown, readDocx, readDocxAsync } from "../src/office/docx-html";
import { gifImage, gifImageAsync, pdfImage, pdfImageAsync, pngImage, pngImageAsync } from "../src/office/pdf-images";
import { pdfPageCount, pdfPageCountAsync, SignPdfError, stampPdf, stampPdfAsync } from "../src/signatures/pdf-stamp";
import { PNG, pptxFixture, xlsxFixture } from "./file-fixtures";
import { docxDocument } from "./office-fixtures";

const bytesOf = (s: string) => new TextEncoder().encode(s);

function makePng(w: number, h: number, withAlpha = true): Uint8Array {
  const chunk = (type: string, body: Uint8Array) => {
    const out = new Uint8Array(12 + body.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, body.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(body, 8);
    dv.setUint32(8 + body.length, crc32(out.subarray(4, 8 + body.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w);
  dv.setUint32(4, h);
  ihdr[8] = 8;
  ihdr[9] = withAlpha ? 6 : 2;
  const channels = withAlpha ? 4 : 3;
  const raw = new Uint8Array(h * (1 + w * channels));
  for (let y = 0; y < h; y++) {
    const row = y * (1 + w * channels);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      const p = row + 1 + x * channels;
      raw[p] = (x * 7 + y) & 0xff;
      raw[p + 1] = (y * 11 + x) & 0xff;
      raw[p + 2] = ((x ^ y) * 3) & 0xff;
      if (withAlpha) raw[p + 3] = (x + y) % 5 === 0 ? 128 : 255;
    }
  }
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const parts = [
    sig,
    chunk("IHDR", ihdr),
    chunk("IDAT", new Uint8Array(deflateSync(raw))),
    chunk("IEND", new Uint8Array()),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Minimal valid GIF89a (4x4, 2-color palette, transparent index 1). */
function makeGif(): Uint8Array {
  return Uint8Array.from([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x04, 0x00, 0x04, 0x00, 0x80, 0x00, 0x00, 0xff, 0x00, 0x00, 0x00, 0xff, 0x00,
    0x21, 0xf9, 0x04, 0x01, 0x00, 0x00, 0x01, 0x00, 0x2c, 0x00, 0x00, 0x00, 0x00, 0x04, 0x00, 0x04, 0x00, 0x00, 0x02,
    0x05, 0x84, 0x8f, 0xa9, 0xcb, 0x05, 0x00, 0x3b,
  ]);
}

/** Builds a PDF 1.5 with a FlateDecode XRef stream (PNG Up predictor) and a FlateDecode ObjStm. */
function makeCompressedPdf(padBytes = 0): Uint8Array {
  const s1 = "<< /Type /Catalog /Pages 2 0 R >> ";
  const s2 = "<< /Type /Pages /Kids [3 0 R] /Count 1 >> ";
  const s3 = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >> ";
  const header = `1 0 2 ${s1.length} 3 ${s1.length + s2.length} `;
  const body = s1 + s2 + s3 + " ".repeat(padBytes);
  const objStm = deflateSync(Buffer.from(header + body, "latin1"));
  const p1 = "%PDF-1.5\n";
  const o4Off = p1.length;
  const o4 = `4 0 obj\n<< /Type /ObjStm /N 3 /First ${header.length} /Filter /FlateDecode /Length ${objStm.length} >>\nstream\n`;
  const o4End = "\nendstream\nendobj\n";
  const xrefOff = o4Off + o4.length + objStm.length + o4End.length;
  const u32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
  const rawRows = [
    [0, 0, 0, 0, 0, 0, 0],
    [2, ...u32(4), 0, 0],
    [2, ...u32(4), 0, 1],
    [2, ...u32(4), 0, 2],
    [1, ...u32(o4Off), 0, 0],
    [1, ...u32(xrefOff), 0, 0],
  ];
  // PNG predictor 12 (Up): prepend filter byte 2 to each row.
  const predicted: number[] = [];
  let prev = new Array<number>(7).fill(0);
  for (const row of rawRows) {
    predicted.push(2);
    for (let k = 0; k < 7; k++) predicted.push(((row[k] as number) - (prev[k] as number)) & 0xff);
    prev = row;
  }
  const xrefData = deflateSync(Uint8Array.from(predicted));
  const o5Head = `5 0 obj\n<< /Type /XRef /Size 6 /W [1 4 2] /Root 1 0 R /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 7 >> /Length ${xrefData.length} >>\nstream\n`;
  const o5Tail = `\nendstream\nendobj\nstartxref\n${xrefOff}\n%%EOF\n`;
  return new Uint8Array(
    Buffer.concat([
      Buffer.from(p1, "latin1"),
      Buffer.from(o4, "latin1"),
      objStm,
      Buffer.from(o4End, "latin1"),
      Buffer.from(o5Head, "latin1"),
      xrefData,
      Buffer.from(o5Tail, "latin1"),
    ]),
  );
}

describe("async ZIP parity and safety", () => {
  test("zipAsync produces byte-for-byte identical archives to zip across text, binary, empty, UTF-8, and stored entries", async () => {
    const bin = new Uint8Array(4096);
    for (let i = 0; i < bin.length; i++) bin[i] = (i * 13 + 7) & 0xff;
    const files: [string, string | Uint8Array][] = [
      ["README.md", "# Olá mundo\n\nConteúdo com acentuação e emojis."],
      ["pasta/vazio.txt", ""],
      ["pasta/dados.bin", bin],
      ["media/foto.png", PNG],
    ];
    const opts = { store: (p: string) => p.startsWith("media/") };
    const syncArchive = zip(files, opts);
    const asyncArchive = await zipAsync(files, opts);
    expect(Buffer.compare(syncArchive, asyncArchive)).toBe(0);

    const syncRead = readZip(syncArchive, { maxFiles: 10, maxBytes: 1_000_000 });
    const asyncRead = await readZipAsync(asyncArchive, { maxFiles: 10, maxBytes: 1_000_000 });
    expect(asyncRead).toEqual(syncRead);

    const skip = (p: string) => p.endsWith(".bin");
    expect(await readZipAsync(asyncArchive, { maxFiles: 10, maxBytes: 1_000_000 }, skip)).toEqual(
      readZip(syncArchive, { maxFiles: 10, maxBytes: 1_000_000 }, skip),
    );
  });

  test("inflateZipEntryAsync enforces exact declared-size zip-bomb cap and matches sync errors", async () => {
    // Build a valid zip entry whose central directory lies about its uncompressed size (declares 10 bytes, inflates to 50 KB).
    const payload = new Uint8Array(50_000).fill(0x41);
    const archive = zip([["bomb.txt", payload]]);
    const listing = listZip(archive)[0];
    expect(listing).toBeDefined();
    if (!listing) return;

    const validSync = inflateZipEntry(archive, listing);
    const validAsync = await inflateZipEntryAsync(archive, listing);
    expect(Buffer.compare(validSync, validAsync)).toBe(0);

    const forged = { ...listing, size: 10 };
    expect(() => inflateZipEntry(archive, forged)).toThrow();
    await expect(inflateZipEntryAsync(archive, forged)).rejects.toThrow();

    const encrypted = { ...listing, flags: listing.flags | 0x1 };
    await expect(inflateZipEntryAsync(archive, encrypted)).rejects.toThrow("Encrypted zips are not supported");
  });

  test("extractZipLocalFileDataAsync matches sync output and enforces uncompressed cap", async () => {
    const manifest = bytesOf("binary-axml-payload".repeat(200));
    const compressed = deflateRawSync(manifest);
    const name = bytesOf("AndroidManifest.xml");
    const local = new Uint8Array(30 + name.length + compressed.length);
    const dv = new DataView(local.buffer);
    dv.setUint32(0, 0x04034b50, true);
    dv.setUint16(26, name.length, true);
    local.set(name, 30);
    local.set(compressed, 30 + name.length);

    const syncOut = extractZipLocalFileData(local, compressed.length, 8);
    const asyncOut = await extractZipLocalFileDataAsync(local, compressed.length, 8);
    expect(syncOut).not.toBeNull();
    expect(asyncOut).not.toBeNull();
    expect(Buffer.compare(syncOut as Uint8Array, asyncOut as Uint8Array)).toBe(0);

    // Oversized bomb (> 2 MB uncompressed) returns null without throwing.
    const huge = deflateRawSync(new Uint8Array(3 * 1024 * 1024));
    const bombLocal = new Uint8Array(30 + name.length + huge.length);
    const bdv = new DataView(bombLocal.buffer);
    bdv.setUint32(0, 0x04034b50, true);
    bdv.setUint16(26, name.length, true);
    bombLocal.set(name, 30);
    bombLocal.set(huge, 30 + name.length);
    expect(await extractZipLocalFileDataAsync(bombLocal, huge.length, 8)).toBeNull();
  });
});

describe("file-reader fast-path, zero-copy base64, and async parity", () => {
  test("readForModel rejects >5 MB PDFs immediately without inflating compressed object streams", async () => {
    const objStmRaw = bytesOf("<< /Type /Page >> ".repeat(1_000_000));
    const objStmDeflated = deflateSync(objStmRaw);
    const pad = new Uint8Array(6_000_000 - objStmDeflated.length).fill(0x20);
    const bigPdf = new Uint8Array(
      Buffer.concat([
        Buffer.from(
          `%PDF-1.7\n1 0 obj\n<< /Type /ObjStm /N 100 /Filter /FlateDecode /Length ${objStmDeflated.length} >>\nstream\n`,
        ),
        objStmDeflated,
        Buffer.from("\nendstream\nendobj\n"),
        pad,
      ]),
    );

    const t0 = performance.now();
    const res = readForModel({ name: "grande.pdf", contentType: "application/pdf", bytes: bigPdf });
    const elapsedMs = performance.now() - t0;

    expect(res.images).toBeUndefined();
    expect(res.note).toContain("It is a PDF of 5.7 MB, past the 4.8 MB an AI is shown at once");
    expect(res.note).toContain("import_file");
    expect(elapsedMs).toBeLessThan(15);

    const asyncRes = await readForModelAsync({ name: "grande.pdf", contentType: "application/pdf", bytes: bigPdf });
    expect(asyncRes).toEqual(res);
  });

  test("zero-copy base64 respects non-zero byteOffset subarrays for both images and PDFs", () => {
    const paddedPng = new Uint8Array(PNG.length + 25);
    paddedPng.fill(0xff);
    paddedPng.set(PNG, 13);
    const pngSlice = paddedPng.subarray(13, 13 + PNG.length);
    const imgOut = readForModel({ name: "slice.png", contentType: "image/png", bytes: pngSlice });
    expect(imgOut.images?.[0]?.data).toBe(Buffer.from(PNG).toString("base64"));

    const pdf = markdownToPdf("# Slice test", { fonts: "standard" });
    const paddedPdf = new Uint8Array(pdf.length + 31);
    paddedPdf.fill(0xaa);
    paddedPdf.set(pdf, 17);
    const pdfSlice = paddedPdf.subarray(17, 17 + pdf.length);
    const pdfOut = readForModel({ name: "slice.pdf", contentType: "application/pdf", bytes: pdfSlice });
    expect(pdfOut.images).toEqual([
      { mediaType: PDF_MEDIA_TYPE, data: Buffer.from(pdf).toString("base64"), pages: 1, name: "slice.pdf" },
    ]);
  });

  test("readForModelAsync and pdfPagesAsync match sync results on PDF, DOCX, PPTX, XLSX, and ZIP", async () => {
    const objects = deflateSync(bytesOf(`${"<< /Type /Page >> ".repeat(3)}<< /Type /Pages /Kids [] /Count 42 >>`));
    const packed = new Uint8Array(
      Buffer.concat([
        bytesOf(`%PDF-1.7\n1 0 obj\n<< /Type /ObjStm /N 4 /Filter /FlateDecode /Length ${objects.length} >>\nstream\n`),
        objects,
        bytesOf("\nendstream\nendobj\n"),
      ]),
    );
    expect(await pdfPagesAsync(packed)).toBe(pdfPages(packed));

    const cases = [
      { name: "doc.pdf", contentType: "application/pdf", bytes: packed },
      { name: "doc.docx", contentType: "application/octet-stream", bytes: markdownToDocx("# Título\n\nTexto.") },
      { name: "deck.pptx", contentType: "application/octet-stream", bytes: pptxFixture() },
      { name: "sheet.xlsx", contentType: "application/octet-stream", bytes: xlsxFixture() },
      { name: "pack.zip", contentType: "application/zip", bytes: zip([["a.txt", "olá"]]) },
    ];
    for (const file of cases) {
      expect(await readForModelAsync(file)).toEqual(readForModel(file));
    }
  });
});

describe("Office & PDF async parity and zero-copy latin1", () => {
  test("bytesToLatin1 matches char-by-char conversion across all 256 byte values and subarrays", () => {
    const raw = new Uint8Array(300);
    for (let i = 0; i < raw.length; i++) raw[i] = i & 0xff;
    const sub = raw.subarray(19, 19 + 256);
    const expected = String.fromCharCode(...sub);
    expect(bytesToLatin1(sub)).toBe(expected);
  });

  test("markdownToDocxAsync and writeXlsxAsync/readXlsxAsync/readOdsAsync/readDocxAsync match sync counterparts", async () => {
    const md = "# Relatório\n\nParágrafo **negrito** e [link](https://example.com).\n\n- item 1\n- item 2";
    expect(Buffer.compare(markdownToDocx(md, { title: "Doc" }), await markdownToDocxAsync(md, { title: "Doc" }))).toBe(
      0,
    );

    const book = {
      sheets: [
        {
          name: "Vendas",
          rows: 2,
          cols: 2,
          cells: [
            { r: 0, c: 0, v: "Item" },
            { r: 0, c: 1, v: "Valor" },
            { r: 1, c: 0, v: "Café" },
            { r: 1, c: 1, v: 42.5 },
          ],
        },
      ],
    };
    const syncXlsx = writeXlsx(book);
    const asyncXlsx = await writeXlsxAsync(book);
    expect(await readXlsxAsync(asyncXlsx)).toEqual(readXlsx(syncXlsx));
    expect(await readWorkbook(asyncXlsx, "vendas.xlsx")).toEqual(readXlsx(syncXlsx));

    const odsContent =
      '<?xml version="1.0" encoding="UTF-8"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" office:version="1.3"><office:body><office:spreadsheet><table:table table:name="S"><table:table-row><table:table-cell office:value-type="string"><text:p>ok</text:p></table:table-cell></table:table-row></table:spreadsheet></office:body></office:document-content>';
    const ods = await zipAsync([["content.xml", odsContent]]);
    expect(await readOdsAsync(ods)).toEqual(readOds(ods));

    const docBytes = docxDocument();
    expect(await readDocxAsync(docBytes, true)).toEqual(readDocx(docBytes, true));
    expect(await docxToHtml(docBytes)).toContain("Plano &amp; metas");
    expect(await docxToMarkdown(docBytes)).toContain("Plano & metas");
  });

  test("pngImageAsync, gifImageAsync, pdfImageAsync match sync counterparts byte-for-byte", async () => {
    const rgbaPng = makePng(64, 48, true);
    const rgbPng = makePng(64, 48, false);
    const gif = makeGif();

    for (const img of [rgbaPng, rgbPng]) {
      expect(await pngImageAsync(img)).toEqual(pngImage(img));
      expect(await pdfImageAsync(img)).toEqual(pdfImage(img));
    }
    expect(await gifImageAsync(gif)).toEqual(gifImage(gif));
    expect(await pdfImageAsync(gif)).toEqual(pdfImage(gif));
  });

  test("markdownToPdfAsync matches markdownToPdf byte-for-byte (standard and brand fonts, concurrent)", async () => {
    const md = "# Título\n\nParágrafo com **negrito**, *itálico* e `código`.\n\n| A | B |\n| --- | --- |\n| 1 | 2 |";
    const syncStd = markdownToPdf(md, { title: "Std", fonts: "standard" });
    const asyncStd = await markdownToPdfAsync(md, { title: "Std", fonts: "standard" });
    expect(Buffer.compare(syncStd, asyncStd)).toBe(0);

    const syncBrand = markdownToPdf(md, { title: "Brand" });
    const [asyncBrand1, asyncBrand2] = await Promise.all([
      markdownToPdfAsync(md, { title: "Brand" }),
      markdownToPdfAsync("# Outro\n\nTexto paralelo.", { title: "Other" }),
    ]);
    expect(Buffer.compare(syncBrand, asyncBrand1)).toBe(0);
    expect(Buffer.compare(markdownToPdf("# Outro\n\nTexto paralelo.", { title: "Other" }), asyncBrand2)).toBe(0);
  });

  test("stampPdfAsync and pdfPageCountAsync match sync counterparts on xref tables, compressed xref/ObjStm, broken xrefs, and encrypted PDFs", async () => {
    const ink = pngImage(makePng(30, 12, true));
    expect(ink).not.toBeNull();
    if (!ink) return;
    const box = { x: 0.2, y: 0.7, width: 0.25, height: 0.08 };
    const caption = ["Ana Souza", "28/12/2026"];

    // 1. Standard xref table PDF
    const stdPdf = markdownToPdf("# Contrato\n\nCláusula 1.", { fonts: "standard" });
    expect(await pdfPageCountAsync(stdPdf)).toBe(pdfPageCount(stdPdf));
    expect(
      Buffer.compare(
        stampPdf(stdPdf, { image: ink, box, caption }),
        await stampPdfAsync(stdPdf, { image: ink, box, caption }),
      ),
    ).toBe(0);

    // 2. Compressed XRef stream + PNG predictor + ObjStm PDF
    const compPdf = makeCompressedPdf(1024);
    expect(await pdfPageCountAsync(compPdf)).toBe(1);
    expect(
      Buffer.compare(
        stampPdf(compPdf, { image: ink, box, page: 1, caption }),
        await stampPdfAsync(compPdf, { image: ink, box, page: 1, caption }),
      ),
    ).toBe(0);

    // 3. Broken xref (triggers rebuild / rebuildAsync)
    const broken = bytesToLatin1(stdPdf).replace("startxref", "brokenref");
    const brokenBytes = Buffer.from(broken, "latin1");
    expect(
      Buffer.compare(stampPdf(brokenBytes, { image: ink, box }), await stampPdfAsync(brokenBytes, { image: ink, box })),
    ).toBe(0);

    // 4. Encrypted PDF refused with SignPdfError("encrypted")
    const encrypted = Buffer.from(bytesToLatin1(stdPdf).replace("/Root", "/Encrypt 99 0 R /Root"), "latin1");
    await expect(stampPdfAsync(encrypted, { image: ink, box })).rejects.toBeInstanceOf(SignPdfError);
  });
});

describe("event-loop unblocking with async zlib", () => {
  test("zipAsync keeps the event loop ticking while compressing a 5 MB payload", async () => {
    const payload = new Uint8Array(5 * 1024 * 1024);
    for (let i = 0; i < payload.length; i++) {
      payload[i] = (i % 97 === 0 ? i * 31 : i * 7 + (i >> 9)) & 0xff;
    }
    let ticks = 0;
    const id = setInterval(() => {
      ticks++;
    }, 5);
    try {
      const archive = await zipAsync([["payload.bin", payload]]);
      expect(archive.byteLength).toBeGreaterThan(0);
      expect(ticks).toBeGreaterThanOrEqual(2);
    } finally {
      clearInterval(id);
    }
  });

  test("slidesPdf exports slides with PNG images asynchronously via thread-pool zlib", async () => {
    const pic = makePng(400, 300, true);
    const pdf = await slidesPdf(
      {
        theme: "sky",
        w: 1920,
        h: 1080,
        slides: [
          {
            id: "s1",
            index: 0,
            layout: "blank",
            notes: "",
            elements: [
              {
                id: "e1",
                type: "text",
                x: 80,
                y: 80,
                w: 1200,
                h: 120,
                z: "a",
                text: [{ runs: [{ text: "Async PDF" }] }],
              },
              { id: "e2", type: "image", x: 80, y: 240, w: 600, h: 450, z: "b", asset: "pic1" },
            ],
          },
        ],
      },
      async (asset) => (asset === "pic1" ? { bytes: pic, type: "image/png" } : null),
      "Deck",
    );
    expect(bytesToLatin1(pdf.subarray(0, 8))).toBe("%PDF-1.4");
    expect(await pdfPageCountAsync(pdf)).toBe(1);
  });
});
