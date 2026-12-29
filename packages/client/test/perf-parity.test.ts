import { describe, expect, test } from "bun:test";
import { lastLines } from "../src/lib/missions";
import { printMasks } from "../src/lib/print-privacy";
import { excerpt, visibleText } from "../src/lib/text";
import { parseEnvFile } from "../src/lib/vault";
import { crc32, ZIP_LIMITS, ZipLimitError, zipStore } from "../src/lib/zip-store";

describe("text.visibleText and text.excerpt", () => {
  test("visibleText fast-path leaves visible text untouched and escapes all invisible ranges", () => {
    const plain = "Olá! Tudo certo com o relatório de vendas 😀.";
    expect(visibleText(plain)).toBe(plain);
    expect(visibleText("a\u0000b\u001fc\u007fd\u009fe\u00adf\u061cg\u180eh")).toBe(
      "a\\u{0}b\\u{1f}c\\u{7f}d\\u{9f}e\\u{ad}f\\u{61c}g\\u{180e}h",
    );
    expect(visibleText("x\u200by\u202ez\u2060w\ufeffv\u{e0001}u")).toBe(
      "x\\u{200b}y\\u{202e}z\\u{2060}w\\u{feff}v\\u{e0001}u",
    );
  });

  test("excerpt preserves exact semantics on long Markdown with code fences, CRLF, and trailing spaces", () => {
    const longMd =
      "# Title\r\n\r\nFirst paragraph sentence one. Sentence two.\r\n\r\n```ts\r\n```js\r\nnot prose\r\n\r\nstill code\r\n```\r\n\r\n" +
      Array.from(
        { length: 120 },
        (_, i) => `Paragraph ${i} with **bold** and [link](https://example.com/${i}).\r\n`,
      ).join("\r\n");
    expect(excerpt(longMd, 60, 1)).toBe("First paragraph sentence one. Sentence two.");
    expect(excerpt(longMd, 25, 1)).toBe("First paragraph…");
    expect(excerpt(longMd, 200, 0)).toBe("");

    const t0 = performance.now();
    const punctuated = `${"A".repeat(20)}${",".repeat(20_000)}B`;
    expect(excerpt(punctuated, 10_000, 1)).toBe(`${"A".repeat(20)}…`);
    expect(performance.now() - t0).toBeLessThan(150);
  });
});

describe("missions.lastLines", () => {
  test("handles normal, blank-line, edge, and large trailing-whitespace inputs", () => {
    expect(lastLines(null)).toBe("");
    expect(lastLines(undefined)).toBe("");
    expect(lastLines("   \n\t\n  ")).toBe("");
    expect(lastLines("\n  \n  hello\nworld\n\n", 8)).toBe("  hello\nworld");
    expect(lastLines("a\n\n\nfoo\nbar", 3)).toBe("\nfoo\nbar");
    expect(lastLines("\n\n\nfoo\nbar", 3)).toBe("foo\nbar");
    expect(lastLines("1\n2\n3\n4", 2)).toBe("3\n4");
    expect(lastLines("1\n2\n3", 0)).toBe("1\n2\n3");
    expect(lastLines("1\n2\n3\n4", -2)).toBe("3\n4");

    const bad = `${Array.from({ length: 20_000 }, (_, i) => `line ${i}`).join("\n")}${" ".repeat(30_000)}`;
    const t0 = performance.now();
    expect(lastLines(bad, 3)).toBe("line 19997\nline 19998\nline 19999");
    expect(performance.now() - t0).toBeLessThan(150);
  });
});

