import { describe, expect, test } from "bun:test";
import {
  BlockSpecError,
  blockSpecText,
  CREATIVE_LIMITS,
  compileBlock,
  draggedOffset,
  dryRunBlock,
  panoramaFit,
  panoramaGeometry,
  panoramaPixels,
  panoramaSlideSize,
  parseBlockSpec,
  swapBrand,
  viewBlock,
} from "../src/blocks/spec";

const pt = { locale: "pt-BR", thousand: "mil" };
const VIDEO = "11111111-2222-4333-8444-555555555555";
const PHOTO = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const spec = (part: Record<string, unknown>) => ({ parts: [part] });
const draw = (raw: unknown, state: Record<string, unknown> = {}) => {
  const parsed = parseBlockSpec(raw);
  expect(dryRunBlock(parsed)).toEqual([]);
  const compiled = compileBlock(parsed);
  return viewBlock(compiled, { ...compiled.defaults, ...state }, pt).parts[0];
};

describe("comments turned into copy arguments", () => {
  const comment = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    quote: "Comprei pro meu pai e ele finalmente dormiu a noite inteira!",
    author: "@ana",
    source: "Instagram · post de 12/11",
    benefit: "Sono sem interrupção",
    argument: "A noite inteira de sono que a família esperava",
    ...over,
  });

  test("keeps the comment word for word beside the benefit and the argument, and what the person picked", () => {
    const part = draw(spec({ type: "comment_proof", name: "provas", items: [comment("c1"), comment("c2")] }), {
      provas: ["c2", "c2", "zz"],
    });
    if (part?.kind !== "comment_proof") throw new Error("not comment_proof");
    expect(part.items[0]?.quote).toBe("Comprei pro meu pai e ele finalmente dormiu a noite inteira!");
    expect(part.items[0]?.source).toBe("Instagram · post de 12/11");
    // Unknown and repeated ids are dropped.
    expect(part.selected).toEqual(["c2"]);
    expect(part.items.map((x) => x.selected)).toEqual([false, true]);
  });

  test("refuses a comment with no quote, no source or a repeated id", () => {
    expect(() =>
      parseBlockSpec(spec({ type: "comment_proof", name: "p", items: [comment("c1", { quote: " " })] })),
    ).toThrow(BlockSpecError);
    expect(() =>
      parseBlockSpec(spec({ type: "comment_proof", name: "p", items: [comment("c1", { source: "" })] })),
    ).toThrow(BlockSpecError);
    expect(() =>
      parseBlockSpec(spec({ type: "comment_proof", name: "p", items: [comment("c1"), comment("c1")] })),
    ).toThrow(/used twice/);
  });

  test("its words are searchable", () => {
    const text = blockSpecText(parseBlockSpec(spec({ type: "comment_proof", name: "p", items: [comment("c1")] })));
    expect(text).toContain("Sono sem interrupção");
  });
});

describe("the brand-swap test", () => {
  const base = {
    type: "brand_swap",
    name: "diferencial",
    brand: "Acme",
    rival: "Beta",
    text: "A acme cuida de você. Acme, qualidade de verdade.",
    generic: true,
  };

  test("shows the copy signed by the rival, every mention, whatever its case", () => {
    const swap = swapBrand(base.text, "Acme", "Beta");
    expect(swap.mentions).toBe(2);
    expect(swap.swapped.map((x) => x.text).join("")).toBe("A Beta cuida de você. Beta, qualidade de verdade.");
    expect(swap.original.filter((x) => x.brand).map((x) => x.text)).toEqual(["Acme", "Acme"]);
  });

  test("asks for the differential when none came, and takes the one typed in the block", () => {
    const asked = draw(spec(base));
    if (asked?.kind !== "brand_swap") throw new Error("not brand_swap");
    expect(asked.asks).toBe(true);
    expect(asked.differential).toBe("");
    const typed = draw(spec(base), { diferencial: "  Única aberta aos domingos " });
    if (typed?.kind !== "brand_swap") throw new Error("not brand_swap");
    expect(typed.differential).toBe("Única aberta aos domingos");
  });

  test("a differential the agent knows is shown, never asked", () => {
    const part = draw(spec({ ...base, generic: false, differential: "Entrega em 2 horas na cidade" }));
    if (part?.kind !== "brand_swap") throw new Error("not brand_swap");
    expect(part.asks).toBe(false);
    expect(part.differential).toBe("Entrega em 2 horas na cidade");
  });

  test("brand and rival must differ", () => {
    expect(() => parseBlockSpec(spec({ ...base, rival: "ACME" }))).toThrow(/two different names/);
  });
});

