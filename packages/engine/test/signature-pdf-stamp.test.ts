import { describe, expect, test } from "bun:test";
import { deflateSync } from "node:zlib";
import { pngImage } from "../src/office/pdf-images";
import { markdownToPdf } from "../src/pdf";
import { pdfPageCount, readPdfForTest, SignPdfError, stampPdf } from "../src/signatures/pdf-stamp";
import { png } from "./office-fixtures";

const ink = () => {
  const image = pngImage(png(40, 12, (x, y) => [0, 0, 0, (x + y) % 3 === 0 ? 255 : 0]));
  if (!image) throw new Error("fixture png");
  return image;
};

const latin1 = (b: Uint8Array) => Buffer.from(b).toString("latin1");
const box = { x: 0.55, y: 0.8, width: 0.35, height: 0.08 };

/** A PDF 1.5 with an object stream (the page inside it) and a cross-reference stream with PNG predictors. */
function compressedPdf(rotate = 0): Uint8Array {
  const parts: string[] = ["%PDF-1.5\n%\xe2\xe3\xcf\xd3\n"];
  const offsets: Record<number, number> = {};
  const length = () => parts.reduce((s, p) => s + p.length, 0);
  const content = "BT /F1 12 Tf 72 720 Td (Contrato) Tj ET\n1 0 0 1 50 50 cm";
  offsets[4] = length();
  parts.push(`4 0 obj\n<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\n`);
  // Objects 1 (catalog), 2 (pages), 3 (page) inside object stream 5.
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 612 792] >>",
    `<< /Type /Page /Parent 2 0 R /Rotate ${rotate} /Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >> /Contents 4 0 R >>`,
  ];
  let header = "";
  let body = "";
  objs.forEach((o, k) => {
    header += `${k + 1} ${body.length} `;
    body += `${o}\n`;
  });
  const objStm = deflateSync(Buffer.from(header + body, "latin1"));
  offsets[5] = length();
  parts.push(
    `5 0 obj\n<< /Type /ObjStm /N 3 /First ${header.length} /Filter /FlateDecode /Length ${objStm.length} >>\nstream\n${objStm.toString("latin1")}\nendstream\nendobj\n`,
  );
  // Xref stream (object 6), W [1 2 1], PNG Up predictor, Columns 4.
  const rows: number[][] = [
    [0, 0, 0, 255],
    [2, 0, 5, 0],
    [2, 0, 5, 1],
    [2, 0, 5, 2],
    [1, (offsets[4] as number) >> 8, (offsets[4] as number) & 0xff, 0],
    [1, (offsets[5] as number) >> 8, (offsets[5] as number) & 0xff, 0],
  ];
  const xrefAt = length();
  rows.push([1, xrefAt >> 8, xrefAt & 0xff, 0]);
  const predicted: number[] = [];
  rows.forEach((row, r) => {
    predicted.push(2);
    row.forEach((v, c) => {
      predicted.push((v - (r > 0 ? (rows[r - 1]?.[c] ?? 0) : 0)) & 0xff);
    });
  });
  const xref = deflateSync(Uint8Array.from(predicted));
  parts.push(
    `6 0 obj\n<< /Type /XRef /Size 7 /W [1 2 1] /Root 1 0 R /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 4 >> /Length ${xref.length} >>\nstream\n${xref.toString("latin1")}\nendstream\nendobj\nstartxref\n${xrefAt}\n%%EOF\n`,
  );
  return Uint8Array.from(Buffer.from(parts.join(""), "latin1"));
}

