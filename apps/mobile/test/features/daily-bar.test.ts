import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const src = (path: string) => readFileSync(join(import.meta.dir, "../../src", path), "utf8");

describe("Conversas TodayStrip replacement invariants", () => {
  test("TabScreen leaves room for optional above chrome", () => {
    expect(src("features/shell/TabScreen.tsx")).toContain("{above}");
  });

  test("Conversas: Hoje is one closed line over the title; opened, the person's widgets small and what stopped", () => {
    const chats = src("features/chats/ChatsScreen.tsx");
    // No bar of the day nor the old widget row over the list: the card of "Hoje" alone.
    expect(chats).not.toContain("<HomeDailyBar");
    expect(chats).not.toContain(
      "<HomeWidgets />\n                </View>\n              </SectionErrorBoundary>\n            ),",
    );
    expect(chats).toContain("<TodayStrip />");
    // The notices that stopped work are a row inside it in the lab's list, never cards or a strip over the list.
    expect(chats).not.toContain("<StoppedLine");
    expect(chats).toContain("{lab ? null : <AiLimitNotices />}");
    expect(chats).toContain("{lab ? null : <OutageNotices />}");
    const strip = src("features/chats/TodayStrip.tsx");
    // Closed until opened, and remembered.
    expect(strip).toContain('useState(() => readValueSync(STORED.todayOpen) === "1")');
    expect(strip).toContain('writeValueSync(STORED.todayOpen, was ? "0" : "1")');
    // Opened: what stopped, the person's own widgets small, and the "+" that chooses them.
    expect(strip).toContain("<StoppedRow parts={stopped.parts}");
    expect(strip).toContain("<MiniWidgets>");
    expect(strip).toContain("<AddWidgetSheet");
    const stopped = src("features/chats/StoppedLine.tsx");
    expect(stopped).toContain("<AiLimitNotices flush />");
    expect(stopped).toContain("<OutageNotices flush />");
    // Closed ones stay closed, as in the notices themselves.
    expect(stopped).toContain("shownAiLimits(ai, closedAi)");
    expect(stopped).toContain("!closedOutages.includes(outageKey(o))");
  });
});