describe("behind-the-scenes moments", () => {
  const moment = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    artifactId: VIDEO,
    version: 1,
    sourceInMs: 61_200,
    sourceOutMs: 64_800,
    kind: "laugh",
    label: "Risada no erro da fala",
    heard: '"Espera, vou de novo" e ela ri',
    ...over,
  });

  test("each starts undecided and keeps what a person decided", () => {
    const raw = spec({ type: "outtakes", name: "bastidores", items: [moment("m1"), moment("m2")] });
    const part = draw(raw, { bastidores_m1: "approved", bastidores_m2: "maybe" });
    if (part?.kind !== "outtakes") throw new Error("not outtakes");
    expect(part.items.map((x) => x.decision)).toEqual(["approved", null]);
    expect(part.approved).toEqual(["m1"]);
    expect(part.pending).toBe(1);
  });

  test("refuses a moment with no proof of what is heard, a wrong span, an unknown kind or a non-upload", () => {
    const bad = (over: Record<string, unknown>) => () =>
      parseBlockSpec(spec({ type: "outtakes", name: "b", items: [moment("m1", over)] }));
    expect(bad({ heard: "" })).toThrow(BlockSpecError);
    expect(bad({ sourceOutMs: 61_400 })).toThrow(/0.5 s to 60 s/);
    expect(bad({ sourceOutMs: 61_200 + CREATIVE_LIMITS.outtakeMaxMs + 1 })).toThrow(/0.5 s to 60 s/);
    expect(bad({ kind: "blooper" })).toThrow(/kind/);
    expect(bad({ artifactId: "https://example.com/v.mp4" })).toThrow(/uploaded video/);
  });
});

describe("a continuous carousel", () => {
  test("a wide photo is an opportunity, with the slide count that keeps the whole width", () => {
    expect(panoramaFit(4000, 1000)).toEqual({ aspect: 4, slides: 5, opportunity: true });
    expect(panoramaFit(1200, 1000).opportunity).toBe(false);
    expect(panoramaFit(30_000, 1000).slides).toBe(CREATIVE_LIMITS.slidesMax);
  });

  test("the slides sit side by side, each one starting where the one before ends", () => {
    const g = panoramaGeometry(4, 3, 0.8, 0.5);
    expect(g.axis).toBe("x");
    expect(g.window.w).toBeCloseTo(0.6, 6);
    expect(g.window.x).toBeCloseTo(0.2, 6);
    for (let i = 1; i < g.frames.length; i++) {
      const prev = g.frames[i - 1];
      expect(g.frames[i]?.x).toBeCloseTo((prev?.x ?? 0) + (prev?.w ?? 0), 9);
    }
  });

  test("a photo narrower than the slides together slides up and down instead", () => {
    const g = panoramaGeometry(1.6, 3, 0.8, 0);
    expect(g.axis).toBe("y");
    expect(g.window).toMatchObject({ x: 0, y: 0, w: 1 });
    expect(g.window.h).toBeCloseTo(1.6 / 2.4, 6);
  });

  test("the export's pixels join with no gap or repeat, inside the photo", () => {
    const rects = panoramaPixels(5003, 1001, 4, 0.8, 1);
    expect(rects).toHaveLength(4);
    for (let i = 1; i < rects.length; i++) expect(rects[i]?.x).toBe((rects[i - 1]?.x ?? 0) + (rects[i - 1]?.w ?? 0));
    const last = rects.at(-1);
    expect((last?.x ?? 0) + (last?.w ?? 0)).toBeLessThanOrEqual(5003);
    // Dragged to the end, the last slide ends at the photo's right edge.
    expect((last?.x ?? 0) + (last?.w ?? 0)).toBe(5003);
    for (const r of rects) expect(r.h).toBe(1001);
    expect(panoramaSlideSize("4:5")).toEqual({ width: 1080, height: 1350 });
  });

  test("dragging follows the finger and stops at the edges", () => {
    const g = panoramaGeometry(4, 3, 0.8, 0.5);
    expect(draggedOffset(g, 0.5, 40, 400)).toBeCloseTo(0.5 + 40 / 400 / 0.4, 6);
    expect(draggedOffset(g, 0.5, 10_000, 400)).toBe(1);
    expect(draggedOffset(g, 0.5, -10_000, 400)).toBe(0);
  });

  test("the view reads the slide count and offset people set, within bounds", () => {
    const raw = spec({ type: "panorama", name: "pano", artifactId: PHOTO, slides: 3, why: "Foto de 4:1", aspect: 4 });
    const part = draw(raw, { pano: 2, pano_n: 99 });
    if (part?.kind !== "panorama") throw new Error("not panorama");
    expect(part.offset).toBe(1);
    expect(part.slides).toBe(CREATIVE_LIMITS.slidesMax);
    expect(part.geometry?.frames).toHaveLength(CREATIVE_LIMITS.slidesMax);
    expect(part.files).toEqual([]);
    expect(() => parseBlockSpec(spec({ type: "panorama", name: "p", artifactId: PHOTO, slides: 1, why: "x" }))).toThrow(
      /slides/,
    );
  });
});
