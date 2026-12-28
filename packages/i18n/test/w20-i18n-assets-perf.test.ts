import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { createInstance } from "i18next";
import { parseTrueType } from "../../engine/src/ttf";
import { agendaEn, agendaPtBR } from "../src/agenda";
import { agendaEn as agendaEnDirect } from "../src/agenda.en";
import { agendaPtBR as agendaPtBRDirect } from "../src/agenda.pt-BR";
import { agentFallbackEn, agentFallbackPtBR } from "../src/agent-fallback";
import { agentFallbackEn as agentFallbackEnDirect } from "../src/agent-fallback.en";
import { agentFallbackPtBR as agentFallbackPtBRDirect } from "../src/agent-fallback.pt-BR";
import { aiGovEn, aiGovPtBR, type LooseWords } from "../src/ai-gov";
import { aiGovEn as aiGovEnDirect } from "../src/ai-gov.en";
import { aiGovPtBR as aiGovPtBRDirect } from "../src/ai-gov.pt-BR";
import { centralToolsEn, centralToolsPtBR } from "../src/central-tools";
import { centralToolsEn as centralToolsEnDirect } from "../src/central-tools.en";
import { centralToolsPtBR as centralToolsPtBRDirect } from "../src/central-tools.pt-BR";
import { creativeReviewEn, creativeReviewPtBR } from "../src/creative-review";
import { creativeReviewEn as creativeReviewEnDirect } from "../src/creative-review.en";
import { creativeReviewPtBR as creativeReviewPtBRDirect } from "../src/creative-review.pt-BR";
import { devAreaEn, devAreaPtBR } from "../src/dev-area";
import { devAreaEn as devAreaEnDirect } from "../src/dev-area.en";
import { devAreaPtBR as devAreaPtBRDirect } from "../src/dev-area.pt-BR";
import { impactReviewEn, impactReviewPtBR } from "../src/impact-review";
import { impactReviewEn as impactReviewEnDirect } from "../src/impact-review.en";
import { impactReviewPtBR as impactReviewPtBRDirect } from "../src/impact-review.pt-BR";
import { en, STRINGS } from "../src/index";
import { LOCALES } from "../src/locale";
import { fillPluralGaps, type LocaleStrings } from "../src/plurals";
import { proactivityEn, proactivityPtBR } from "../src/proactivity";
import { proactivityEn as proactivityEnDirect } from "../src/proactivity.en";
import { proactivityPtBR as proactivityPtBRDirect } from "../src/proactivity.pt-BR";
import { scrollTestEn, scrollTestPtBR } from "../src/scroll-test";
import { scrollTestEn as scrollTestEnDirect } from "../src/scroll-test.en";
import { scrollTestPtBR as scrollTestPtBRDirect } from "../src/scroll-test.pt-BR";
import { settingsFinderEn, settingsFinderPtBR } from "../src/settings-finder";
import { settingsFinderEn as settingsFinderEnDirect } from "../src/settings-finder.en";
import { settingsFinderPtBR as settingsFinderPtBRDirect } from "../src/settings-finder.pt-BR";
import { strategyCardEn, strategyCardPtBR } from "../src/strategy-card";
import { strategyCardEn as strategyCardEnDirect } from "../src/strategy-card.en";
import { strategyCardPtBR as strategyCardPtBRDirect } from "../src/strategy-card.pt-BR";
import { checkLocale } from "./check-locale";
import identical from "./identical.json";

const REPO = join(import.meta.dir, "..", "..", "..");
const I18N_SRC = join(import.meta.dir, "..", "src");
const LOCALES_DIR = join(I18N_SRC, "locales");
const TRANSLATED_LOCALES = ["de", "es", "fr", "id", "it", "ja", "ko", "nl", "pl", "ru", "tr", "zh-Hans"] as const;

