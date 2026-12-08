import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildChatsVirtualItems,
  CHATS_HEADER_SIZE,
  CHATS_ROW_SIZE,
  type ChatsVirtualInput,
  estimatedChatsItemSize,
  getChatsItemType,
  OTHER_CHANNELS_KEY,
} from "../src/features/chats/chats-list-items";
import type { LabRow } from "../src/features/chats/lab-list";
import type { ConversationRow, HomeBlock } from "../src/features/chats/logic";

const src = (path: string) => readFileSync(join(import.meta.dir, "../src", path), "utf8");

const agentRow = (id: string, unread = 0) =>
  ({
    kind: "dm",
    key: `dm:${id}`,
    channelId: `c-${id}`,
    unread,
    with: { type: "agent", id, name: id },
  }) as never as ConversationRow;
const channelRow = (id: string, unread = 0) =>
  ({ kind: "channel", key: `ch:${id}`, channelId: id, name: id, unread }) as never as ConversationRow;
const lab = (row: ConversationRow): LabRow => ({ key: row.key as never, name: row.key, at: null, row });

const base: ChatsVirtualInput = {
  unreadSplit: null,
  labList: null,
  sections: [],
  others: [],
  archived: 0,
  collapsed: [],
  lab: true,
  pinsChosen: false,
  pinnedId: undefined,
  openFolder: null,
  unreadOnly: false,
};

