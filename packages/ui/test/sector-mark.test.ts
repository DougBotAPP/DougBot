import { expect, test } from "bun:test";
import { sectorMarkSvg } from "../src/brand/sector-marks";

test("an unknown sector look falls back without including workspace input in the SVG", () => {
  const fallback = sectorMarkSvg({ color: "graphite", icon: "person" });
  expect(sectorMarkSvg({})).toBe(fallback);
  expect(sectorMarkSvg({ color: "constructor", icon: "toString" })).toBe(fallback);
  expect(sectorMarkSvg({ color: '<path fill="red"/>', icon: "<image/>" })).toBe(fallback);
  expect(sectorMarkSvg({ icon: "missing", color: "green" })).toBe(sectorMarkSvg({ icon: "person", color: "green" }));
});