const SPLIT_BARRELS = [
  ["dev-area", devAreaEn, devAreaEnDirect, devAreaPtBR, devAreaPtBRDirect],
  ["ai-gov", aiGovEn, aiGovEnDirect, aiGovPtBR, aiGovPtBRDirect],
  ["settings-finder", settingsFinderEn, settingsFinderEnDirect, settingsFinderPtBR, settingsFinderPtBRDirect],
  ["scroll-test", scrollTestEn, scrollTestEnDirect, scrollTestPtBR, scrollTestPtBRDirect],
  ["impact-review", impactReviewEn, impactReviewEnDirect, impactReviewPtBR, impactReviewPtBRDirect],
  ["agenda", agendaEn, agendaEnDirect, agendaPtBR, agendaPtBRDirect],
  ["creative-review", creativeReviewEn, creativeReviewEnDirect, creativeReviewPtBR, creativeReviewPtBRDirect],
  ["agent-fallback", agentFallbackEn, agentFallbackEnDirect, agentFallbackPtBR, agentFallbackPtBRDirect],
  ["central-tools", centralToolsEn, centralToolsEnDirect, centralToolsPtBR, centralToolsPtBRDirect],
  ["proactivity", proactivityEn, proactivityEnDirect, proactivityPtBR, proactivityPtBRDirect],
  ["strategy-card", strategyCardEn, strategyCardEnDirect, strategyCardPtBR, strategyCardPtBRDirect],
] as const;

describe("dual-locale i18n barrel splits", () => {
  test("all 11 modules are pure re-export barrels pointing to sibling .en.ts and .pt-BR.ts files", () => {
    const typeCheck: LooseWords = { sample: "ok" };
    expect(typeCheck.sample).toBe("ok");

    for (const [name, enVal, enDirect, ptVal, ptDirect] of SPLIT_BARRELS) {
      expect(enVal).toBe(enDirect);
      expect(ptVal).toBe(ptDirect);
      expect(existsSync(join(I18N_SRC, `${name}.en.ts`))).toBe(true);
      expect(existsSync(join(I18N_SRC, `${name}.pt-BR.ts`))).toBe(true);

      const barrel = readFileSync(join(I18N_SRC, `${name}.ts`), "utf8");
      expect(barrel).not.toMatch(/\bexport\s+const\b/);
      expect(barrel).toContain(`from "./${name}.en"`);
      expect(barrel).toContain(`from "./${name}.pt-BR"`);
    }
  });
});

describe("compacted locale source histories", () => {
  test("every per-locale .source.json has no stray keys and round-trips losslessly with shared.source.json", () => {
    const shared = JSON.parse(readFileSync(join(LOCALES_DIR, "shared.source.json"), "utf8")) as Record<string, unknown>;
    let perLocaleTotalBytes = 0;

    for (const code of TRANSLATED_LOCALES) {
      const file = join(LOCALES_DIR, `${code}.source.json`);
      perLocaleTotalBytes += statSync(file).size;
      const saved = JSON.parse(readFileSync(file, "utf8")) as {
        shared?: unknown;
        changes?: Record<string, unknown>;
      };
      expect(Object.keys(saved).sort()).toEqual(["changes", "shared"]);
      expect(saved.shared).toBe(true);

      const changes = saved.changes ?? {};
      const restored: Record<string, unknown> = Object.assign(Object.create(null), shared);
      for (const [key, entry] of Object.entries(changes)) {
        // Every stored delta must actually differ from shared.source.json.
        expect(JSON.stringify(entry)).not.toBe(JSON.stringify(shared[key]));
        if (entry === null) delete restored[key];
        else restored[key] = entry;
      }

      // Re-computing changes against shared reproduces the exact stored diff.
      const repacked: Record<string, unknown> = Object.create(null);
      for (const [key, entry] of Object.entries(restored)) {
        if (JSON.stringify(shared[key]) !== JSON.stringify(entry)) repacked[key] = entry;
      }
      for (const key of Object.keys(shared)) {
        if (!Object.hasOwn(restored, key)) repacked[key] = null;
      }
      expect(repacked).toEqual(changes);
    }

    // Per-locale diffs stay compact (well under 10 KB combined across all 12 locales).
    expect(perLocaleTotalBytes).toBeLessThan(10_000);
  });
});

