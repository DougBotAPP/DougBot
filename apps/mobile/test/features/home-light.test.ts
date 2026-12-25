import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PLACES, searchTabShown } from "../../src/features/shell/places";

const src = (path: string) => readFileSync(join(import.meta.dir, "../../src", path), "utf8");
const app = join(import.meta.dir, "../../app");

/**
 * Conversas from the owner's passes of 4 December 2026 (a reference, then the kit's glass): the names read first, each
 * face alone (no square behind it), and at a row's right only what the app knows. Since 24 December 2026 the groups come
 * first and the agents and people under them, smaller, in rows of one line (docs/adr/doug-0045-simple-mode.md).
 */
describe("a light Conversas", () => {
  test("a group's row: a 42 face, its name at 17 over one quiet line at 15; an agent's or a person's: 34, one line", () => {
    const row = src("ui/ListRow.tsx");
    expect(row).toContain("export const CONVO_AVATAR = 42;");
    expect(row).toContain("export const DIRECT_AVATAR = 34;");
    expect(row).toContain("export const CONVO_PREVIEW: TextStyle = { fontSize: 15, lineHeight: 20 };");
    // Both kinds of row start their words on one edge.
    expect(row).toContain("export const CONVO_INSET = SIDE + CONVO_AVATAR + GAP;");
    // At a large text size the one line becomes two, rather than cutting the name.
    expect(row).toContain('(scale > DIRECT_STACK_AT ? "stacked" : "direct")');
    // At the largest text size the row's words grow at most twice ("Café…" before).
    expect(row).toContain("export const CONVO_MAX_SCALE = 2;");
    // On one line only the trailing takes the free room: two auto margins would split it, the tag left mid-row.
    expect(row).toContain('directTrailing: { flexShrink: 1, minWidth: 0, marginLeft: "auto" }');
    expect(row).toContain("afterTrailing: { marginLeft: 0 }");
  });

  test("groups first, a drawn hairline, then agents and people; no line between two rows", () => {
    const rows = src("features/chats/ConversationRowView.tsx");
    expect(rows).not.toContain("divider=");
    const chats = src("features/chats/ChatsScreen.tsx");
    expect(chats).toContain("{i > 0 ? <HalfLine /> : null}");
    // The hairline is drawn, never said (rule 77).
    const section = src("features/chats/HomeSection.tsx");
    const line = section.slice(
      section.indexOf("export function HalfLine()"),
      section.indexOf("export function SeeAllRow"),
    );
    expect(line).toContain('importantForAccessibility="no-hide-descendants"');
    expect(line).toContain("accessibilityElementsHidden");
  });

  test("a conversation's face stands alone, no square behind it; the bar of its work takes the agent's own color", () => {
    const face = src("features/chats/RowFace.tsx");
    expect(face).toMatch(/size=\{DIRECT_AVATAR\}\s+framed=\{false\}/);
    expect(face).not.toMatch(/glassLook|backgroundColor|#0E0F0D/);
    // Its presence badge on its corner (rule 40), always: the unread count sits at the row's right. A group has none.
    expect(face).toMatch(/live=\{live\}\s+presence\s+\/>/);
    expect(src("features/chats/ConversationRowView.tsx")).not.toContain("badgeOnAvatar");
    // As `#RRGGBB`: an agent's `color` names a sky.
    expect(src("features/chats/ConversationRowView.tsx")).toContain("color={botColor(agentLook(");
  });

  test('the title never ends in "…" nor breaks inside a word', () => {
    const tab = src("features/shell/TabScreen.tsx");
    expect(tab).toContain("const TITLE_MAX_SCALE = 2;");
    expect(tab).toContain("maxFontSizeMultiplier={TITLE_MAX_SCALE}");
    // Beside the search while it fits, else the search takes a row of its own under the title.
    expect(tab).toContain("const stacked = actions !== null && rowWidth > 0 && titleWidth > 0 && titleWidth > room;");
    // Where the tab bar has no round search, Conversas' field has a row of its own under the large title.
    expect(tab).toContain("{underSearch ? <SearchUnderTitle find={underSearch.find} /> : null}");
  });

  test("the top: one line, the workspace's own logo and name, the system's glass for the bell and the face", () => {
    const tab = src("features/shell/TabScreen.tsx");
    expect(tab).toContain("{org?.logo ? <OrgAvatar logo={org.logo} size={LOGO} /> : <DougLogo size={LOGO} />}");
    expect(tab).toContain("<IconButton plate icon={notices.icon}");
    expect(tab).toContain("<Glass liquid intensity={40} style={styles.roundFace}>");
    // The same top on every phone: no search button up there to squeeze the workspace's name.
    expect(tab).not.toContain('icon="search" label={t("mobile.vidro.search")} onPress={onSearch}');
    // The launch's walk lands on the same logo.
    expect(src("features/launch/LaunchSplash.tsx")).toContain("const HEADER_LOGO = TAB_LOGO;");
    // A large page searches from the tab bar's round search, else from its own field under the title.
    expect(tab).toContain("const underSearch = large && search && !noSearch ? search : null;");
    expect(src("features/chats/ChatsScreen.tsx")).toContain("large={lab}");
  });

  test("what waits is the top bar's bell with its count, pushed with its way back; the bar keeps four places", () => {
    const tab = src("features/shell/TabScreen.tsx");
    expect(tab).toContain("<NoticesButton />");
    expect(tab).toContain("router.push(NOTICES_ROUTE)");
    // The count in the red the tab bar's badge had.
    expect(tab).toContain("fill={TAB_BADGE.background}");
    // A page of the app's stack, never a tab hidden from the bar: a hidden tab opens alone, with no way back.
    expect(existsSync(join(app, "(app)/activity.tsx"))).toBe(true);
    expect(existsSync(join(app, "(app)/(tabs)/activity"))).toBe(false);
    expect(readFileSync(join(app, "(app)/_layout.tsx"), "utf8")).toContain(
      '<Stack.Screen name="activity" options={{ ...pushed, ...scrollUnder }} />',
    );
    // Four places leave room for iOS 26's round search beside the bar.
    expect(searchTabShown(true, PLACES.length)).toBe(true);
  });

  test('categories: the kit\'s chips from the first day, so the "+" that makes one is in sight', () => {
    const chats = src("features/chats/ChatsScreen.tsx");
    expect(chats).toContain("const labReady = lab && !org?.deletion && !failed && !empty && !list.loading;");
    expect(chats).toContain("const labChips = labReady ? (");
    expect(chats).not.toContain("labMenus.folders.length > 0 &&");
    // No "Nova categoria" left at the list's end, where nobody found it.
    expect(chats).not.toContain('label={t("lab.folders.new")} onPress={labMenus.newFolder}');
    const menus = src("features/chats/lab-menus.tsx");
    expect(menus).toContain("router.push(categoryHref({ key }))");
    expect(menus).toContain("router.push(categoryHref({ id: folder.id }))");
    // The category's screen offers exactly the list's conversations (one source for both).
    expect(src("features/chats/CategoryEditScreen.tsx")).toContain("useLabSource()");
    expect(chats).toContain("useLabSource()");
  });

  test("the daily strip and mini widgets let the top-left green glow read subtly without BlurView or boxShadow", () => {
    const strip = src("features/chats/TodayStrip.tsx");
    expect(strip).toContain("headerCarbonLook(scheme)");
    expect(strip).toContain("carbon.dailyCardFill");
    expect(strip).not.toContain("BlurView");
    expect(strip).not.toContain("boxShadow");

    const widgets = src("features/home/WidgetBodies.tsx");
    expect(widgets).toContain("headerCarbonLook(scheme).miniCardFill");
    expect(widgets).not.toContain("BlurView");
    expect(widgets).not.toContain("boxShadow");
  });
});
