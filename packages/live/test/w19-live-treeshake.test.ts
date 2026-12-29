import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as Y from "yjs";
import * as kindMeta from "../src/kind-meta";
import * as kinds from "../src/kinds";
import { LIVE_LIMITS } from "../src/limits";
import { agentOrigin, isLiveOrigin, LOCAL, REMOTE, SYSTEM } from "../src/origins";
import { slidesFromData, slidesToData } from "../src/slides/data";
import { LAYOUTS, type LayoutSlot, roleFamily, slotFor } from "../src/slides/layouts";
import { SLIDE_LAYOUTS, SLIDE_ROLES } from "../src/slides/types";
import { FUNCTIONS } from "../src/spreadsheet/formula/functions";
import { INFO } from "../src/spreadsheet/formula/functions/info";
import type { SheetPreview } from "../src/spreadsheet/preview";
import { type SheetTone, sheetList, sheetTone } from "../src/spreadsheet/preview-list";
import { booleanFromText, ERROR_CODES, errorFromText, errorText } from "../src/spreadsheet/values";

const PKG_ROOT = resolve(import.meta.dir, "..");

function buildSnippet(code: string): string {
  const dir = mkdtempSync(join(tmpdir(), "live-treeshake-"));
  try {
    const entry = join(dir, "entry.ts");
    const out = join(dir, "out.js");
    writeFileSync(entry, code);
    const res = Bun.spawnSync([
      "bun",
      "build",
      entry,
      "--outfile",
      out,
      "--minify",
      "--target=browser",
      "--external",
      "yjs",
      "--external",
      "lib0",
      "--external",
      "lib0/random",
      "--external",
      "y-protocols",
      "--external",
      "fractional-indexing",
    ]);
    expect(res.exitCode).toBe(0);
    return readFileSync(out, "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("packages/live tree-shaking and zero-engine metadata", () => {
  test("kind-meta exports match kinds re-exports and inspect docs without loading engines", () => {
    expect(kinds.liveKindOf).toBe(kindMeta.liveKindOf);
    expect(kinds.docSeed).toBe(kindMeta.docSeed);
    expect(kinds.LIVE_DOC_VERSION).toBe(kindMeta.LIVE_DOC_VERSION);
    expect(kinds.LIVE_KINDS).toBe(kindMeta.LIVE_KINDS);
    expect(kinds.LIVE_LIMITS).toBe(kindMeta.LIVE_LIMITS);
    expect(kinds.isLiveKind).toBe(kindMeta.isLiveKind);

    for (const kind of kindMeta.LIVE_KINDS) {
      const doc = new Y.Doc();
      kinds.initLiveDoc(doc, kind, { seed: "0123456789abcdef" });
      expect(kindMeta.liveKindOf(doc)).toBe(kind);
      expect(kindMeta.docSeed(doc)).toBe("0123456789abcdef");
    }
    expect(kindMeta.liveKindOf(new Y.Doc())).toBeNull();
    expect(kindMeta.docSeed(new Y.Doc())).toBe("");
    expect(kindMeta.isLiveKind("board")).toBe(false);
  });

  test("kind-meta bundles without lib0/random or document engines", () => {
    const out = buildSnippet(
      `import { liveKindOf, docSeed } from ${JSON.stringify(join(PKG_ROOT, "src/kind-meta.ts"))}; console.log(liveKindOf, docSeed);`,
    );
    expect(out.length).toBeLessThan(500);
    expect(out).not.toContain("lib0/random");
    expect(out).not.toContain("VLOOKUP");
    expect(out).not.toContain("SheetEngine");
  });

  test("values.ts drops error tables when only isError is imported", () => {
    const out = buildSnippet(
      `import { isError } from ${JSON.stringify(join(PKG_ROOT, "src/spreadsheet/values.ts"))}; console.log(isError({}));`,
    );
    expect(out.length).toBeLessThan(250);
    expect(out).not.toContain("#DESPEJAR!");
    expect(out).not.toContain("new Map");
    expect(out).not.toContain("new Set");
  });

  test("origins.ts drops unused frozen constants when only LOCAL or agentOrigin is imported", () => {
    const localOut = buildSnippet(
      `import { LOCAL } from ${JSON.stringify(join(PKG_ROOT, "src/origins.ts"))}; console.log(LOCAL);`,
    );
    expect(localOut.length).toBeLessThan(120);
    expect(localOut).not.toContain("remote");
    expect(localOut).not.toContain("system");

    const agentOut = buildSnippet(
      `import { agentOrigin } from ${JSON.stringify(join(PKG_ROOT, "src/origins.ts"))}; console.log(agentOrigin("a1"));`,
    );
    expect(agentOut.length).toBeLessThan(180);
    expect(agentOut).not.toContain("Object.freeze");
  });

  test("FUNCTIONS and INFO carry pure annotations and expose expected specs", () => {
    expect(readFileSync(join(PKG_ROOT, "src/spreadsheet/formula/functions/index.ts"), "utf8")).toContain(
      "/* @__PURE__ */ Object.freeze(",
    );
    expect(readFileSync(join(PKG_ROOT, "src/spreadsheet/formula/functions/info.ts"), "utf8")).toContain(
      "/* @__PURE__ */ is(",
    );
    expect(Object.isFrozen(FUNCTIONS)).toBe(true);
    for (const key of Object.keys(INFO)) {
      expect(FUNCTIONS[key]).toBe(INFO[key]);
    }
  });
});

describe("packages/live hot-path parity", () => {
  test("isLiveOrigin checks every valid and invalid shape", () => {
    expect(isLiveOrigin(LOCAL)).toBe(true);
    expect(isLiveOrigin(REMOTE)).toBe(true);
    expect(isLiveOrigin(SYSTEM)).toBe(true);
    expect(isLiveOrigin(agentOrigin("a1", "r1"))).toBe(true);
    expect(isLiveOrigin(null)).toBe(false);
    expect(isLiveOrigin("local")).toBe(false);
    expect(isLiveOrigin({ kind: "other" })).toBe(false);
  });

  test("errorFromText and booleanFromText match every English, Portuguese, and non-matching input", () => {
    for (const code of ERROR_CODES) {
      if (code === "#CYCLE!") {
        expect(errorFromText("#CYCLE!")).toBeNull();
        continue;
      }
      expect(errorFromText(code)).toBe(code);
      expect(errorFromText(`  ${code.toLowerCase()}  `)).toBe(code);
      const pt = errorText(code, { fnNames: "pt" });
      expect(errorFromText(pt)).toBe(code);
      expect(errorFromText(` ${pt.toLowerCase()} `)).toBe(code);
    }
    for (const bad of ["", " ", "#", "#NA", "#N/A!", "#DESPEJAR!!", "N/A", "1234", "hello world"]) {
      expect(errorFromText(bad)).toBeNull();
    }

    expect(booleanFromText("TRUE")).toBe(true);
    expect(booleanFromText("  true ")).toBe(true);
    expect(booleanFromText("VERDADEIRO")).toBe(true);
    expect(booleanFromText("verdadeiro")).toBe(true);
    expect(booleanFromText("FALSE")).toBe(false);
    expect(booleanFromText("falso")).toBe(false);
    for (const bad of ["", "yes", "1", "tru", "truthy", "verdadeira", "falsos"]) {
      expect(booleanFromText(bad)).toBeNull();
    }
  });

  test("sheetTone matches reference regexes across all languages, cases, and edge lengths", () => {
    const refTones: [SheetTone, RegExp][] = [
      [
        "ok",
        /^(ok|pronto|pronta|feito|feita|conclu[ií]d[oa]|entregue|aprovad[oa]|pago|paga|done|ready|complete|completed|approved|paid|listo|lista|hecho|completad[oa])$/i,
      ],
      ["danger", /^(urgente|atrasad[oa]|cr[ií]tic[oa]|bloquead[oa]|urgent|late|overdue|critical|blocked)$/i],
      ["warn", /^(hoje|pendente|em andamento|aguardando|today|pending|in progress|waiting|hoy|pendiente)$/i],
    ];
    const ref = (text: string): SheetTone => {
      const words = text.trim();
      for (const [tone, re] of refTones) if (re.test(words)) return tone;
      return "plain";
    };
    const cases = [
      "",
      "a",
      "ok",
      "OK",
      "  pronto ",
      "Pronta",
      "feito",
      "FEITA",
      "concluido",
      "CONCLUÍDO",
      "concluída",
      "concluida",
      "entregue",
      "aprovado",
      "aprovada",
      "pago",
      "paga",
      "done",
      "ready",
      "complete",
      "completed",
      "approved",
      "paid",
      "listo",
      "lista",
      "hecho",
      "completado",
      "completada",
      "urgente",
      "ATRASADO",
      "atrasada",
      "critico",
      "crítico",
      "critica",
      "CRÍTICA",
      "bloqueado",
      "bloqueada",
      "urgent",
      "late",
      "overdue",
      "critical",
      "blocked",
      "hoje",
      "pendente",
      "em andamento",
      "EM ANDAMENTO",
      "aguardando",
      "today",
      "pending",
      "in progress",
      "waiting",
      "hoy",
      "pendiente",
      "em andamento agora",
      "ok!",
      "baixa",
      "normal",
    ];
    for (const c of cases) {
      expect(sheetTone(c)).toBe(ref(c));
    }
  });

  test("sheetList handles ragged grids, whitespace rows/cols, alignment, max=0, and header edge cases", () => {
    const ragged: SheetPreview = {
      sheet: "S",
      sheets: 1,
      rows: [
        [" ", "Status", "", "Task", "Owner"],
        ["  ", "   "],
        ["", "Hoje", " ", "Write docs"],
        ["", "Hoje", "", "Ship release", "Ana", ""],
        ["", "Feito", "", "Verify", "Bruno"],
      ],
      widths: [50, 80, 50, 200, 100],
      bold: [
        [false, true, false, true, true],
        [false, false],
        [false, false, false, false],
        [false, false, false, false, false],
        [false, false, false, false, false],
      ],
      align: [
        ["l", "l", "l", "l", "l"],
        ["l", "l"],
        ["l", "l", "l", "l"],
        ["l", "l", "l", "c", "r"],
        ["l", "l", "l", "l", "r"],
      ],
    };
    const list = sheetList(ragged, 2);
    expect(list.header).toEqual({ lead: "Status", main: "Task", rest: ["Owner"] });
    expect(list.hasLead).toBe(true);
    expect(list.rows).toEqual([
      { lead: "Hoje", leadTone: "warn", main: "Write docs", mainAlign: "l", rest: [""], restAlign: ["l"] },
      { lead: "Hoje", leadTone: "warn", main: "Ship release", mainAlign: "c", rest: ["Ana"], restAlign: ["r"] },
    ]);
    expect(list.more).toEqual({ count: 1, atLeast: false });

    expect(sheetList(ragged, 0).rows).toEqual([]);
    expect(
      sheetList(
        { sheet: "Empty", sheets: 1, rows: [[" ", ""], [""]], widths: [80, 80], bold: [[false, false], [false]] },
        5,
      ),
    ).toEqual({
      header: null,
      hasLead: false,
      rows: [],
      more: { count: 0, atLeast: false },
    });
  });

  test("slotFor and roleFamily match LAYOUTS across every layout and role", () => {
    for (const layout of SLIDE_LAYOUTS) {
      for (const part of ["title", "body"] as const) {
        const roles = part === "title" ? ["title", "number", "quote"] : ["body", "subtitle", "caption"];
        let expected: (LayoutSlot & { type: "text" }) | null = null;
        for (const role of roles) {
          const hit = LAYOUTS[layout].find(
            (s): s is LayoutSlot & { type: "text" } => s.type === "text" && s.role === role,
          );
          if (hit) {
            expected = hit;
            break;
          }
        }
        expect(slotFor(layout, part)).toBe(expected);
      }
    }
    for (const role of SLIDE_ROLES) {
      const expected =
        role === "title" || role === "number" || role === "quote" ? "headline" : role === "body2" ? "second" : "main";
      expect(roleFamily(role)).toBe(expected);
    }
  });

  test("slidesFromData enforces LIVE_LIMITS.slides.elements while skipping invalid elements before the cap", () => {
    const doc = new Y.Doc();
    slidesFromData(
      doc,
      {
        w: 1920,
        h: 1080,
        slides: [
          {
            layout: "blank",
            elements: [
              // 5 invalid image elements (no matching media asset) should be skipped without consuming cap slots.
              ...Array.from({ length: 5 }, (_, i) => ({
                type: "image" as const,
                x: i,
                y: 0,
                w: 100,
                h: 100,
                media: "missing",
              })),
              // 250 valid text elements: only the first 200 (LIVE_LIMITS.slides.elements) should be kept.
              ...Array.from({ length: 250 }, (_, i) => ({
                type: "text" as const,
                x: i,
                y: 10,
                w: 80,
                h: 30,
                text: [{ runs: [{ text: `E${i}` }] }],
              })),
            ],
          },
        ],
        media: {},
      },
      SYSTEM,
    );
    const out = slidesToData(doc);
    expect(out.slides).toHaveLength(1);
    expect(out.slides[0]?.elements).toHaveLength(LIVE_LIMITS.slides.elements);
    expect(out.slides[0]?.elements[0]?.text?.[0]?.runs[0]?.text).toBe("E0");
    expect(out.slides[0]?.elements[LIVE_LIMITS.slides.elements - 1]?.text?.[0]?.runs[0]?.text).toBe(
      `E${LIVE_LIMITS.slides.elements - 1}`,
    );
  });
});