describe("pruned locale JSONs", () => {
  test("no redundant _many === _other in es/fr/it and no redundant _female === base across all 12 locales", () => {
    const manyPruned = new Set<string>(["es", "fr", "it"]);

    const walk = (code: string, node: LocaleStrings, path: string, issues: string[]) => {
      for (const [k, v] of Object.entries(node)) {
        const at = path ? `${path}.${k}` : k;
        if (typeof v === "string") {
          if (manyPruned.has(code) && k.endsWith("_many")) {
            const otherKey = `${k.slice(0, -"_many".length)}_other`;
            if (node[otherKey] === v) issues.push(`${code}:${at} duplicates ${otherKey}`);
          }
          if (k.endsWith("_female")) {
            const baseKey = k.slice(0, -"_female".length);
            if (node[baseKey] === v) issues.push(`${code}:${at} duplicates ${baseKey}`);
          }
        } else if (v && typeof v === "object") {
          walk(code, v, at, issues);
        }
      }
    };

    const issues: string[] = [];
    for (const code of TRANSLATED_LOCALES) {
      const tree = JSON.parse(readFileSync(join(LOCALES_DIR, `${code}.json`), "utf8")) as LocaleStrings;
      walk(code, tree, "", issues);
    }
    expect(issues).toEqual([]);
  });

  test("all 12 translated locales pass checkLocale with 0 errors and preserve runtime plural/context fallback", async () => {
    const sameAsEn = identical.app as Record<string, string[]>;
    for (const { code, ready } of LOCALES) {
      if (code === "en" || code === "pt-BR") continue;
      expect(checkLocale({ source: en, target: STRINGS[code], code, ready, identical: sameAsEn[code] })).toEqual([]);
    }

    // Verify i18next falls back from missing _female to base and fillPluralGaps populates _many from _other.
    const esFilled = fillPluralGaps("es", STRINGS.es);
    const i18n = createInstance();
    await i18n.init({
      lng: "es",
      fallbackLng: false,
      resources: { es: { translation: esFilled } },
      interpolation: { escapeValue: false },
    });
    expect(i18n.t("common.save", { context: "female" })).toBe(i18n.t("common.save"));
    expect(i18n.t("agenda.day.others", { count: 1_000_000 })).not.toBe("agenda.day.others");
  });
});

function readTtfTables(bytes: Uint8Array): Set<string> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint16(4);
  const tags = new Set<string>();
  for (let i = 0; i < count; i++) {
    const at = 12 + i * 16;
    tags.add(String.fromCharCode(bytes[at] ?? 0, bytes[at + 1] ?? 0, bytes[at + 2] ?? 0, bytes[at + 3] ?? 0));
  }
  return tags;
}

describe("engine PDF TrueType font optimization", () => {
  const EXPECTED = [
    {
      name: "Onest-Regular.ttf",
      unitsPerEm: 1000,
      ascent: 970,
      descent: -305,
      capHeight: 707,
      bbox: [-171, -304, 2855, 1001],
      mapped: 780,
      advances: [
        [65, 670],
        [231, 553],
        [1071, 660],
        [8212, 759],
        [8364, 679],
      ],
    },
    {
      name: "Onest-Bold.ttf",
      unitsPerEm: 1000,
      ascent: 970,
      descent: -305,
      capHeight: 708,
      bbox: [-202, -303, 2855, 1009],
      mapped: 780,
      advances: [
        [65, 711],
        [231, 562],
        [1071, 702],
        [8212, 816],
        [8364, 724],
      ],
    },
    {
      name: "MartianMono-Regular.ttf",
      unitsPerEm: 1000,
      ascent: 1000,
      descent: -200,
      capHeight: 800,
      bbox: [-19, -251, 779, 1088],
      mapped: 511,
      advances: [
        [65, 700],
        [231, 700],
        [1071, 700],
        [8212, 700],
        [8364, 700],
      ],
    },
  ] as const;

  test("preserves 100% of cmap coverage, metrics and advance widths while dropping unread OpenType tables", () => {
    for (const spec of EXPECTED) {
      const bytes = readFileSync(join(REPO, "packages/engine/assets/fonts", spec.name));
      const tables = readTtfTables(bytes);
      for (const dropped of ["GPOS", "GSUB", "GDEF", "DSIG", "meta"]) {
        expect(tables.has(dropped)).toBe(false);
      }

      const font = parseTrueType(bytes, spec.name);
      expect(font.unitsPerEm).toBe(spec.unitsPerEm);
      expect(font.ascent).toBe(spec.ascent);
      expect(font.descent).toBe(spec.descent);
      expect(font.capHeight).toBe(spec.capHeight);
      expect(font.bbox).toEqual([...spec.bbox]);

      let mapped = 0;
      for (let cp = 0; cp <= 0x10fff; cp++) if (font.glyphOf(cp) > 0) mapped++;
      expect(mapped).toBe(spec.mapped);

      for (const [cp, expectedAdvance] of spec.advances) {
        const gid = font.glyphOf(cp);
        expect(gid).toBeGreaterThan(0);
        expect(font.advance(gid)).toBe(expectedAdvance);
      }
    }
  });
});