describe("zip-store crc32 and single-buffer zipStore", () => {
  test("crc32 matches IEEE 802.3 test vectors on Bun and pure-JS slice-by-8 fallback", () => {
    const enc = new TextEncoder();
    expect(crc32(new Uint8Array(0))).toBe(0x00000000);
    expect(crc32(enc.encode("123456789"))).toBe(0xcbf43926);
    const parent = new Uint8Array([0, 1, ...enc.encode("123456789"), 2]);
    expect(crc32(parent.subarray(2, 11))).toBe(0xcbf43926);

    // Verify pure-JS slice-by-8 fallback directly when Bun.hash.crc32 is absent.
    const proc = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
        Object.defineProperty(Bun.hash, "crc32", { value: undefined, configurable: true, writable: true });
        const { crc32 } = await import("./packages/client/src/lib/zip-store.ts");
        const enc = new TextEncoder();
        const cases = ["", "a", "123456789", "hello world 1234567890", "x".repeat(4099)];
        console.log(JSON.stringify(cases.map((s) => crc32(enc.encode(s)))));
        `,
      ],
      { cwd: `${import.meta.dir}/../../..` },
    );
    expect(proc.exitCode).toBe(0);
    const fallbackCrcs = JSON.parse(proc.stdout.toString().trim()) as number[];
    const cases = ["", "a", "123456789", "hello world 1234567890", "x".repeat(4099)];
    expect(fallbackCrcs).toEqual(cases.map((s) => crc32(enc.encode(s))));
  });

  test("zipStore writes valid local, central, and end records and enforces limit priority", () => {
    const enc = new TextEncoder();
    const out = zipStore([
      { path: "a/hello.txt", data: enc.encode("hello"), modified: new Date(2026, 0, 2, 3, 4, 6) },
      { path: "../b\\c.bin", data: new Uint8Array([1, 2, 3]), modified: new Date(2026, 0, 2, 3, 4, 6) },
    ]);
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    expect(view.getUint32(out.length - 22, true)).toBe(0x06054b50);
    expect(view.getUint16(out.length - 12, true)).toBe(2);

    const longName = "a".repeat(ZIP_LIMITS.name + 1);
    expect(() => zipStore([{ path: longName, data: new Uint8Array(0) }])).toThrow(ZipLimitError);
  });
});

describe("print-privacy.printMasks", () => {
  test("masks address, contact, number, name, and avatar and avoids ReDoS", () => {
    const masks = printMasks(
      [
        { text: "Ana Paula Silva", left: 0.1, top: 0.05, right: 0.4, bottom: 0.09 },
        { text: "Rua Paulista 100", left: 0.05, top: 0.2, right: 0.5, bottom: 0.24 },
        { text: "Contato: ana @ empresa.com", left: 0.1, top: 0.1, right: 0.5, bottom: 0.14 },
        { text: "Tel: +55 (11) 98765-4321", left: 0.05, top: 0.3, right: 0.5, bottom: 0.34 },
        { text: "Pedido #12345", left: 0.05, top: 0.4, right: 0.5, bottom: 0.44 },
      ],
      0.56,
    );
    expect(masks.map((m) => m.kind)).toEqual(["name", "avatar", "address", "contact", "avatar", "contact", "number"]);

    const t0 = performance.now();
    expect(
      printMasks(
        [
          { text: `${"a".repeat(30_000)}!`, left: 0.05, top: 0.3, right: 0.9, bottom: 0.35 },
          { text: " @ ".repeat(10_000), left: 0.05, top: 0.4, right: 0.9, bottom: 0.45 },
        ],
        0.56,
      ),
    ).toEqual([]);
    expect(performance.now() - t0).toBeLessThan(150);
  });
});

describe("vault.parseEnvFile", () => {
  test("handles quoted values, escapes, unclosed quotes, inline comments, and adversarial spaces", () => {
    const env = [
      'export QUOTED="line1\\nline2\\t\\"ok\\"\\\\"',
      "SINGLE='keep \\n literal'",
      "BACKTICK=`multi\nline`",
      "PASSWORD=abc#123 # real comment",
      "EMPTY_COMMENT= # only comment",
      'UNCLOSED="starts here',
      "NEXT_KEY=ok",
    ].join("\n");
    const parsed = parseEnvFile(env);
    expect(parsed.format).toBe("env");
    expect(parsed.entries.map((e) => [e.name, e.value])).toEqual([
      ["QUOTED", 'line1\nline2\t"ok"\\'],
      ["SINGLE", "keep \\n literal"],
      ["BACKTICK", "multi\nline"],
      ["PASSWORD", "abc#123"],
      ["EMPTY_COMMENT", ""],
      ["UNCLOSED", '"starts here'],
      ["NEXT_KEY", "ok"],
    ]);

    const bad = `PADDED=abc${" ".repeat(25_000)}z\nUNCLOSED="nope\n${Array.from(
      { length: 1500 },
      (_, i) => `K_${i}=v_${i}`,
    ).join("\n")}\nTAIL=foo\\"`;
    const t0 = performance.now();
    const res = parseEnvFile(bad);
    expect(res.entries[0]?.value).toBe(`abc${" ".repeat(25_000)}z`);
    expect(res.entries[1]?.value).toBe('"nope');
    expect(performance.now() - t0).toBeLessThan(200);
  });
});
