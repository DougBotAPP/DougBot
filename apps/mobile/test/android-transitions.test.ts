import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stackPushAnimation } from "../src/lib/nav";

const read = (path: string) => readFileSync(join(import.meta.dir, "..", path), "utf8");

describe("pushed screens' animation", () => {
  test("Android runs the native iOS-style push", () => {
    expect(stackPushAnimation("android", true)).toBe("ios_from_right");
  });

  test("iOS and the web slide from the right", () => {
    expect(stackPushAnimation("ios", true)).toBe("slide_from_right");
    expect(stackPushAnimation("web", true)).toBe("slide_from_right");
  });

  test("the system's Reduce Motion cross-fades everywhere", () => {
    for (const os of ["android", "ios", "web"]) expect(stackPushAnimation(os, false)).toBe("fade");
  });

  test("the push follows the system's Reduce Motion, never the calm theme's", () => {
    const nav = read("src/ui/navigation.tsx");
    const pushed = nav.slice(nav.indexOf("export function usePushedOptions"), nav.indexOf("function plateBack"));
    expect(pushed).toContain("useLightMotion()");
    expect(pushed).toContain("stackPushAnimation(Platform.OS, lightMotion)");
    expect(pushed).not.toContain("reducedMotion");
  });

  test("Android's predictive back gesture is on", () => {
    expect(read("app.config.ts")).toMatch(/predictiveBackGestureEnabled:\s*true/);
  });
});