/** Minimal lossless PNG decoder (8-bit RGB/RGBA, filters 0–4) for pixel-exact regression assertions. */
function decodePngRgb(bytes: Uint8Array): { width: number; height: number; colorType: number; pixels: Uint8Array } {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < sig.length; i++) expect(bytes[i]).toBe(sig[i]);

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idats: Uint8Array[] = [];
  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const len = view.getUint32(offset);
    const tag = String.fromCharCode(
      bytes[offset + 4] ?? 0,
      bytes[offset + 5] ?? 0,
      bytes[offset + 6] ?? 0,
      bytes[offset + 7] ?? 0,
    );
    const data = bytes.subarray(offset + 8, offset + 8 + len);
    if (tag === "IHDR") {
      width = view.getUint32(offset + 8);
      height = view.getUint32(offset + 12);
      expect(bytes[offset + 16]).toBe(8); // 8-bit depth
      colorType = bytes[offset + 17] ?? 0;
    } else if (tag === "IDAT") {
      idats.push(data);
    } else if (tag === "IEND") {
      break;
    }
    offset += 12 + len;
  }

  const bpp = colorType === 2 ? 3 : colorType === 6 ? 4 : 0;
  expect(bpp).toBeGreaterThan(0);
  const compressed = Buffer.concat(idats);
  const raw = inflateSync(compressed);
  const stride = width * bpp;
  const pixels = new Uint8Array(height * stride);
  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };

  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)] ?? 0;
    const rowStart = y * (stride + 1) + 1;
    const outStart = y * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[rowStart + x] ?? 0;
      const a = x >= bpp ? (pixels[outStart + x - bpp] ?? 0) : 0;
      const b = y > 0 ? (pixels[outStart - stride + x] ?? 0) : 0;
      const c = y > 0 && x >= bpp ? (pixels[outStart - stride + x - bpp] ?? 0) : 0;
      let recon = val;
      if (filter === 1) recon = (val + a) & 0xff;
      else if (filter === 2) recon = (val + b) & 0xff;
      else if (filter === 3) recon = (val + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) recon = (val + paeth(a, b, c)) & 0xff;
      pixels[outStart + x] = recon;
    }
  }
  return { width, height, colorType, pixels };
}

