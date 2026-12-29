import { describe, expect, test } from "bun:test";
import { array, forAll, int, pick, tuple } from "@dougbot/ui/testing/property";
import {
  type ApprovedDelivery,
  approvedKit,
  deliveryExtension,
  deliveryFileName,
  isGenericName,
  kitPlace,
  uniqueNames,
} from "../src/lib/delivery-kit";
import { hostParts, qrCopyText, qrOpenUrl, readQr } from "../src/lib/qr-safety";
import { crc32, ZIP_LIMITS, ZipLimitError, zipLimit, zipPath, zipSize, zipStore } from "../src/lib/zip-store";

const base = { kind: "file" as const, madeByAgent: true, fallback: "entrega" };

describe("a delivered file's name", () => {
  test("an agent's file goes by its title, not its tool's name", () => {
    expect(
      deliveryFileName({ ...base, title: "Logo Acme — fundo azul", fileName: "output.png", contentType: "image/png" }),
    ).toBe("Logo Acme — fundo azul.png");
  });

  test("a generic title falls to a telling original name, then to the context, then to the fallback", () => {
    expect(
      deliveryFileName({
        ...base,
        title: "image.png",
        fileName: "proposta-comercial.pdf",
        contentType: "application/pdf",
      }),
    ).toBe("proposta-comercial.pdf");
    expect(
      deliveryFileName({
        ...base,
        title: "IMG_2041",
        fileName: "generated-image-3.webp",
        contentType: "image/webp",
        context: "Capa do carrossel",
      }),
    ).toBe("Capa do carrossel.webp");
    expect(deliveryFileName({ ...base, title: "3f9a1c2e4b5d6e7f", fileName: null, contentType: "image/png" })).toBe(
      "entrega.png",
    );
  });

  test("v2, v3 when the file has versions, v1 too once there is a second; none for a single version", () => {
    const logo = { ...base, title: "Logo", fileName: "logo.png", contentType: "image/png" };
    expect(deliveryFileName({ ...logo, version: 1, latest: 1 })).toBe("Logo.png");
    expect(deliveryFileName({ ...logo, version: 1, latest: 3 })).toBe("Logo v1.png");
    expect(deliveryFileName({ ...logo, version: 3, latest: 3 })).toBe("Logo v3.png");
    // A title that names a version already doesn't get two.
    expect(deliveryFileName({ ...logo, title: "Logo v2", version: 2, latest: 2 })).toBe("Logo v2.png");
  });

  test("the extension follows what the bytes are, keeps an agreeing one, and takes an asked format", () => {
    expect(deliveryExtension({ kind: "file", fileName: "foto.png", contentType: "image/jpeg" })).toBe("jpg");
    expect(deliveryExtension({ kind: "file", fileName: "foto.jpeg", contentType: "image/jpeg" })).toBe("jpeg");
    expect(
      deliveryExtension({ kind: "file", fileName: "dados.parquet", contentType: "application/octet-stream" }),
    ).toBe("parquet");
    expect(deliveryExtension({ kind: "document" })).toBe("docx");
    expect(deliveryExtension({ kind: "document", format: "pdf" })).toBe("pdf");
    expect(deliveryFileName({ ...base, kind: "document", title: "Relatório.docx", format: "pdf" })).toBe(
      "Relatório.pdf",
    );
  });

  test("a person's own upload keeps its name, only its extension put right", () => {
    expect(
      deliveryFileName({
        ...base,
        madeByAgent: false,
        title: "Contrato",
        fileName: "contrato assinado.PNG",
        contentType: "image/webp",
      }),
    ).toBe("contrato assinado.webp");
  });

  test("characters no file system takes are gone, a long title is cut at a word", () => {
    expect(deliveryFileName({ ...base, title: 'A/B: "final"?', contentType: "image/png" })).toBe("A B final.png");
    const long = deliveryFileName({ ...base, title: `${"palavra ".repeat(30)}fim`, contentType: "image/png" });
    expect(long.length).toBeLessThanOrEqual(94);
    expect(long.endsWith("palavra.png")).toBe(true);
  });

  test("what says nothing", () => {
    for (const s of [
      "image",
      "IMG_2041",
      "output (2)",
      "generated-image-3",
      "file",
      "123",
      "a1b2c3d4e5f6a7b8",
      "Untitled",
    ])
      expect({ s, generic: isGenericName(s) }).toEqual({ s, generic: true });
    for (const s of ["Logo Acme", "proposta", "Capa v2", "Imagem do produto"])
      expect({ s, generic: isGenericName(s) }).toEqual({ s, generic: false });
  });

  test("names in one folder never overwrite each other, whatever their case", () => {
    expect(uniqueNames(["Logo.png", "logo.png", "Logo.png", "Capa"])).toEqual([
      "Logo.png",
      "logo (2).png",
      "Logo (3).png",
      "Capa",
    ]);
  });
});

