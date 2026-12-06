import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ringStrokeDashoffset, USAGE_RING_GEOMETRY, USAGE_RING_HIT_SLOP } from "../../src/features/shell/usage-ring";

const src = (rel: string) => readFileSync(join(import.meta.dir, "../../src", rel), "utf8");

describe("HeaderUsageRing geometry, Liquid Glass plate, SVG arc, and tactile/hitbox invariants", () => {
  test("matches IconButton 40 pt geometry with non-overlapping radial clearances for concentric arcs and xs logo", () => {
    const { center, outerR, innerR, outerStroke, innerStroke } = USAGE_RING_GEOMETRY;
    expect(USAGE_RING_GEOMETRY).toEqual({
      box: 40,
      center: 20,
      outerR: 16.5,
      innerR: 12.8,
      outerStroke: 2.3,
      innerStroke: 1.8,
    });

    const iconButton = src("ui/IconButton.tsx");
    expect(iconButton).toContain("export const ICON_BUTTON_SIZE = 40;");

    const ringSource = src("features/shell/HeaderUsageRing.tsx");
    expect(ringSource).toContain("const BOX = ICON_BUTTON_SIZE;");
    expect(ringSource).toContain("const CENTER = BOX / 2;");
    expect(ringSource).toContain('<ProviderLogo id={summary.markId} size="xs" />');

    // Outer stroke fits strictly inside the 40 pt circle, inner stroke stays cleanly inside outer stroke, and the
    // 14x14 `xs` provider mark (corner radius 7 * sqrt(2)) clears the inside of the inner ring.
    expect(outerR + outerStroke / 2).toBeLessThan(center);
    expect(outerR - outerStroke / 2).toBeGreaterThan(innerR + innerStroke / 2);
    expect(innerR - innerStroke / 2).toBeGreaterThan(7 * Math.SQRT2);

    const outerZero = ringStrokeDashoffset(0, outerR);
    expect(outerZero.dashOffset).toBeCloseTo(outerZero.circumference, 6);
    expect(ringStrokeDashoffset(100, outerR).dashOffset).toBeCloseTo(0, 6);

    const outer61 = ringStrokeDashoffset(61, outerR);
    expect(outer61.dashOffset).toBeCloseTo(outer61.circumference * 0.39, 6);

    const inner50 = ringStrokeDashoffset(50, innerR);
    expect(inner50.dashOffset).toBeCloseTo(inner50.circumference * 0.5, 6);
  });

  test("keeps >=44 pt touch target with zero hitSlop overlap against adjacent NoticesButton", () => {
    expect(USAGE_RING_HIT_SLOP).toEqual({ top: 4, bottom: 4, left: 2, right: 2 });

    expect(USAGE_RING_GEOMETRY.box + USAGE_RING_HIT_SLOP.left + USAGE_RING_HIT_SLOP.right).toBeGreaterThanOrEqual(44);
    expect(USAGE_RING_GEOMETRY.box + USAGE_RING_HIT_SLOP.top + USAGE_RING_HIT_SLOP.bottom).toBeGreaterThanOrEqual(44);

    const tabScreen = src("features/shell/TabScreen.tsx");
    const rightMatch = /right:\s*\{[^}]*\bgap:\s*(\d+)/.exec(tabScreen);
    expect(rightMatch).not.toBeNull();
    const headerGap = Number(rightMatch?.[1]);

    const iconButton = src("ui/IconButton.tsx");
    const hitSlopMatch = /hitSlop=\{small \? [^:]+ : (\d+)\}/.exec(iconButton);
    expect(hitSlopMatch).not.toBeNull();
    const noticesHitSlop = Number(hitSlopMatch?.[1]);

    expect(USAGE_RING_HIT_SLOP.right + noticesHitSlop).toBeLessThan(headerGap);

    const ringSource = src("features/shell/HeaderUsageRing.tsx");
    expect(ringSource).toContain("hitSlop={USAGE_RING_HIT_SLOP}");
    expect(ringSource).not.toContain("hitSlop={5}");
  });

  test("uses single PressScale haptic, 0.9 press spring, full-size contentStyle, and Liquid Glass plate", () => {
    const ringSource = src("features/shell/HeaderUsageRing.tsx");
    expect(ringSource).not.toMatch(/\bhaptics\b/);
    expect(ringSource).toContain("to={0.9}");
    expect(ringSource).toContain("contentStyle={styles.buttonIn}");
    expect(ringSource).toContain("<Glass liquid intensity={40} style={[styles.plate, edge]}>");
    expect(ringSource).toContain("const edge = usePlateEdge();");
    expect(ringSource).not.toContain("specularGlassBox");
    expect(ringSource).not.toContain("boxShadow");
    expect(ringSource).not.toContain("BlurView");

    const buttonInMatch = /buttonIn:\s*\{([^}]*)\}/.exec(ringSource);
    expect(buttonInMatch).not.toBeNull();
    const buttonInBody = buttonInMatch?.[1] ?? "";
    expect(buttonInBody).toContain("flex: 1");
    expect(buttonInBody).toContain('width: "100%"');
    expect(buttonInBody).toContain('height: "100%"');
    expect(buttonInBody).toContain('alignItems: "center"');
    expect(buttonInBody).toContain('justifyContent: "center"');
  });

  test("uses numeric SVG G rotation around numeric originX/originY and matching 40x40 viewBox", () => {
    const ringSource = src("features/shell/HeaderUsageRing.tsx");
    expect(ringSource).toContain("<G rotation={-90} originX={CENTER} originY={CENTER}>");
    expect(ringSource).not.toContain("origin={");
    expect(ringSource).toContain("<Svg width={BOX} height={BOX} viewBox={`0 0 $" + "{BOX} $" + "{BOX}`}");
    expect(ringSource).toContain("summary.outerPercent > 0");
    expect(ringSource).toContain("summary.innerPercent > 0");
  });
});