describe("web fonts, ICOs, mobile PNG and human-check assets", () => {
  test("apps/web/src/styles.css imports only latin, latin-ext and cyrillic subsets for variable fonts", () => {
    const css = readFileSync(join(REPO, "apps/web/src/styles.css"), "utf8");
    expect(css).not.toContain("@fontsource-variable/inter/index.css");
    expect(css).not.toContain("@fontsource-variable/manrope/index.css");
    expect(css).not.toContain("@fontsource-variable/jetbrains-mono/index.css");
    expect(css).not.toMatch(/(?:greek|greek-ext|vietnamese|cyrillic-ext)-wght-normal\.woff2/);
    for (const family of ["inter", "manrope", "jetbrains-mono"]) {
      for (const subset of ["latin", "latin-ext", "cyrillic"]) {
        expect(css).toContain(`${family}-${subset}-wght-normal.woff2`);
      }
    }
  });

  test("email and web display WOFF2 fonts are valid and unused email Doto duplicates are removed", () => {
    expect(existsSync(join(REPO, "apps/web/public/email/doto-latin.woff2"))).toBe(false);
    expect(existsSync(join(REPO, "apps/web/public/email/OFL-doto.txt"))).toBe(false);

    const woff2Files = [
      "apps/web/public/email/inter-latin.woff2",
      "apps/web/public/email/source-sans-3-latin.woff2",
      "apps/web/public/email/manrope-latin.woff2",
      "apps/web/public/email/funnel-display-latin.woff2",
      "apps/web/src/fonts/funnel-display-latin.woff2",
      "apps/web/src/fonts/funnel-display-latin-ext.woff2",
      "apps/web/src/fonts/doto-latin.woff2",
      "apps/web/src/fonts/doto-latin-ext.woff2",
    ];
    for (const rel of woff2Files) {
      const bytes = readFileSync(join(REPO, rel));
      expect(bytes.subarray(0, 4).toString("ascii")).toBe("wOF2");
    }
  });

  test("all 6 ICO files keep valid [16, 32, 48] PNG frames", () => {
    const icos = [
      "apps/web/public/favicon.ico",
      "apps/web/public/app-icons/moon.ico",
      "apps/web/public/app-icons/night.ico",
      "apps/web/public/app-icons/peekNight.ico",
      "apps/web/public/app-icons/peekSky.ico",
      "apps/web/public/app-icons/sky.ico",
    ];
    for (const rel of icos) {
      const bytes = readFileSync(join(REPO, rel));
      expect(bytes.readUInt16LE(0)).toBe(0);
      expect(bytes.readUInt16LE(2)).toBe(1);
      const count = bytes.readUInt16LE(4);
      expect(count).toBe(3);
      const sizes: number[] = [];
      for (let i = 0; i < count; i++) {
        const entry = 6 + i * 16;
        const w = bytes[entry] ?? 0;
        const h = bytes[entry + 1] ?? 0;
        const sz = bytes.readUInt32LE(entry + 8);
        const off = bytes.readUInt32LE(entry + 12);
        expect(w).toBe(h);
        sizes.push(w);
        const frame = bytes.subarray(off, off + sz);
        expect(frame.readUInt32BE(0)).toBe(0x89504e47);
        expect(frame.readUInt32BE(16)).toBe(w);
        expect(frame.readUInt32BE(20)).toBe(h);
      }
      expect(sizes).toEqual([16, 32, 48]);
    }
  });

  test("sky/android-background.png decodes to the exact pixel-identical 432x432 RGB buffer", () => {
    const bytes = readFileSync(join(REPO, "apps/mobile/assets/app-icons/sky/android-background.png"));
    const decoded = decodePngRgb(bytes);
    expect(decoded.width).toBe(432);
    expect(decoded.height).toBe(432);
    expect(decoded.colorType).toBe(2);
    const sha = createHash("sha256").update(decoded.pixels).digest("hex");
    expect(sha).toBe("4d58f46b86cdee8e72307ad7dce677d63f49f8c64e5b8bacb4d9136f16c67def");
  });

  test("human-check.html drops developer comments while keeping the Turnstile bridge intact", () => {
    const html = readFileSync(join(REPO, "apps/web/public/human-check.html"), "utf8");
    expect(html).not.toContain("<!--");
    expect(html).toContain("onTurnstileLoad");
    expect(html).toContain("window.resetCheck");
    expect(html).toContain("ReactNativeWebView");
    expect(html).toContain(
      "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=onTurnstileLoad",
    );
    expect(html).toContain('<div id="check"></div>');
    expect(Buffer.byteLength(html)).toBeLessThan(1500);
  });
});
