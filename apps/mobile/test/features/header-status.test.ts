import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  formatReconnectElapsed,
  headerStatusWords,
  RECONNECT_BANNER_BOTTOM_GAP,
  RECONNECT_BANNER_COLORS,
  RECONNECT_BANNER_HEIGHT,
  RECONNECT_BANNER_TOP_GAP,
  RECONNECT_DOUG_SIZE,
  RECONNECT_GRACE_MS,
  RECONNECT_ROOM,
  RECONNECT_SLIDE_DISTANCE,
  reconnectBannerTransform,
  reconnectDougPose,
  reconnectRoom,
  reconnectShimmerOffset,
  shouldShowReconnectPill,
} from "../../src/features/shell/header-status";
import { contrastRatio } from "../../src/lib/nav";

const src = (rel: string) => readFileSync(join(import.meta.dir, "../../src", rel), "utf8");

describe("reconnect status visibility, formatting, and copy", () => {
  test("shows only when actively reconnecting or re-establishing an already opened socket", () => {
    expect(shouldShowReconnectPill("idle", false)).toBe(false);
    expect(shouldShowReconnectPill("idle", true)).toBe(false);
    expect(shouldShowReconnectPill("connecting", false)).toBe(false);
    expect(shouldShowReconnectPill("connecting", true)).toBe(true);
    expect(shouldShowReconnectPill("reconnecting", false)).toBe(true);
    expect(shouldShowReconnectPill("reconnecting", true)).toBe(true);
    expect(shouldShowReconnectPill("open", true)).toBe(false);
  });

  test("a socket back in under the grace says nothing: the app closes it in the background, and every return read as a failure", () => {
    expect(RECONNECT_GRACE_MS).toBeGreaterThanOrEqual(2000);
    const pill = src("features/shell/HeaderStatusPill.tsx");
    expect(pill).toContain("setTimeout(() => setLate(true), RECONNECT_GRACE_MS)");
    expect(pill).toContain("const visible = away && late;");
  });

  test("the banner covers nothing: the page goes down by its room, on every tab and on Android's own list", () => {
    expect(reconnectRoom(0)).toBe(0);
    expect(reconnectRoom(1)).toBe(RECONNECT_BANNER_TOP_GAP + RECONNECT_BANNER_HEIGHT + RECONNECT_BANNER_BOTTOM_GAP);
    // The spring goes a little past its end: the page doesn't bounce with it.
    expect(reconnectRoom(1.1)).toBe(RECONNECT_ROOM);
    expect(reconnectRoom(-0.1)).toBe(0);
    expect(reconnectRoom(Number.NaN)).toBe(0);
    const tab = src("features/shell/TabScreen.tsx");
    expect(tab).toContain("style={reconnect.style}");
    expect(tab).toContain("room={reconnect.room}");
    // A bar whose page can't go down draws no banner over it.
    expect(tab).toMatch(/\{room \? \(\s*<View pointerEvents="none" style=\{\[styles\.statusBannerSlot/);
    const chats = src("features/chats/ChatsScreen.tsx");
    expect(chats).toMatch(/<Animated\.View style=\{\[styles\.root, reconnect\.style\]\}>\s*<LegendList/);
    expect(chats).toContain("room={reconnect.room}");
  });

  test("formats elapsed seconds as m:ss and guards invalid numbers", () => {
    expect(formatReconnectElapsed(0)).toBe("0:00");
    expect(formatReconnectElapsed(1)).toBe("0:01");
    expect(formatReconnectElapsed(9)).toBe("0:09");
    expect(formatReconnectElapsed(65)).toBe("1:05");
    expect(formatReconnectElapsed(-4)).toBe("0:00");
    expect(formatReconnectElapsed(Number.NaN)).toBe("0:00");
    expect(formatReconnectElapsed(Number.POSITIVE_INFINITY)).toBe("0:00");
  });

  test("localizes reconnecting label for Portuguese and English", () => {
    expect(headerStatusWords("pt-BR").reconnecting).toBe("Reconectando");
    expect(headerStatusWords("pt").reconnecting).toBe("Reconectando");
    expect(headerStatusWords("en-US").reconnecting).toBe("Reconnecting");
    expect(headerStatusWords(undefined).reconnecting).toBe("Reconnecting");
  });
});

describe("reconnect drop-down banner motion worklets", () => {
  test("reconnectBannerTransform starts hidden above header, reveals monotonically, and guards adversarial inputs", () => {
    const hidden = reconnectBannerTransform(0);
    expect(hidden.translateY).toBe(-RECONNECT_SLIDE_DISTANCE);
    expect(hidden.opacity).toBe(0);
    expect(hidden.scale).toBeCloseTo(0.96, 4);

    const quarter = reconnectBannerTransform(0.25);
    const half = reconnectBannerTransform(0.5);
    const settled = reconnectBannerTransform(1);
    expect(quarter.translateY).toBeGreaterThan(hidden.translateY);
    expect(quarter.translateY).toBeLessThan(half.translateY);
    expect(half.translateY).toBeLessThan(settled.translateY);
    expect(quarter.opacity).toBeGreaterThan(0);
    expect(quarter.opacity).toBeLessThan(1);
    expect(settled.translateY).toBeCloseTo(0, 6);
    expect(settled.opacity).toBe(1);
    expect(settled.scale).toBe(1);

    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -10, 10]) {
      const f = reconnectBannerTransform(bad);
      expect(Object.values(f).every((v) => Number.isFinite(v))).toBe(true);
      expect(f.opacity).toBeGreaterThanOrEqual(0);
      expect(f.opacity).toBeLessThanOrEqual(1);
      expect(f.scale).toBeGreaterThanOrEqual(0.96);
      expect(f.scale).toBeLessThanOrEqual(1);
    }
  });

  test("reconnectDougPose stays still when paused/reduced and animates hop, tilt, look, and blink when active", () => {
    const rest = { translateY: 0, rotateDeg: 0, scaleX: 1, scaleY: 1, lookX: 0, lookY: 0, blink: 0 };
    expect(reconnectDougPose(0.25, true)).toEqual(rest);
    expect(reconnectDougPose(Number.NaN, false)).toEqual(rest);
    expect(reconnectDougPose(Number.POSITIVE_INFINITY, false)).toEqual(rest);

    const step = reconnectDougPose(0.25, false);
    expect(step.translateY).toBeLessThan(0);
    expect(step.rotateDeg).toBeGreaterThan(0);
    expect(step.lookX).toBeGreaterThan(0);
    expect(step.lookY).toBeLessThan(0);
    expect(step.scaleY).toBeGreaterThan(1);
    expect(step.scaleX).toBeLessThan(1);

    const blinkPose = reconnectDougPose(0.87, false);
    expect(blinkPose.blink).toBeGreaterThan(0.9);

    for (const phase of [-1.25, 0, 0.25, 0.5, 0.75, 0.87, 3.4]) {
      const pose = reconnectDougPose(phase, false);
      expect(Object.values(pose).every((v) => Number.isFinite(v))).toBe(true);
    }
  });

  test("reconnectShimmerOffset handles invalid widths and sweeps across the full banner", () => {
    expect(reconnectShimmerOffset(0.5, 0)).toEqual({ translateX: 0, bandWidth: 0 });
    expect(reconnectShimmerOffset(0.5, -20)).toEqual({ translateX: 0, bandWidth: 0 });
    expect(reconnectShimmerOffset(0.5, Number.NaN)).toEqual({ translateX: 0, bandWidth: 0 });

    const width = 358;
    const start = reconnectShimmerOffset(0, width);
    const end = reconnectShimmerOffset(1, width);
    expect(start.bandWidth).toBeGreaterThan(0);
    expect(start.translateX).toBeLessThan(0);
    expect(end.translateX).toBeGreaterThan(width);
    expect(Object.values(reconnectShimmerOffset(Number.NaN, width)).every((v) => Number.isFinite(v))).toBe(true);
  });

  test("lime banner ink keeps WCAG AAA contrast (>= 7:1) in dark and light themes", () => {
    expect(RECONNECT_BANNER_HEIGHT).toBe(36);
    expect(RECONNECT_DOUG_SIZE).toBe(24);
    for (const scheme of ["dark", "light"] as const) {
      const palette = RECONNECT_BANNER_COLORS[scheme];
      expect(palette.bg).toBe("#B8FA32");
      expect(palette.ink).toBe("#0A0A0A");
      expect(contrastRatio(palette.ink, palette.bg)).toBeGreaterThanOrEqual(7);
    }
  });
});

describe("TabTop layout & HeaderStatusPill lifecycle guards", () => {
  test("removes HeaderStatusPill from TabTop styles.right and mounts it in a non-blocking drop-down slot below the header", () => {
    const tab = src("features/shell/TabScreen.tsx");
    const rightStart = tab.indexOf("<View style={styles.right}>");
    expect(rightStart).toBeGreaterThan(-1);
    const rightBlock = tab.slice(rightStart, tab.indexOf("</View>\n        </View>", rightStart));
    expect(rightBlock).not.toContain("HeaderStatusPill");
    expect(rightBlock).toContain("<HeaderUsageRing />");
    expect(rightBlock).toContain("<NoticesButton />");

    const topFn = tab.slice(tab.indexOf("export function TabTop("), tab.indexOf("function NoticesButton("));
    expect(topFn).toContain("styles.statusBannerSlot");
    expect(topFn).toContain("top: tabHeaderHeight(safe.top)");
    expect(topFn).toContain('<View pointerEvents="none" style={[styles.statusBannerSlot');
    expect(topFn).toMatch(
      /<SectionErrorBoundary component="HeaderStatusPill" silent>\s*<HeaderStatusPill paused=\{paused\} room=\{room\} \/>\s*<\/SectionErrorBoundary>/,
    );
    expect(tab).toMatch(/statusBannerSlot:\s*\{[^}]*position:\s*"absolute"[^}]*overflow:\s*"hidden"/);
  });

  test("HeaderStatusPill cleans up timers/animations, pauses off-screen/reduced-motion, and avoids heavy layers", () => {
    const pill = src("features/shell/HeaderStatusPill.tsx");
    expect(pill).toContain("export function HeaderStatusPill(");
    expect(pill).toContain("useStillMotion(paused || !appActive)");
    expect(pill).toContain("useReducedMotion()");
    expect(pill).toContain("cancelAnimation(reveal)");
    expect(pill).toContain("cancelAnimation(shimmer)");
    expect(pill).toContain("cancelAnimation(dougPhase)");
    expect(pill).toContain("clearInterval(timer)");
    expect(pill).toContain('from "react-native-worklets"');
    expect(pill).toContain("scheduleOnRN(");
    expect(pill).not.toContain("runOnJS");
    expect(pill).not.toContain("boxShadow");
    expect(pill).not.toContain("BlurView");
  });
});