const item = (over: Partial<ApprovedDelivery>): ApprovedDelivery => ({
  artifactId: "a",
  title: "Peça",
  kind: "file",
  version: 1,
  latest: 1,
  fileName: "output.png",
  contentType: "image/png",
  size: 10,
  madeByAgent: true,
  deliveredAt: "2026-12-01T10:00:00.000Z",
  approvedAt: "2026-12-02T10:00:00.000Z",
  approvedBy: { id: "u", name: "Ana" },
  note: null,
  ...over,
});

describe("an uploaded file listed without its content", () => {
  // The Drive's list sends only id, kind, title and version: no file name, no content type.
  const listed = (title: string) => ({ title, kind: "file" as const, madeByAgent: false, fallback: "file" });

  test("keeps the extension its title has, not .bin", () => {
    expect(deliveryFileName(listed("relatorio.pdf"))).toBe("relatorio.pdf");
    expect(deliveryFileName(listed("ferias na praia.PNG"))).toBe("ferias na praia.png");
    expect(deliveryFileName({ ...listed("planilha.xlsx"), version: 2, latest: 2 })).toBe("planilha v2.xlsx");
  });

  test("falls back to .bin only when the title has no extension either", () => {
    expect(deliveryFileName(listed("contrato assinado"))).toBe("contrato assinado.bin");
    expect(deliveryFileName(listed("Balanço 12.2026"))).toBe("Balanço 12.bin");
  });

  test("a real name or type, when it comes, still wins over the title", () => {
    expect(deliveryFileName({ ...listed("relatorio.pdf"), fileName: "relatorio.docx" })).toBe("relatorio.docx");
    expect(deliveryFileName({ ...listed("relatorio.pdf"), contentType: "image/png" })).toBe("relatorio.png");
  });
});

describe("the approved kit", () => {
  test("only approved versions, in the order they were delivered, numbered in one folder", () => {
    const kit = approvedKit(
      [
        item({
          artifactId: "c",
          title: "Story",
          deliveredAt: "2026-12-03T10:00:00.000Z",
          contentType: "video/mp4",
          fileName: "out.mp4",
        }),
        item({ artifactId: "a", title: "Capa", version: 2, latest: 3, deliveredAt: "2026-12-01T12:00:00.000Z" }),
        item({
          artifactId: "b",
          title: "Legenda",
          kind: "document",
          contentType: null,
          fileName: null,
          deliveredAt: "2026-12-02T10:00:00.000Z",
        }),
        { ...item({ artifactId: "d", title: "Rascunho" }), approved: false },
        item({ artifactId: "e", title: "Sem aprovação", approvedAt: "" }),
      ],
      { folder: "Campanha: Natal", fallback: "entrega" },
    );
    expect(kit.folder).toBe("Campanha Natal");
    expect(kit.files.map((f) => f.path)).toEqual([
      "Campanha Natal/01 - Capa v2.png",
      "Campanha Natal/02 - Legenda.docx",
      "Campanha Natal/03 - Story.mp4",
    ]);
    expect(kit.files.map((f) => f.place)).toEqual(["gallery", "share", "gallery"]);
  });

  test("two approved versions of one file both go, each with its own v", () => {
    const kit = approvedKit(
      [item({ version: 3, latest: 3, deliveredAt: "2026-12-05T00:00:00.000Z" }), item({ version: 1, latest: 3 })],
      { folder: "Kit", fallback: "entrega" },
    );
    expect(kit.files.map((f) => f.name)).toEqual(["Peça v1.png", "Peça v3.png"]);
  });

  test("what the phone's gallery takes", () => {
    expect(kitPlace("image/jpeg", "file")).toBe("gallery");
    expect(kitPlace("video/quicktime", "file")).toBe("gallery");
    expect(kitPlace("image/svg+xml", "file")).toBe("share");
    expect(kitPlace("application/pdf", "file")).toBe("share");
    expect(kitPlace("image/png", "spreadsheet")).toBe("share");
  });
});

