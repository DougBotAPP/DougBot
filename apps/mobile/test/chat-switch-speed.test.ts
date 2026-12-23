import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Opening a conversation and changing the list's chip (docs/adr/doug-0154-mobile-chat-fast-scroll.md, 2026-12-22). */
const src = join(import.meta.dir, "../src");
const read = (path: string) => readFileSync(join(src, path), "utf8");
const chat = read("features/chat/ChatScreen.tsx");
const chats = read("features/chats/ChatsScreen.tsx");

/** A function's source, from its name to the closing brace at the start of a line. */
const bodyOf = (text: string, name: string) => {
  const from = text.indexOf(`function ${name}(`);
  expect(from).toBeGreaterThan(-1);
  return text.slice(from, text.indexOf("\n}\n", from));
};

describe("what a change of screen draws again", () => {
  test("the big screens never read the navigation's focus or address themselves", () => {
    for (const [file, name] of [
      ["features/chats/ChatsScreen.tsx", "Home"],
      ["features/shell/TabScreen.tsx", "TabScreen"],
      ["features/me/MeScreen.tsx", "MeScreen"],
      ["ui/LargeTitleScreen.tsx", "LargeTitleScreen"],
      ["features/shared/parts.tsx", "FocusLive"],
    ] as const) {
      const body = bodyOf(read(file), name);
      expect(`${name}: ${/\buseIsFocused\(|\busePathname\(/.test(body)}`).toBe(`${name}: false`);
    }
  });

  test("the focus settles after the slide, in a transition", () => {
    const settled = read("ui/settled-focus.ts");
    expect(settled).toContain("startTransition(");
    expect(settled).toContain("SETTLE_MS");
  });
});

describe("the list's chips", () => {
  test("a chip draws its first rows, and a list seen before stays drawn", () => {
    expect(chats).toContain("keptTabs.includes(chosenTab) ? Number.POSITIVE_INFINITY : FIRST_ROWS");
    expect(chats).toContain("<KeptLists shown={chosenTab} kept={keptTabs} pressed={pressed}>");
    expect(bodyOf(chats, "KeptLists")).toContain("<LivePause paused={tab !== front}>");
  });

  test("the rows share one reading of who is here, on both systems", () => {
    expect(chats.match(/<ChatsRowEnvProvider\s/g)?.length).toBe(2);
  });
});

describe("opening a conversation", () => {
  test("draws what shows, and the rest once it is standing", () => {
    expect(chat).toContain("drawDistance={standing ? Math.round(windowHeight) : OPENING_DRAW}");
    expect(chat).toContain("startTransition(() => setStanding(true))");
  });

  test("a long press's menu is filled as the finger lands, and is always there to be filled", () => {
    for (const file of ["features/chat/MessageMenu.tsx", "features/chats/ConversationRowView.tsx"]) {
      expect(read(file)).toContain("useHeldMenu()");
      expect(read(file)).toContain("onTouchStart={hold}");
    }
    // A screen reader opens the menu with no touch of ours.
    expect(read("ui/held-menu.ts")).toMatch(/screenReader/i);
  });

  test("every part run ahead exists, and the list starts them only while it shows", () => {
    const warm = read("features/chat/warm.ts");
    const parts = [...warm.matchAll(/import\("(\.[^"]+)"\)/g)].map((m) => m[1] as string);
    expect(parts.length).toBeGreaterThan(20);
    for (const part of parts)
      expect(
        existsSync(join(src, "features/chat", `${part}.tsx`)) || existsSync(join(src, "features/chat", `${part}.ts`)),
      ).toBe(true);
    expect(chats).toContain("focused ? warmConversation() : undefined");
  });
});
