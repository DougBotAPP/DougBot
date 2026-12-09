import { describe, expect, test } from "bun:test";
import {
  checkDesignPage,
  contrastRatio,
  DESIGN_MEASURE_SCRIPT,
  designFindings,
  findingLines,
  type MeasuredSlide,
  type MeasuredText,
  readPageMeasure,
} from "../src/design-check";

/** The piece's check before review (doug-0010, addendum 2026-12-09): what the numbers of a measured page say. */

const text = (over: Partial<MeasuredText> = {}): MeasuredText => ({
  t: "Venda",
  layer: "Título",
  box: [80, 300, 400, 100],
  cut: false,
  clipped: false,
  font: "Inter",
  size: 80,
  color: [255, 255, 255, 1],
  bg: [16, 16, 16],
  deco: false,
  parent: -1,
  ...over,
});
const slide = (texts: MeasuredText[], w = 1080, h = 1350): MeasuredSlide => ({ w, h, texts });
const findings = (slides: MeasuredSlide[], pictures = slides.length) =>
  designFindings({ slides, truncated: false }, pictures);

describe("design check", () => {
  test("a clean piece has nothing to say", () => {
    expect(findings([slide([text()]), slide([text({ t: "Segunda", layer: null })])])).toEqual([]);
  });

  test("a text cut at the edge, hidden in its box or unreadable is a fix, named by its layer and slide", () => {
    const out = findings([
      slide([text()]),
      slide([
        text({ cut: true }),
        text({ layer: null, t: "Frase longa", clipped: true, box: [80, 600, 300, 60] }),
        text({ layer: "Preço", color: [40, 40, 40, 1], box: [80, 900, 300, 60] }),
      ]),
    ]);
    expect(out.map((f) => [f.level, f.slide])).toEqual([
      ["fix", 2],
      ["fix", 2],
      ["fix", 2],
    ]);
    expect(out[0]?.message).toContain('"Título" runs past the slide\'s edge');
    expect(out[1]?.message).toContain('the text "Frase longa" doesn\'t fit its box');
    expect(out[2]?.message).toContain('"Preço" can hardly be read');
  });

  test("ghost text, text on a picture and outlined text are never judged for contrast", () => {
    const out = findings([
      slide([
        text({ deco: true, color: [30, 30, 30, 1], cut: true }),
        text({ bg: null, color: [30, 30, 30, 1], box: [80, 600, 300, 60] }),
      ]),
    ]);
    expect(out).toEqual([]);
  });

  test("slides and pictures that don't match are a fix, before everything else", () => {
    const out = findings([slide([text({ size: 12 })]), slide([])], 1);
    expect(out[0]).toMatchObject({ level: "fix" });
    expect(out[0]?.message).toContain("2 slides and 1 picture was sent");
    expect(out[1]).toMatchObject({ level: "look", slide: 1 });
  });

  test("small text, the stories' covered bands, overlaps, many fonts and colors are worth a look", () => {
    const out = findings([
      slide(
        [
          text({ size: 18, layer: "Rodapé" }),
          text({ layer: "Topo", box: [80, 40, 400, 80], font: "Playfair Display" }),
          text({ layer: "A", box: [80, 900, 400, 100], font: "Arial", color: [245, 165, 36, 1] }),
          text({ layer: "B", box: [120, 920, 400, 100], color: [36, 120, 245, 1] }),
          text({ layer: "C", box: [80, 1300, 200, 60], color: [220, 40, 60, 1] }),
          text({ layer: "D", box: [600, 1300, 200, 60], color: [40, 200, 90, 1] }),
        ],
        1080,
        1920,
      ),
    ]);
    expect(out.every((f) => f.level === "look")).toBe(true);
    const said = out.map((f) => f.message).join("\n");
    expect(said).toContain('"Rodapé" is 18px on a 1080px slide');
    expect(said).toContain('"Topo" sits where the app\'s own buttons');
    expect(said).toContain('"A" and "B" overlap');
    expect(said).toContain("3 font families (Inter, Playfair Display, Arial)");
    expect(said).toContain("4 accent colors");
    // The covered bands are a tall slide's only.
    expect(findings([slide([text({ box: [80, 10, 400, 80] })])])).toEqual([]);
  });

  test("a word styled inside its sentence isn't an overlap", () => {
    expect(
      findings([slide([text({ t: "Um destaque aqui" }), text({ t: "destaque", layer: null, parent: 0 })])]),
    ).toEqual([]);
  });

  test("a page with no slides says so and checks nothing else", () => {
    const out = findings([], 3);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ level: "look" });
  });

  test("whatever the page answered is read defensively", () => {
    expect(readPageMeasure(null)).toBeNull();
    expect(readPageMeasure({ slides: "x" })).toBeNull();
    expect(readPageMeasure({ slides: [{ w: "a", h: 1, texts: [] }] })).toBeNull();
    const read = readPageMeasure({
      slides: [{ w: 1080, h: 1350, texts: [{ box: [1, 2, 3] }, { ...text(), color: ["x", 1, 2, 3], extra: 1 }] }],
      truncated: true,
    });
    expect(read?.slides[0]?.texts).toHaveLength(1);
    expect(read?.slides[0]?.texts[0]?.color).toBeNull();
    expect(read?.truncated).toBe(true);
  });

  test("contrast is WCAG's, the text's alpha laid over its background", () => {
    expect(contrastRatio([0, 0, 0, 1], [255, 255, 255])).toBeCloseTo(21, 0);
    expect(contrastRatio([255, 255, 255, 1], [255, 255, 255])).toBeCloseTo(1, 5);
    expect(contrastRatio([0, 0, 0, 0.1], [255, 255, 255])).toBeLessThan(1.3);
  });

  test("the answer names the first eight and counts the rest", () => {
    const many = Array.from({ length: 11 }, (_, i) => text({ layer: `T${i}`, cut: true, box: [i * 90, 0, 80, 40] }));
    const lines = findingLines(findings([slide(many)])).split("\n");
    expect(lines).toHaveLength(9);
    expect(lines[8]).toBe("- 3 more like these.");
  });

  test("no browser, a failure, junk or a page that never answers leave the piece unchecked", async () => {
    expect(await checkDesignPage(null, "<p>", 1)).toBeNull();
    expect(await checkDesignPage({ measurePage: async () => Promise.reject(new Error("x")) }, "<p>", 1)).toBeNull();
    expect(await checkDesignPage({ measurePage: async () => "junk" }, "<p>", 1)).toBeNull();
    expect(await checkDesignPage({ measurePage: () => new Promise(() => {}) }, "<p>", 1, 20)).toBeNull();
    const ran: string[] = [];
    const out = await checkDesignPage(
      {
        measurePage: async (html, script) => {
          ran.push(html, script);
          return { slides: [slide([text({ cut: true })])], truncated: false };
        },
      },
      "<p>",
      1,
    );
    expect(out?.[0]).toMatchObject({ level: "fix", slide: 1 });
    expect(ran).toEqual(["<p>", DESIGN_MEASURE_SCRIPT]);
  });

  test("the measuring script is one expression that parses", () => {
    expect(() => new Function(`return ${DESIGN_MEASURE_SCRIPT}`)).not.toThrow();
  });
});