describe("Android's virtualized Conversas", () => {
  test("the lab's list: a line between rows, the first after the pinned ones too", () => {
    const pinned = [lab(channelRow("a"))];
    const rest = [lab(agentRow("b")), lab(agentRow("c"))];
    const items = buildChatsVirtualItems({ ...base, labList: { pinned, rest }, pinsChosen: true });
    expect(items.map((i) => i.type)).toEqual(["row", "row", "row"]);
    const rows = items.filter((i) => i.type === "row");
    expect(rows.map((r) => r.divider)).toEqual([false, true, true]);
    expect(rows.map((r) => r.pinned)).toEqual([true, false, false]);
    expect(new Set(items.map((i) => i.key)).size).toBe(items.length);
  });

  test("Todas splits the unread ones on top under their count, then the label, the pinned and the rest", () => {
    const unread = [lab(agentRow("u", 2))];
    const pinned = [lab(channelRow("p"))];
    const rest = [lab(agentRow("r"))];
    const items = buildChatsVirtualItems({
      ...base,
      labList: { pinned: [...pinned], rest: [...unread, ...rest] },
      unreadSplit: { unread, pinned, rest },
      pinsChosen: true,
    });
    expect(items.map((i) => i.type)).toEqual(["unread-header", "row", "section-header", "row", "row"]);
    expect(items[0]).toMatchObject({ type: "unread-header", count: 1 });
    expect(items[2]).toMatchObject({ kind: "all" });
    // The rest's first row after the pinned ones carries the line.
    expect(items[4]).toMatchObject({ type: "row", divider: true });
  });

  test("the Doug pinned on top is never marked pinned in the list", () => {
    const items = buildChatsVirtualItems({
      ...base,
      labList: { pinned: [lab(agentRow("doug")), lab(agentRow("x"))], rest: [] },
      pinsChosen: true,
      pinnedId: "doug",
    });
    expect(items.map((i) => (i.type === "row" ? i.pinned : null))).toEqual([false, true]);
  });

  test("an empty category says so and offers its way to fill it; an empty Não lidas only says so", () => {
    const folder = buildChatsVirtualItems({ ...base, labList: { pinned: [], rest: [] }, openFolder: { id: "f" } });
    expect(folder.map((i) => i.type)).toEqual(["empty-folder", "see-all"]);
    expect(folder[0]).toMatchObject({ folder: true });
    const unread = buildChatsVirtualItems({ ...base, labList: { pinned: [], rest: [] }, unreadOnly: true });
    expect(unread.map((i) => i.type)).toEqual(["empty-folder"]);
    expect(unread[0]).toMatchObject({ folder: false });
    // With the Doug's card above, the list isn't empty.
    expect(
      buildChatsVirtualItems({ ...base, labList: { pinned: [], rest: [] }, unreadOnly: true, showPinnedDoug: true }),
    ).toEqual([]);
  });

  test("the sections' home: headers, rows, Ver todos; a closed category keeps its unread", () => {
    const agents: HomeBlock = {
      key: "agents",
      rows: [agentRow("a"), agentRow("b")],
      total: 7,
      more: true,
      unread: [],
      pinned: 1,
    };
    const cat: HomeBlock = {
      key: "cat-1" as never,
      name: "Clientes",
      categoryId: "1",
      rows: [channelRow("x"), channelRow("y", 3)],
      total: 2,
      more: false,
      unread: [channelRow("y", 3)],
    };
    const items = buildChatsVirtualItems({
      ...base,
      lab: false,
      sections: [agents, cat],
      collapsed: ["cat-1"],
      pinsChosen: true,
      others: [{ id: "o", name: "secret" }],
      archived: 2,
    });
    expect(items.map((i) => i.type)).toEqual([
      "section-header",
      "row",
      "row",
      "see-all",
      "section-header",
      "row",
      "section-header",
      "other-channel",
      "see-all",
    ]);
    expect(items.filter((i) => i.type === "row").map((r) => r.pinned)).toEqual([true, false, false]);
    expect(items[4]).toMatchObject({ collapsed: true });
    expect(items.at(-1)).toMatchObject({ kind: "archived", count: 2 });
    // The admin's other channels fold like any section.
    const folded = buildChatsVirtualItems({
      ...base,
      lab: false,
      others: [{ id: "o", name: "s" }],
      collapsed: [OTHER_CHANNELS_KEY],
    });
    expect(folded.map((i) => i.type)).toEqual(["section-header"]);
  });

  test("types and size guesses for recycling", () => {
    const [row] = buildChatsVirtualItems({ ...base, labList: { pinned: [], rest: [lab(agentRow("a"))] } });
    if (!row) throw new Error("no row");
    expect(getChatsItemType(row)).toBe("row");
    expect(estimatedChatsItemSize(row)).toBe(CHATS_ROW_SIZE);
    expect(CHATS_ROW_SIZE).toBe(76);
    const [head] = buildChatsVirtualItems({ ...base, lab: false, others: [{ id: "o", name: "s" }] });
    if (!head) throw new Error("no header");
    expect(estimatedChatsItemSize(head)).toBe(CHATS_HEADER_SIZE);
    expect(CHATS_HEADER_SIZE).toBe(38);
  });

  test("the screen reads the AI limits once and draws Android's list virtualized and recycled", () => {
    const chats = src("features/chats/ChatsScreen.tsx");
    expect(chats).toContain("const aiLimits = useAiLimits(orgId).data?.alerts ?? NO_LIMITS;");
    expect(chats).toContain("aiLimits={aiLimits}");
    expect(chats).toContain('from "@legendapp/list/react-native"');
    expect(chats).toMatch(/<LegendList[\s\S]*recycleItems[\s\S]*\/>/);
    expect(chats).toContain("getItemType={getChatsItemType}");
    expect(chats).toContain("drawDistance={450}");
    expect(chats).toContain("const BLUR_TARGETS = androidLiveBlurEnabled(Platform.OS, Platform.Version);");
    expect(chats).toContain("<ChatsRowEnvContext.Provider value={rowEnv}>");
    expect(chats).toContain("maintainVisibleContentPosition={false}");
    expect(chats).toContain('Platform.OS === "android"');
    // Recycled rows in LegendList omit `key=` and SwipeRow so native row views pool cleanly across scroll.
    const rowCase = chats.slice(chats.indexOf('case "row":'), chats.indexOf('case "see-all":'));
    expect(rowCase).toContain("<ConversationRowView");
    expect(rowCase).not.toContain("key={");
    expect(rowCase).not.toContain("<SwipeRow");
    // The top bar and the foot are beside what the glass blurs, never inside it.
    expect(chats).toMatch(/<\/BlurTargetView>[\s\S]*<TabTop y=\{scrollY\} paused=\{!focused\} \/>/);
    // The row reads the limits itself only when not handed them.
    const row = src("features/chats/ConversationRowView.tsx");
    expect(row).toContain("aiLimitsProp === undefined");
    expect(row).not.toContain("boxShadow");
  });

  test("a list row ripples on Android's first frame, with no shadow", () => {
    const listRow = src("ui/ListRow.tsx");
    expect(listRow).toContain("android_ripple");
    expect(listRow).toContain('"rgba(255, 255, 255, 0.08)"');
    expect(listRow).toContain('"rgba(0, 0, 0, 0.06)"');
    expect(listRow).toContain("foreground: false");
    expect(listRow).not.toContain("boxShadow");
  });
});
