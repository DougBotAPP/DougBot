import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// Read as text: importing the screen would pull React Native into Bun.
const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
const chat = read("features/chat/ChatScreen.tsx");
const composer = read("ui/Composer.tsx");

describe("Android conversation opening", () => {
  test("keeps iOS's kept-list wait and the light-motion rows", () => {
    expect(chat).toContain("const SHOW_KEPT_LIST_MS = 250;");
    expect(chat).toContain("const stillRows = !useLightMotion();");
  });

  test("shows a kept conversation on Android after 60 ms, with a shorter fade", () => {
    expect(chat).toContain("export const ANDROID_KEPT_LIST_MS = 60;");
    expect(chat).toMatch(/Platform\.OS === "android" \? ANDROID_KEPT_LIST_MS : SHOW_KEPT_LIST_MS/);
    expect(chat).toContain('const LIST_FADE_MS = Platform.OS === "android" ? 90 : 160;');
    expect(chat).toMatch(
      /duration: LIST_FADE_MS,\s+\.\.\.\(stillRows \? \{\} : \{ reduceMotion: ReduceMotion\.Never \}\)/,
    );
  });

  test("a drag down on the messages takes the keyboard with the finger", () => {
    const area = chat.slice(chat.indexOf("<KeyboardGestureArea"), chat.indexOf("<KeyboardGestureArea") + 400);
    expect(area).toContain('interpolator="ios"');
    expect(area).toContain("enableSwipeToDismiss");
  });
});

describe("Android glass over the conversation", () => {
  test("the stage and messages sit in a blur target, the composer and the day outside it", () => {
    expect(chat).toContain('import { BlurTargetView } from "expo-blur";');
    expect(chat).toContain("const ANDROID_BLUR = androidLiveBlurEnabled(Platform.OS, Platform.Version);");
    expect(chat).toMatch(/<BlurTargetView ref=\{targetRef\} style=\{styles\.grow\}>\s*<ChatBackdrop/);
    const open = chat.indexOf("<ChatBlurTarget on={ANDROID_BLUR}");
    const close = chat.indexOf("</ChatBlurTarget>");
    expect(open).toBeGreaterThan(0);
    expect(close).toBeGreaterThan(open);
    const inside = chat.slice(open, close);
    expect(inside).toContain("<ConversationList");
    expect(inside).toContain("<ChatSkeleton");
    expect(inside).not.toContain("<DatePill");
    expect(inside).not.toContain("<KeyboardStickyView");
    const after = chat.slice(close);
    expect(after).toContain("<DatePill");
    expect(after).toContain("<KeyboardStickyView");
  });

  test("the composer's field is glass with no shadow", () => {
    expect(composer).toContain("<Glass liquid intensity={55} style={styles.fieldGlass} />");
    expect(composer).not.toContain("boxShadow");
  });
});