describe("stampPdf", () => {
  test("keeps the original bytes and draws on the last page by default", () => {
    const original = markdownToPdf("# Contrato\n\nTexto.\n\n---\n\n".repeat(80), { fonts: "standard" });
    const pages = pdfPageCount(original) as number;
    expect(pages).toBeGreaterThan(1);
    const signed = stampPdf(original, { image: ink(), box, caption: ["Ana Souza", "11/12/2026"] });
    expect(Buffer.from(signed.subarray(0, original.length)).equals(Buffer.from(original))).toBe(true);

    const read = readPdfForTest(signed);
    expect(read.page(0).count).toBe(pages);
    const last = read.page(pages - 1);
    const contents = last.dict.get("Contents");
    expect(contents?.k).toBe("arr");
    if (contents?.k !== "arr") return;
    expect(contents.v.length).toBe(3);
    const first = latin1(read.stream(contents.v[0]) as Uint8Array);
    const drawing = latin1(read.stream(contents.v[2]) as Uint8Array);
    expect(first.trim()).toBe("q");
    expect(drawing.startsWith("Q\nq\n")).toBe(true);
    expect(drawing).toContain("/DougSig Do");
    expect(drawing).toContain("(Ana Souza) Tj");
    const resources = read.resolve(last.dict.get("Resources"));
    expect(resources?.k).toBe("dict");
    if (resources?.k !== "dict") return;
    const xo = read.resolve(resources.v.get("XObject"));
    expect(xo?.k === "dict" && xo.v.has("DougSig")).toBe(true);
    // The fonts the page had are still there, beside the caption's.
    const fonts = read.resolve(resources.v.get("Font"));
    expect(fonts?.k === "dict" && fonts.v.has("F1") && fonts.v.has("DougSigF")).toBe(true);
    // The first page is untouched: one content stream.
    expect(read.page(0).dict.get("Contents")?.k).toBe("ref");
    expect(latin1(signed.subarray(original.length))).toContain(
      `/Prev ${/startxref\s+(\d+)/.exec(latin1(original))?.[1]}`,
    );
  });

  test("signs again on top of a signed file", () => {
    const once = stampPdf(markdownToPdf("Um.", { fonts: "standard" }), { image: ink(), box });
    const twice = stampPdf(once, { image: ink(), box: { ...box, x: 0.1 }, page: 1 });
    const read = readPdfForTest(twice);
    const contents = read.page(0).dict.get("Contents");
    expect(contents?.k === "arr" && contents.v.length).toBe(5);
    const resources = read.resolve(read.page(0).dict.get("Resources"));
    const xo = resources?.k === "dict" ? read.resolve(resources.v.get("XObject")) : undefined;
    expect(xo?.k === "dict" && xo.v.has("DougSig") && xo.v.has("DougSig2")).toBe(true);
  });

  test("reads object streams and cross-reference streams, and writes a stream back", () => {
    const original = compressedPdf();
    const signed = stampPdf(original, { image: ink(), box, page: 1 });
    const tail = latin1(signed.subarray(original.length));
    expect(tail).toContain("/Type /XRef");
    const read = readPdfForTest(signed);
    const page = read.page(0);
    expect(page.n).toBe(3);
    const contents = page.dict.get("Contents");
    expect(contents?.k === "arr" && contents.v.map((v) => (v.k === "ref" ? v.n : -1))).toEqual([9, 4, 10]);
    expect(page.inherited.box).toEqual([0, 0, 612, 792]);
  });

  test("places the picture upright on a turned page", () => {
    const signed = stampPdf(compressedPdf(90), { image: ink(), box, page: 1 });
    const read = readPdfForTest(signed);
    const contents = read.page(0).dict.get("Contents");
    if (contents?.k !== "arr") throw new Error("contents");
    const drawing = latin1(read.stream(contents.v[2]) as Uint8Array);
    expect(drawing).toContain("0 1 1 0 0 0 cm");
  });

  test("reads a file whose startxref is wrong by scanning its objects", () => {
    const good = markdownToPdf("Texto.", { fonts: "standard" });
    const broken = Uint8Array.from(Buffer.from(latin1(good).replace(/startxref\s+\d+/, "startxref\n999999"), "latin1"));
    const signed = stampPdf(broken, { image: ink(), box });
    const read = readPdfForTest(signed);
    const contents = read.page(0).dict.get("Contents");
    expect(contents?.k === "arr" && contents.v.length).toBe(3);
  });

  test("refuses what it can't sign", () => {
    expect(() => stampPdf(new TextEncoder().encode("hello"), { image: ink(), box })).toThrow(SignPdfError);
    const encrypted = Uint8Array.from(
      Buffer.from(
        latin1(markdownToPdf("x", { fonts: "standard" })).replace("/Root", "/Encrypt 99 0 R /Root"),
        "latin1",
      ),
    );
    try {
      stampPdf(encrypted, { image: ink(), box });
      throw new Error("signed an encrypted file");
    } catch (e) {
      expect(e instanceof SignPdfError && e.code).toBe("encrypted");
    }
  });
});
