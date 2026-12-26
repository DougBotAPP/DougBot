import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  clampCaret,
  isSelectionMatch,
  nextCaretOnChange,
  shouldReopenAndroidKeyboard,
} from "../../src/ui/composer-selection";

const composer = readFileSync(join(import.meta.dir, "../../src/ui/Composer.tsx"), "utf8");

describe("composer selection and caret helpers", () => {
  test("clampCaret keeps offsets inside [0, text.length] and handles non-finite numbers", () => {
    expect(clampCaret("oi @ad", -3)).toBe(0);
    expect(clampCaret("oi @ad", 3.9)).toBe(3);
    expect(clampCaret("oi @ad", 99)).toBe(6);
    expect(clampCaret("oi @ad", Number.NaN)).toBe(6);
    expect(clampCaret("oi @ad", Number.POSITIVE_INFINITY)).toBe(6);
  });

  test("nextCaretOnChange tracks typing and deleting at the end and in the middle", () => {
    expect(nextCaretOnChange("", 0, "@")).toBe(1);
    expect(nextCaretOnChange("@", 1, "@th")).toBe(3);
    expect(nextCaretOnChange("@th", 3, "@t")).toBe(2);
    expect(nextCaretOnChange("oi @th", 6, "")).toBe(0);
    expect(nextCaretOnChange("oi  tudo", 3, "oi @ tudo")).toBe(4);
    expect(nextCaretOnChange("oi @a tudo", 5, "oi @ tudo")).toBe(4);
    expect(nextCaretOnChange("hello", 4, "h")).toBe(1);
  });

  test("isSelectionMatch distinguishes matching vs stale selection events", () => {
    expect(isSelectionMatch({ start: 6, end: 6 }, { start: 6, end: 6 })).toBe(true);
    expect(isSelectionMatch({ start: 6, end: 6 }, { start: 0, end: 0 })).toBe(false);
    expect(isSelectionMatch({ start: 2, end: 5 }, { start: 2, end: 2 })).toBe(false);
  });

  test("shouldReopenAndroidKeyboard only triggers on Android when focused with hidden keyboard", () => {
    expect(shouldReopenAndroidKeyboard({ os: "android", focused: true, keyboardVisible: false })).toBe(true);
    expect(shouldReopenAndroidKeyboard({ os: "android", focused: true, keyboardVisible: true })).toBe(false);
    expect(shouldReopenAndroidKeyboard({ os: "android", focused: false, keyboardVisible: false })).toBe(false);
    expect(shouldReopenAndroidKeyboard({ os: "ios", focused: true, keyboardVisible: false })).toBe(false);
  });
});

describe("Composer Android and mention safety invariants", () => {
  test("programmatic selection auto-releases next frame so Android never stays stuck controlled", () => {
    expect(composer).toContain("pendingSelectionRef.current = nextSelection;");
    expect(composer).toMatch(
      /useEffect\(\(\) => \{\s*if \(!selection\) return;\s*selectionRafRef\.current = requestAnimationFrame/,
    );
  });

  test("onChangeText advances caret and clears pending selection so user input wins", () => {
    expect(composer).toContain("const nextCaret = nextCaretOnChange(textRef.current, caretRef.current, next);");
    expect(composer).toContain("if (!isSelectionMatch(pending, incoming)) return;");
  });

  test("pick resolves live text and token (including matching sigil) and refocuses", () => {
    const pickStart = composer.indexOf("const pick = (handle: string) => {");
    const pickEnd = composer.indexOf("const floating =", pickStart);
    const pickFn = composer.slice(pickStart, pickEnd);
    expect(pickFn).toContain("const currentText = textRef.current;");
    expect(pickFn).toContain("liveToken.sigil !== targetSigil");
    expect(pickFn).toContain("focusField(true);");
  });

  test("hold-mode SendButton tap ignores canceled gestures and keeps hitSlop", () => {
    const sendFn = composer.slice(composer.indexOf("function SendButton("));
    expect(sendFn).toContain("if (!e.canceled) scheduleOnRN(onPress);");
    expect(sendFn.match(/hitSlop: BUTTON_HIT_SLOP/g)?.length).toBe(2);
  });
});
