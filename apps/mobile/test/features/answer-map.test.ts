import { describe, expect, test } from "bun:test";
import { fitView, mercator, pinAt, TILE, tilesFor, zoomed } from "../../src/features/chat/answer-map";

describe("a reply's map (doug-0054)", () => {
  test("Web Mercator: the world's middle at zoom 0 is the tile's middle", () => {
    expect(mercator(0, 0, 0)).toEqual({ x: TILE / 2, y: TILE / 2 });
    expect(mercator(0, 180, 1).x).toBe(TILE * 2);
  });
  test("the fitted view holds every place with room around them, one place no closer than 15", () => {
    const places = [
      { lat: -23.56, lng: -46.65 },
      { lat: -23.58, lng: -46.68 },
    ];
    const view = fitView(places, 360, 240);
    for (const p of places) {
      const at = pinAt(view, p.lat, p.lng, 360, 240);
      expect(at).not.toBeNull();
      expect(at?.x).toBeGreaterThanOrEqual(56);
      expect(at?.x).toBeLessThanOrEqual(360 - 56);
    }
    expect(fitView([places[0] as { lat: number; lng: number }], 360, 240).zoom).toBe(15);
  });
  test("tiles cover the box and wrap around the world; a zoom step keeps the center", () => {
    const view = { zoom: 2, cx: 10, cy: 512 };
    const tiles = tilesFor(view, 300, 200);
    expect(tiles.every((t) => t.x >= 0 && t.x < 4 && t.y >= 0 && t.y < 4)).toBe(true);
    expect(Math.min(...tiles.map((t) => t.left))).toBeLessThanOrEqual(0);
    expect(Math.max(...tiles.map((t) => t.left + TILE))).toBeGreaterThanOrEqual(300);
    expect(zoomed(view, 1)).toEqual({ zoom: 3, cx: 20, cy: 1024 });
    expect(zoomed({ zoom: 2, cx: 1, cy: 1 }, -1).zoom).toBe(2);
    expect(tilesFor(view, 0, 0)).toEqual([]);
  });
});