/** The central directory read back, as an unzip tool reads it. */
function readZip(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = bytes.length - 22;
  expect(view.getUint32(eocd, true)).toBe(0x06054b50);
  const count = view.getUint16(eocd + 10, true);
  let at = view.getUint32(eocd + 16, true);
  const files: { path: string; crc: number; data: string; flags: number }[] = [];
  for (let i = 0; i < count; i++) {
    expect(view.getUint32(at, true)).toBe(0x02014b50);
    const nameLength = view.getUint16(at + 28, true);
    const size = view.getUint32(at + 20, true);
    const local = view.getUint32(at + 42, true);
    const path = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
    const localName = view.getUint16(local + 26, true);
    const start = local + 30 + localName;
    files.push({
      path,
      crc: view.getUint32(at + 16, true),
      flags: view.getUint16(at + 8, true),
      data: new TextDecoder().decode(bytes.subarray(start, start + size)),
    });
    at += 46 + nameLength;
  }
  return files;
}

describe("the ZIP", () => {
  test("its size counts the headers: what zipSize says is what zipStore writes", () => {
    const files = [
      { path: "Kit/01 - Orçamento.txt", data: new Uint8Array(10) },
      { path: "Kit/02 - b.bin", data: new Uint8Array(0) },
    ];
    expect(zipSize(files.map((f) => ({ path: f.path, size: f.data.length })))).toBe(zipStore(files).length);
    expect(zipSize([])).toBe(zipStore([]).length);
  });

  test("refuses, saying which limit, before an offset or a count can wrap around", () => {
    const at = (size: number) => [{ path: "a", size }];
    const overhead = zipSize(at(0));
    expect(zipLimit(at(ZIP_LIMITS.bytes - overhead))).toBeNull();
    expect(zipLimit(at(ZIP_LIMITS.bytes - overhead + 1))).toBe("zip.too_large");
    // Data under the limit, headers past it: 20,000 files leave about 2 MB of headers.
    const many = Array.from({ length: 20_000 }, (_, i) => ({ path: `kit/${i}`, size: 214_700 }));
    expect(many.reduce((n, f) => n + f.size, 0)).toBeLessThan(ZIP_LIMITS.bytes);
    expect(zipLimit(many)).toBe("zip.too_large");
    expect(zipLimit([{ path: "n".repeat(70_000), size: 1 }])).toBe("zip.name_too_long");
    const empty = { path: "a", data: new Uint8Array(0) };
    expect(() => zipStore(Array.from({ length: ZIP_LIMITS.files + 1 }, () => empty))).toThrow(ZipLimitError);
    expect(() => zipStore(Array.from({ length: ZIP_LIMITS.files + 1 }, () => empty))).toThrow("zip.too_many_files");
  });

  test("CRC-32 as everyone computes it", () => {
    expect(crc32(new TextEncoder().encode("hello"))).toBe(0x3610a686);
    expect(crc32(new Uint8Array())).toBe(0);
  });

  test("files stored whole, UTF-8 names, read back in order", () => {
    const enc = new TextEncoder();
    const bytes = zipStore([
      { path: "Campanha/01 - Capa v2.png", data: enc.encode("png!") },
      { path: "Campanha/02 - Relatório.docx", data: enc.encode("docx") },
    ]);
    const files = readZip(bytes);
    expect(files.map((f) => f.path)).toEqual(["Campanha/01 - Capa v2.png", "Campanha/02 - Relatório.docx"]);
    expect(files.map((f) => f.data)).toEqual(["png!", "docx"]);
    expect(files[0]?.crc).toBe(crc32(enc.encode("png!")));
    expect(files.every((f) => f.flags === 0x0800)).toBe(true);
  });

  test("a path never climbs out of the folder it opens into", () => {
    expect(zipPath("../../etc/passwd")).toBe("etc/passwd");
    expect(zipPath("\\Kit\\./a.png")).toBe("Kit/a.png");
  });
});

