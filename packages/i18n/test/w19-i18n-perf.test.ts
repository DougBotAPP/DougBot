import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { en } from "../src/en";
import { type LegalKind, legalDocument, legalDocuments, loadLegalDocument } from "../src/legal";
import { LOCALE_CODES } from "../src/locale";
import { isFeminineName } from "../src/names";
import { ptBR } from "../src/pt-BR";

const PKG_ROOT = resolve(import.meta.dir, "..");

function referenceIsFeminineName(name: string): boolean {
  const plain = name
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  return plain.endsWith("a") || plain === "iris";
}

describe("i18n tree-shaking and lazy legal loading", () => {
  test("en and ptBR keep merged boot and rest namespaces and carry pure merge annotations", () => {
    expect(en.app.name).toBe("DougBot");
    expect((en as Record<string, unknown>).settingsFinder).toBeDefined();
    expect(ptBR.app.name).toBe("DougBot");
    expect((ptBR as Record<string, unknown>).settingsFinder).toBeDefined();
    expect(readFileSync(join(PKG_ROOT, "src/en.ts"), "utf8")).toContain("/* @__PURE__ */ mergeLocaleTrees(");
    expect(readFileSync(join(PKG_ROOT, "src/pt-BR.ts"), "utf8")).toContain("/* @__PURE__ */ mergeLocaleTrees(");
  });

  test("loadLegalDocument matches legalDocument for every locale, kind, and fallback", async () => {
    const kinds: LegalKind[] = ["terms", "privacy"];
    for (const kind of kinds) {
      for (const code of LOCALE_CODES) {
        const loaded = await loadLegalDocument(kind, code);
        expect(loaded).toBe(legalDocument(kind, code));
        expect(loaded).toBe(legalDocuments[kind][code] ?? legalDocuments[kind].en);
      }
      expect(await loadLegalDocument(kind, "pt-PT")).toBe(legalDocument(kind, "pt-BR"));
      expect(await loadLegalDocument(kind, "en-GB")).toBe(legalDocument(kind, "en"));
      expect(await loadLegalDocument(kind, "zh-CN")).toBe(legalDocument(kind, "zh-Hans"));
      expect(await loadLegalDocument(kind, "xx-ZZ")).toBe(legalDocument(kind, "en"));
    }
  });

  test("importing legalInline from legal/index drops all 14 legal translations", () => {
    const dir = mkdtempSync(join(tmpdir(), "i18n-legal-inline-"));
    try {
      const entry = join(dir, "entry.ts");
      const out = join(dir, "out.js");
      writeFileSync(
        entry,
        `import { legalInline } from ${JSON.stringify(join(PKG_ROOT, "src/legal/index.ts"))}; console.log(legalInline("**Bold** text"));`,
      );
      const res = Bun.spawnSync(["bun", "build", entry, "--outfile", out, "--minify", "--target=browser"]);
      expect(res.exitCode).toBe(0);
      const code = readFileSync(out, "utf8");
      expect(code.length).toBeLessThan(2000);
      expect(code).not.toContain("Nutzungsbedingungen");
      expect(code).not.toContain("Terms of Use");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("importing loadLegalDocument splits legal locales into separate lazy chunks", () => {
    const dir = mkdtempSync(join(tmpdir(), "i18n-legal-lazy-"));
    try {
      const entry = join(dir, "entry.ts");
      const outdir = join(dir, "dist");
      writeFileSync(
        entry,
        `import { loadLegalDocument } from ${JSON.stringify(join(PKG_ROOT, "src/legal/index.ts"))}; console.log(loadLegalDocument("terms", "en"));`,
      );
      const res = Bun.spawnSync([
        "bun",
        "build",
        entry,
        "--outdir",
        outdir,
        "--splitting",
        "--minify",
        "--target=browser",
      ]);
      expect(res.exitCode).toBe(0);
      const files = readdirSync(outdir).filter((f) => f.endsWith(".js"));
      const entryChunk = files.find((f) => f === "entry.js");
      expect(entryChunk).toBeDefined();
      const entrySize = statSync(join(outdir, entryChunk as string)).size;
      expect(entrySize).toBeLessThan(10_000);
      // 1 entry + 12 locale chunks + 4 split en/pt-BR kind chunks = 17 chunks total.
      expect(files.length).toBeGreaterThanOrEqual(16);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("isFeminineName fast path matches NFD reference across ASCII and Unicode inputs", () => {
    const samples = [
      "",
      "   ",
      "Ada",
      "ADA",
      "  ada  ",
      "Theo",
      "Doug",
      "Rosa",
      "Kiara",
      "Junin",
      "Mark",
      "Sony",
      "Iris",
      "IRIS",
      "Íris",
      "I\u0301ris",
      "Beatriz",
      "Lúcia",
      "Lu\u0301cia",
      "Mônica",
      "José",
      "André",
      "Clarà",
      "Clará",
      "Sófia",
      "Ágata",
      "Åsa",
      "Noëlle",
      "A",
      "a",
      "á",
      "Á",
    ];
    for (const sample of samples) {
      expect(isFeminineName(sample)).toBe(referenceIsFeminineName(sample));
    }
  });
});
