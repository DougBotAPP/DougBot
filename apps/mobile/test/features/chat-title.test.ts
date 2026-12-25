import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chatTitleWidth, TITLE_LEAD, TITLE_MAX } from "../../src/features/chat/title-room";

const source = (path: string) => readFileSync(join(import.meta.dir, "../../src/features/chat", path), "utf8");

test("the title keeps clear of the bar's buttons on the wider side, since iOS centers it", () => {
  // A 390-point phone, a DM with the pencil and "···": 16 + 2 × 44 on each side.
  expect(chatTitleWidth(390, 2)).toBe(390 - 2 * (16 + 88));
  // A thread with only "···" on a 375-point phone: the back button's side is as wide.
  expect(chatTitleWidth(375, 1)).toBe(375 - 2 * 60);
  expect(chatTitleWidth(375, 0)).toBe(chatTitleWidth(375, 1));
  // Never wider than its most on an iPad, never narrower than its face on the smallest phone.
  expect(chatTitleWidth(1024, 2)).toBe(TITLE_MAX);
  expect(chatTitleWidth(200, 3)).toBe(TITLE_LEAD);
});

test("the conversation's bar is the system's: native buttons from one list, a still title", () => {
  const chat = source("ChatScreen.tsx");
  // Every title (a thread, a DM, a group) counts the same buttons the bar draws.
  const titles = chat.match(/<ChatTitle\b/g) ?? [];
  expect(titles.length).toBe(3);
  expect(chat.match(/buttons=\{barButtons\}/g)?.length).toBe(titles.length);
  expect(chat).toContain("const barButtons = barActions.length;");
  expect(chat).toContain("<PushedHeader title={pill ?? title} glass ground={side > 0} actions={barActionsShown} />");
  // "+" (a new session) and "···" alone (the redesign): the call is the composer's, the agent's tasks and computer its profile's.
  expect(chat).toContain('sf: "plus"');
  expect(chat).toContain('sf: "ellipsis"');
  expect(chat).not.toContain("<DmComputerButton");
  expect(chat).not.toContain("<AgentTasksButton");
  // No glass of ours under the native bar: the system draws its edge.
  expect(chat).not.toContain("TopBarGlass");
  // The title doesn't animate itself: no springs, no measuring, no breathing.
  const title = source("ChatTitle.tsx");
  expect(title).not.toContain("react-native-reanimated");
  expect(title).not.toContain("onLayout");
});

test("the title's words grow with the text size only as far as both lines fit the bar", () => {
  const title = source("ChatTitle.tsx");
  expect(title).toContain("const WORDS_MAX_SCALE = BAR / (TITLE_LINE + STATUS_LINE);");
  expect(title.match(/maxFontSizeMultiplier=\{WORDS_MAX_SCALE\}/g)?.length).toBe(2);
});