describe("a QR code before it opens", () => {
  test("an https link opens only through its confirmation, with nothing to warn of", () => {
    const p = readQr("https://acme.com.br/promo?x=1");
    expect(p).toMatchObject({ kind: "link", host: "acme.com.br", scheme: "https", warnings: [] });
    expect(qrOpenUrl(p)).toBe("https://acme.com.br/promo?x=1");
  });

  test("what calls for care is said", () => {
    expect(readQr("http://192.168.0.1:8080/login").warnings).toEqual(["insecure", "ipAddress", "port"]);
    expect(readQr("https://bank.com@evil.io/").warnings).toEqual(["credentials"]);
    expect(readQr("https://bit.ly/3abc").warnings).toEqual(["shortener"]);
    expect(readQr("https://аpple.com/").warnings).toContain("lookalike");
    expect(readQr("https://xn--pple-43d.com/").warnings).toContain("lookalike");
    expect(readQr("https://acme.com/‮gnp.exe").warnings).toContain("hiddenCharacters");
  });

  test("a scheme that runs or reaches into the device never opens", () => {
    for (const code of [
      "javascript:alert(1)",
      "data:text/html,<b>x</b>",
      "file:///etc/passwd",
      "intent://scan#Intent;end",
    ]) {
      const p = readQr(code);
      expect(p.kind).toBe("blocked");
      expect(qrOpenUrl(p)).toBeNull();
    }
  });

  test("a bare address opens over https; a time stays text", () => {
    expect(readQr("www.acme.com/cardapio")).toMatchObject({ kind: "link", url: "https://www.acme.com/cardapio" });
    expect(readQr("10:30")).toMatchObject({ kind: "text" });
  });

  test("Wi-Fi, Pix, e-mail, phone and sms are read, and only copy or ask", () => {
    const wifi = readQr("WIFI:T:WPA;S:Café\\;Loja;P:s3nh@;;");
    expect(wifi).toMatchObject({ kind: "wifi", ssid: "Café;Loja", security: "WPA", password: "s3nh@" });
    expect(qrOpenUrl(wifi)).toBeNull();
    expect(qrCopyText(wifi)).toBe("s3nh@");
    const pix =
      "00020126580014br.gov.bcb.pix0136123e4567-e12b-12d1-a456-4266554400005204000053039865406100.005802BR5913Fulano de Tal6008BRASILIA62070503***63041D3D";
    const p = readQr(pix);
    expect(p).toMatchObject({ kind: "pix", receiver: "Fulano de Tal", amount: "100.00" });
    expect(qrOpenUrl(p)).toBeNull();
    expect(readQr("mailto:ana@acme.com?subject=Oi")).toMatchObject({
      kind: "email",
      address: "ana@acme.com",
      subject: "Oi",
    });
    expect(readQr("tel:+55 11 99999-0000")).toMatchObject({ kind: "phone", url: "tel:+5511999990000" });
    expect(readQr("SMSTO:+5511999990000:Olá")).toMatchObject({ kind: "sms", number: "+5511999990000", body: "Olá" });
  });

  test("the site part of a host, read apart from what leads it", () => {
    expect(hostParts("login.acme.com.br")).toEqual({ lead: "login.", site: "acme.com.br" });
    expect(hostParts("acme.com.br.evil.io")).toEqual({ lead: "acme.com.br.", site: "evil.io" });
    expect(hostParts("10.0.0.1")).toEqual({ lead: "", site: "10.0.0.1" });
  });
});

test("unknown media types retain the original name even for Object property names", () => {
  for (const contentType of [...Object.getOwnPropertyNames(Object.prototype), "new/content", ""]) {
    expect(deliveryExtension({ kind: "file", fileName: "report.pdf", contentType })).toBe("pdf");
    expect(deliveryExtension({ kind: "file", contentType })).toBe("bin");
  }
});

test("numbered names always take the lowest available suffix across case variants and existing suffixes", () => {
  const file = tuple(
    pick(["A", "a", "a (2)", "A (3)", "A (2) (2)", "ΟΣ", "Οσ", "Ος", "Ⓓ", "d", "", "🪷"]),
    pick([".JPG", ".jpg", ".ZIP", ".dat", ""]),
  );
  forAll(
    array(file, { max: 70 }),
    (data) => {
      const names = data.map(([stem, ext]) => stem + ext);
      const used = new Set<string>();
      const expected = data.map(([stem, ext]) => {
        let next = stem + ext;
        let suffix = 1;
        while (used.has(next.toLowerCase())) next = `${stem} (${++suffix})${ext.toLowerCase()}`;
        used.add(next.toLowerCase());
        return next;
      });
      expect(uniqueNames(names)).toEqual(expected);
      expect(used.size).toBe(data.length);
    },
    { runs: 400 },
  );
});

test("c87bdf04e9: a newer upload cannot replace the approved version, including kits with repeated names", () => {
  forAll(array(tuple(int(1, 20), int(1, 20), pick(["yes", "missing", "rejected"] as const)), { max: 40 }), (rows) => {
    const items = rows.map(([version, extra, state], i) => ({
      ...item({ artifactId: String(i), version, latest: version + extra }),
      approvedAt: state === "missing" ? "" : "2026-01-01",
      approved: state !== "rejected",
    }));
    const kit = approvedKit(items, { folder: "Exports", fallback: "File" });
    expect(kit.files).toHaveLength(rows.filter(([, , state]) => state === "yes").length);
    expect(new Set(kit.files.map((f) => f.name.toLowerCase())).size).toBe(kit.files.length);
    for (const f of kit.files) {
      const original = items[Number(f.item.artifactId)];
      if (!original) throw Error(f.path);
      expect(f.item).toBe(original);
      expect(original.approved && Boolean(original.approvedAt)).toBe(true);
      expect(f.name).toMatch(new RegExp(` v${original.version}(?: |[.])`));
    }
  });
});
