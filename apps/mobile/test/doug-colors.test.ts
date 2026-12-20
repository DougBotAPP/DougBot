import { describe, expect, test } from "bun:test";
import { DOUG_COLOR_HEX, DOUG_COLORS, dougLogoSvg } from "@dougbot/ui/brand/doug-colors";
import { ICON_COLORS, ICON_HEX, iconSvg } from "../src/brand/doug-icons.js";

// Doug Central's colors (docs/adr/doug-0212-doug-central.md) are the app icons' glass colors, and its logos the icons'
// own drawing: the kit keeps copies the web can load, made by scripts/doug-logo.ts. This holds them to the drawer.
describe("Doug Central's colors follow the app icons' drawer", () => {
  test("the same eight colors, with the same hex values", () => {
    expect([...DOUG_COLORS].sort()).toEqual([...ICON_COLORS].sort());
    for (const c of DOUG_COLORS) expect(DOUG_COLOR_HEX[c]).toBe(ICON_HEX[c]);
  });

  test("each generated logo is the drawer's peeking Doug in that color (else run `bun scripts/doug-logo.ts`)", () => {
    for (const c of DOUG_COLORS) {
      const drawn = iconSvg({ ground: "day", color: c, face: "normal", pose: "peek" }).replace(/\n/g, "");
      expect(dougLogoSvg(c)).toBe(drawn);
    }
  });
});
