import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { exhaust } from "@dougbot/ui/testing/property";
import { stackPushAnimation } from "../src/lib/nav";
import { androidBackStep } from "../src/ui/android/back-dismiss";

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

  test("Android's predictive back callback stays disabled so BackHandler/router work on Android 13-15", () => {
    expect(read("app.config.ts")).toMatch(/predictiveBackGestureEnabled:\s*false/);
  });
});

describe("androidBackStep and fullscreen viewer Back handling", () => {
  test("ignores unfocused screens without invoking hint close or back", () => {
    let hintCalls = 0;
    let backCalls = 0;
    expect(
      androidBackStep({
        focused: false,
        closeHint: () => {
          hintCalls++;
          return true;
        },
        onBack: () => {
          backCalls++;
        },
      }),
    ).toBe(false);
    expect(hintCalls).toBe(0);
    expect(backCalls).toBe(0);
  });

  test("closes open hint before running onBack", () => {
    let backCalls = 0;
    expect(
      androidBackStep({
        focused: true,
        closeHint: () => true,
        onBack: () => {
          backCalls++;
        },
      }),
    ).toBe(true);
    expect(backCalls).toBe(0);
  });

  test("runs onBack when focused with no open hint", () => {
    let backCalls = 0;
    expect(
      androidBackStep({
        focused: true,
        closeHint: () => false,
        onBack: () => {
          backCalls++;
        },
      }),
    ).toBe(true);
    expect(backCalls).toBe(1);
  });

  test("fullscreen viewers wire useAndroidBackDismiss with focus and hint guards", () => {
    const hook = read("src/ui/android/useAndroidBackDismiss.ts");
    expect(hook).toContain("useIsFocused()");
    expect(hook).toContain("hintBack");
    expect(hook).toContain('Platform.OS !== "android"');

    for (const viewer of ["WhatsAppPhotoScreen", "WhatsAppMediaScreen"]) {
      expect(read(`src/features/whatsapp/${viewer}.tsx`)).toContain("<MediaFrame");
    }
    for (const viewer of [
      "src/features/files/ImageViewer.tsx",
      "src/features/whatsapp/MediaFrame.tsx",
      "src/features/files/DocumentViewer.tsx",
    ]) {
      expect(read(viewer)).toContain("useAndroidBackDismiss(");
    }
  });
});

test("bc40e31964: Back is consumed by exactly the focused viewer, after any open hint", () => {
  exhaust([true, false], (focused) => {
    for (const hint of [true, false]) {
      const calls: string[] = [];
      const handled = androidBackStep({
        focused,
        closeHint: () => {
          calls.push("hint");
          return hint;
        },
        onBack: () => calls.push("close"),
      });
      expect(handled).toBe(focused);
      expect(calls).toEqual(!focused ? [] : hint ? ["hint"] : ["hint", "close"]);
    }
  });
});
