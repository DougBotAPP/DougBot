import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { contrastRatio } from "../../src/lib/nav";
import { focusRim, glassLook } from "../../src/ui/glass-look";
import { chosenBorder, chosenSurface, panelSurface, pillSurface, surfaceStyle } from "../../src/ui/surfaces";

const src = (rel: string) => readFileSync(join(import.meta.dir, "../../src", rel), "utf8");

describe("mobile glass three-layer depth & directional bevels", () => {
  test("glassLook adds recessed well layer in both themes with inverted bottom catchlight and AA ink", () => {
    for (const scheme of ["dark", "light"] as const) {
      const well = glassLook(scheme, "well");
      expect(new Set(well.fill).size).toBe(1);
      expect(well.rimWidth).toBe(1);
      expect(well.rim.borderBottomColor).not.toBe(well.rim.borderTopColor);
      expect(contrastRatio(well.ink, well.solid)).toBeGreaterThanOrEqual(4.5);
    }
    const lightWell = glassLook("light", "well");
    expect(lightWell.rim.borderBottomColor).toBe("#FFFFFF");
    expect(lightWell.solid).not.toBe(glassLook("light", "card").solid);

    const lightPlate = glassLook("light", "plate");
    const lightClear = glassLook("light", "clear");
    expect(lightPlate.solid).not.toBe(lightClear.solid);
    expect(lightPlate.rim.borderTopColor).toBe("#FFFFFF");

    // Zero blue/teal hexes across glass-look.ts (redesign rule 7).
    const lookSrc = src("ui/glass-look.ts");
    for (const hex of lookSrc.match(/#[0-9A-F]{6}/gi) ?? []) {
      const [r = 0, g = 0, b = 0] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
      expect(b > r + 24 && b > g).toBe(false);
    }
  });

  test("focusRim returns directional rims with no shadow in both themes", () => {
    for (const scheme of ["dark", "light"] as const) {
      const rim = focusRim(scheme);
      expect(rim.borderTopColor).toBeTruthy();
      expect(rim.borderBottomColor).toBeTruthy();
      expect(rim.borderTopColor).not.toBe(rim.borderRightColor);
      expect("boxShadow" in rim).toBe(false);
    }
  });

  test("surfaces.ts emits directional specular rims and never boxShadow", () => {
    for (const scheme of ["dark", "light"] as const) {
      for (const s of [panelSurface(scheme), pillSurface(scheme), chosenSurface(scheme)]) {
        expect(s.rim).toBeDefined();
        expect(s.rim?.borderTopColor).not.toBe(s.rim?.borderBottomColor);
        const styled = surfaceStyle(s, 22);
        expect(styled.borderWidth).toBe(1);
        expect("boxShadow" in styled).toBe(false);
      }
      const chosen = chosenBorder(scheme, 22);
      expect(chosen.borderWidth).toBe(1);
      expect("boxShadow" in chosen).toBe(false);
    }
  });
});

describe("mobile UI components eliminate per-surface boxShadow & enforce reduced-motion springs", () => {
  test("zero boxShadow in upgraded kit surfaces and home bar", () => {
    for (const rel of [
      "ui/Card.tsx",
      "ui/OptionTile.tsx",
      "ui/SearchField.tsx",
      "ui/HoldButton.tsx",
      "ui/SlideButton.tsx",
      "ui/Composer.tsx",
      "ui/Toggle.tsx",
      "ui/FloatingMenu.tsx",
      "features/chats/HomeDailyBar.tsx",
    ]) {
      expect(src(rel)).not.toContain("boxShadow");
    }
  });

  test("springs specify mass: 1 alongside reducedMotion guards and never use deprecated runOnJS", () => {
    for (const rel of [
      "ui/Segmented.tsx",
      "ui/FloatingMenu.tsx",
      "features/shell/TabScreen.tsx",
      "ui/Toast.tsx",
      "features/chats/HomeDailyBar.tsx",
    ]) {
      const text = src(rel);
      expect(text).toContain("mass: 1");
      expect(text).toMatch(/reducedMotion|reduced/);
    }
    const menu = src("ui/FloatingMenu.tsx");
    expect(menu).toContain('from "react-native-worklets"');
    expect(menu).not.toContain("runOnJS");
  });

  test("controls keep generous edge clearance", () => {
    expect(src("ui/Button.tsx")).toMatch(/md:\s*\{\s*height:\s*44,\s*radius:\s*22,\s*padding:\s*18/);
    expect(src("ui/HoldButton.tsx")).toContain("paddingHorizontal: s.padding");
    expect(src("ui/SearchField.tsx")).toContain("paddingHorizontal: 15");
    expect(src("ui/FloatingMenu.tsx")).toContain("paddingHorizontal: 16");
    expect(src("features/shell/ToolsScreen.tsx")).toContain("padding: CARD_PAD");
    expect(src("ui/Toast.tsx")).toContain("left: SCREEN_X");
  });
});
