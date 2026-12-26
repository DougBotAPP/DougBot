import { describe, expect, test } from "bun:test";
import { type AnswerCard, ratingText, reviewsText } from "../src/answer/cards";
import { fitView, PIN_BUBBLE, PIN_DOT, placedPins } from "../src/answer/map";

/** A reply's map (docs/adr/doug-0054-rich-answers.md): nothing on it covers anything else. */

const card = (i: number, rating: number | null): AnswerCard => ({
  id: `p${i}`,
  kind: "place",
  title: i % 2 ? `Estacionamento com um nome bem comprido número ${i}` : `P${i}`,
  url: null,
  rating,
});

type Box = { l: number; r: number; t: number; b: number };
const apart = (a: Box, b: Box, gap: number) =>
  a.r + gap <= b.l || b.r + gap <= a.l || a.b + gap <= b.t || b.b + gap <= a.t;

describe("placedPins", () => {
  for (const [label, spread] of [
    ["spread out", 0.01],
    ["packed in one block", 0.0008],
    ["on the same spot", 0],
  ] as const) {
    test(`${label}: pills and dots 8 apart, inside the view, off the controls; the best rated keeps its pill`, () => {
      const points = Array.from({ length: 10 }, (_, i) => ({
        card: card(i, i === 3 ? null : 3.5 + i / 10),
        lat: -23.43 + ((i % 4) - 1.5) * spread,
        lng: -46.47 + (Math.floor(i / 4) - 1) * spread,
      }));
      const size = { w: 268, h: 278 };
      const view = fitView(points, size.w, size.h);
      const expand = { l: size.w - 48, r: size.w, t: 0, b: 48 };
      const pins = placedPins(points, view, size, null, [expand]);
      const boxes = pins.map(({ x, y, shape }) =>
        shape === "bubble"
          ? { l: x - PIN_BUBBLE.w / 2, r: x + PIN_BUBBLE.w / 2, t: y - PIN_BUBBLE.h, b: y }
          : { l: x - PIN_DOT / 2, r: x + PIN_DOT / 2, t: y - PIN_DOT / 2, b: y + PIN_DOT / 2 },
      );
      for (let i = 0; i < boxes.length; i++) {
        const a = boxes[i] as Box;
        expect(a.l >= 0 && a.t >= 0 && a.r <= size.w && a.b <= size.h).toBe(true);
        expect(apart(a, expand, 8)).toBe(true);
        for (let j = i + 1; j < boxes.length; j++) expect(apart(a, boxes[j] as Box, 8)).toBe(true);
      }
      // The best rated (p9, 4.4) always shows as a pill.
      expect(pins.find((p) => p.p.card.id === "p9")?.shape).toBe("bubble");
    });
  }

  test("the chosen place comes first, even over a better rated one", () => {
    const points = [0, 1].map((i) => ({ card: card(i, i ? 4.9 : 3.0), lat: -23.43, lng: -46.47 }));
    const view = fitView(points, 268, 278);
    const pins = placedPins(points, view, { w: 268, h: 278 }, "p0");
    expect(pins.find((p) => p.p.card.id === "p0")?.shape).toBe("bubble");
    expect(pins.find((p) => p.p.card.id === "p1")?.shape).not.toBe("bubble");
  });

  test("ratingText and reviewsText match toLocaleString across locales", () => {
    for (const lng of ["pt-BR", "en-US", "de", "ja", "fr", "es"]) {
      expect(ratingText(4.6, lng)).toBe(
        (4.6).toLocaleString(lng, { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
      );
      expect(ratingText(5, lng)).toBe((5).toLocaleString(lng, { minimumFractionDigits: 1, maximumFractionDigits: 1 }));
      expect(reviewsText(2830, lng)).toBe((2830).toLocaleString(lng));
    }
  });
});
