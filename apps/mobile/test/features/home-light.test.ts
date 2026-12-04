import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const src = (path: string) => readFileSync(join(import.meta.dir, "../../src", path), "utf8");

/**
 * Conversas as a chat app's list (the owner's passes of 4 December 2026): the list starts the screen, the names read
 * first, everything else steps back, and categories show only once the person made them.
 */
describe("a light Conversas", () => {
  test("a conversation's row: a 54 face, the name at 17 semibold, one quiet line at 15, no hairlines", () => {
    const row = src("ui/ListRow.tsx");
    expect(row).toContain("export const COMPACT_AVATAR = 54;");
    expect(row).toContain("const CONVO_NAME = { fontSize: 17, lineHeight: 22 } as const;");
    expect(row).toContain("export const CONVO_PREVIEW: TextStyle = { fontSize: 15, lineHeight: 20 };");
    // No hairline between conversations: the rows stand apart by their air.
    expect(row).toContain("{divider && !compact ? <View");
    // The preview one line, the same tone read or unread; the name wraps rather than ending in "…".
    expect(row).toContain("numberOfLines={compact ? 1 : subLines}");
    expect(row).toContain("numberOfLines={compact ? 2 : titleLines}");
    // At the largest text size the row's words grow at most twice ("Café…" before).
    expect(row).toContain("export const CONVO_MAX_SCALE = 2;");
    const view = src("features/chats/ConversationRowView.tsx");
    // An agent's face carries no presence dot: its row says in words what it does.
    expect(view).toContain("dot={false}");
    expect(view).not.toContain("divider");
  });

  test('the page\'s title never ends in "…" nor breaks inside a word; Conversas keeps the search alone on its row', () => {
    const tab = src("features/shell/TabScreen.tsx");
    expect(tab).toContain("const TITLE_MAX_SCALE = 2;");
    expect(tab).toContain("maxFontSizeMultiplier={TITLE_MAX_SCALE}");
    // Beside the search while it fits, else the search takes a row of its own under the title.
    expect(tab).toContain("const stacked = actions !== null && rowWidth > 0 && titleWidth > 0 && titleWidth > room;");
    expect(tab).toContain("titleless ? { ...measured, stacked: true, measure: null } : measured");
  });

  test("categories: a thin strip only once the person made one, the first made from a conversation's long press", () => {
    const chats = src("features/chats/ChatsScreen.tsx");
    expect(chats).toContain("lab && labMenus.folders.length > 0 && !failed && !empty && !list.loading");
    // No "Nova categoria" left at the list's end, where nobody found it.
    expect(chats).not.toContain('label={t("lab.folders.new")} onPress={labMenus.newFolder}');
    const menus = src("features/chats/lab-menus.tsx");
    expect(menus).toContain("router.push(categoryHref({ key }))");
    expect(menus).toContain("router.push(categoryHref({ id: folder.id }))");
    // The category's screen offers exactly the list's conversations (one source for both).
    expect(src("features/chats/CategoryEditScreen.tsx")).toContain("useLabSource()");
    expect(chats).toContain("useLabSource()");
  });
});
