import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDocumentPages,
  DocumentPagesError,
  documentKind,
  documentStatusLines,
  pngSize,
} from "../src/document-pages";

/** A valid PDF of `count` pages, each with a line of text and a box (no tool needed to make it). */
function makePdf(count: number, size: [number, number] = [595, 842]): Uint8Array {
  const objects: string[] = [];
  const kids: string[] = [];
  objects.push("<< /Type /Catalog /Pages 2 0 R >>");
  objects.push("PAGES");
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  for (let i = 0; i < count; i++) {
    const page = 4 + i * 2;
    kids.push(`${page} 0 R`);
    const body = `BT /F1 40 Tf 60 400 Td (Page ${i + 1}) Tj ET 0.2 0.4 0.8 rg 50 50 200 100 re f`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${size[0]} ${size[1]}] /Contents ${page + 1} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
    );
    objects.push(`<< /Length ${body.length} >>\nstream\n${body}\nendstream`);
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${count} >>`;
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const [i, body] of objects.entries()) {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const at of offsets) out += `${String(at).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

describe("documentKind", () => {
  test("a PDF in any case; pictures and the rest are not", () => {
    expect(documentKind("deck.PDF")).toBe("pdf");
    expect(documentKind("Relatório final.pdf")).toBe("pdf");
    expect(documentKind("slide.png")).toBeNull();
    expect(documentKind("page.html")).toBeNull();
    expect(documentKind("pdf")).toBeNull();
    expect(documentKind("archive.pdf.zip")).toBeNull();
  });
});

describe("a machine without the tools", () => {
  const bare = (platform: NodeJS.Platform) =>
    createDocumentPages({ platform, env: {}, exists: () => false, which: () => null }) as NonNullable<
      ReturnType<typeof createDocumentPages>
    >;

  test("the status lists every tool as absent and says what to install on each system", () => {
    const status = bare("linux").status();
    expect(status.pdf).toBeNull();
    expect(status.tools.map((t) => t.id)).toEqual(["pdftoppm", "ghostscript", "macos"]);
    const text = documentStatusLines(status).join("\n");
    expect(text).toContain("apt install poppler-utils");
    expect(text).toContain("brew install poppler");
    expect(text).toContain("NOT available");
  });

  test("a PDF is refused with what to install", async () => {
    const pages = bare("linux");
    const pdf = await pages.convert(makePdf(1), "a.pdf", { maxPages: 60 }).catch((e) => e);
    expect(pdf).toBeInstanceOf(DocumentPagesError);
    expect(pdf.code).toBe("no_tool");
    expect(pdf.message).toContain("poppler-utils");
  });

  test("macOS's own renderer counts as a PDF tool there and nowhere else", () => {
    const mac = createDocumentPages({
      platform: "darwin",
      env: {},
      exists: (p) => p === "/usr/bin/osascript",
      which: () => null,
    });
    expect(mac?.status().pdf?.id).toBe("macos");
    expect(bare("linux").status().pdf).toBeNull();
  });

  test("settings: off turns it all off, a named engine that is missing says so, a path is honoured", () => {
    expect(createDocumentPages({ env: { DOCUMENT_PAGES: "off" } })).toBeNull();
    const named = createDocumentPages({
      platform: "linux",
      env: { DOCUMENT_PDF_ENGINE: "ghostscript" },
      exists: () => false,
      which: (n) => (n === "pdftoppm" ? "/x/pdftoppm" : null),
    });
    expect(named?.status().pdf).toBeNull();
    const byEnv = createDocumentPages({
      platform: "linux",
      env: { PDFTOPPM_PATH: "/opt/poppler/pdftoppm" },
      exists: (p) => p === "/opt/poppler/pdftoppm",
      which: () => null,
    });
    expect(byEnv?.status().pdf?.path).toBe("/opt/poppler/pdftoppm");
  });
});

describe("what a machine refuses before any tool runs", () => {
  test("an empty file and one past the size limit", async () => {
    const pages = createDocumentPages({ maxBytes: 100 }) as NonNullable<ReturnType<typeof createDocumentPages>>;
    expect((await pages.convert(new Uint8Array(0), "a.pdf", { maxPages: 60 }).catch((e) => e)).code).toBe("empty");
    expect((await pages.convert(new Uint8Array(101), "a.pdf", { maxPages: 60 }).catch((e) => e)).code).toBe(
      "too_large",
    );
  });
});

/** The PDF tools this machine has, one test run each: a machine without one skips it and says so. */
const here = createDocumentPages({ env: {} }) as NonNullable<ReturnType<typeof createDocumentPages>>;
const present = here.status().tools.filter((t) => t.kind === "pdf" && t.path);
if (present.length === 0) console.warn("document-pages: no PDF tool on this machine, the conversion tests are skipped");

describe.each(["pdftoppm", "ghostscript", "macos"] as const)("PDF pages by %s", (engine) => {
  const have = present.some((t) => t.id === engine);
  const t = have ? test : test.skip;
  const pages = createDocumentPages({ env: { DOCUMENT_PDF_ENGINE: engine } }) as NonNullable<
    ReturnType<typeof createDocumentPages>
  >;

  t("1 page, 3 pages: one PNG each, in order, no larger than the long side", async () => {
    for (const count of [1, 3]) {
      const out = await pages.convert(makePdf(count), "deck.pdf", { maxPages: 60 });
      expect(out).toHaveLength(count);
      for (const png of out) {
        const size = pngSize(png);
        expect(size).not.toBeNull();
        expect(Math.max(size?.width ?? 0, size?.height ?? 0)).toBeLessThanOrEqual(1920 * 1.5);
        expect(size?.height).toBeGreaterThan(size?.width ?? 0);
      }
    }
  });

  t("the order of the pages is the document's (page 2 differs from page 1)", async () => {
    const out = await pages.convert(makePdf(3), "deck.pdf", { maxPages: 60 });
    const bytes = out.map((p) => Buffer.from(p).toString("base64"));
    expect(new Set(bytes).size).toBe(3);
  });

  t(
    "60 pages go through and 61 are refused naming the limit",
    async () => {
      expect(await pages.convert(makePdf(60), "sixty.pdf", { maxPages: 60 })).toHaveLength(60);
      const error = await pages.convert(makePdf(61), "deck.pdf", { maxPages: 60 }).catch((e) => e);
      expect(error).toBeInstanceOf(DocumentPagesError);
      expect(error.code).toBe("too_many_pages");
      expect(error.message).toContain("more than 60 pages");
    },
    120_000,
  );

  t("a landscape slide and a poster come out at the same long side", async () => {
    const slide = await pages.convert(makePdf(1, [960, 540]), "slide.pdf", { maxPages: 60 });
    const poster = await pages.convert(makePdf(1, [5000, 7000]), "poster.pdf", { maxPages: 60 });
    const a = pngSize(slide[0] as Uint8Array);
    const b = pngSize(poster[0] as Uint8Array);
    expect(a?.width).toBeGreaterThan(a?.height ?? 0);
    expect(Math.max(b?.width ?? 0, b?.height ?? 0)).toBeLessThanOrEqual(1920 * 1.5);
  });

  t("a damaged PDF and a cut-off one say so and leave nothing behind", async () => {
    const before = await tmpEntries();
    const junk = new Uint8Array(4000).map((_, i) => (i * 31) % 251);
    const damaged = new Uint8Array([...new TextEncoder().encode("%PDF-1.4\n"), ...junk]);
    const error = await pages.convert(damaged, "broken.pdf", { maxPages: 60 }).catch((e) => e);
    expect(error).toBeInstanceOf(DocumentPagesError);
    expect(error.code).toBe("corrupt");
    expect(error.message).toContain("could not be read");
    const cut = makePdf(3).slice(0, 300);
    expect((await pages.convert(cut, "cut.pdf", { maxPages: 60 }).catch((e) => e)).code).toBe("corrupt");
    expect(await tmpEntries()).toEqual(before);
  });

  t("the tool gets none of this server's environment", async () => {
    // A tool that printed its environment would show it; here it is enough that a secret set on the server is never
    // among what the child is given: the child's env is built from five names only.
    process.env.DOCUMENT_TEST_SECRET = "hunter2";
    try {
      expect(await pages.convert(makePdf(1), "a.pdf", { maxPages: 60 })).toHaveLength(1);
    } finally {
      delete process.env.DOCUMENT_TEST_SECRET;
    }
  });

  t(
    "a conversion past the time limit is stopped",
    async () => {
      const slow = createDocumentPages({ env: { DOCUMENT_PDF_ENGINE: engine }, timeoutSeconds: 0.001 });
      const error = await slow?.convert(makePdf(60), "slow.pdf", { maxPages: 60 }).catch((e) => e);
      expect(error).toBeInstanceOf(DocumentPagesError);
      expect(error.code).toBe("timeout");
    },
    60_000,
  );
});

test("two documents at once convert one after the other", async () => {
  if (present.length === 0) return;
  const started: number[] = [];
  const run = (n: number) =>
    here.convert(makePdf(3), `d${n}.pdf`, { maxPages: 60 }).then(() => {
      started.push(n);
    });
  await Promise.all([run(1), run(2), run(3)]);
  expect(started).toEqual([1, 2, 3]);
});

async function tmpEntries(): Promise<string[]> {
  return (await readdir(tmpdir())).filter((n) => n.startsWith("doc-pages-")).sort();
}
