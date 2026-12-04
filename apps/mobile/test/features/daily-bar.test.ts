import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildDailyBar,
  DAILY_ALL,
  DAILY_PREVIEW_LIMIT,
  dailyTasksForDay,
  dailyWords,
  visibleDailyTasks,
} from "../../src/features/chats/daily-bar";
import type { LaneTask } from "../../src/features/issues/team-board";

const src = (path: string) => readFileSync(join(import.meta.dir, "../../src", path), "utf8");

const TODAY = "2026-11-29";
const TOMORROW = "2026-11-30";

const task = (
  number: number,
  title: string,
  assigneeId: string,
  over: Partial<LaneTask> = {},
  type: "person" | "agent" = "person",
): LaneTask => ({
  id: `t-${number}`,
  number,
  title,
  status: "todo",
  dueDate: TODAY,
  assignee: { type, id: assigneeId },
  project: null,
  blocked: false,
  ...over,
});

const names: Record<string, string> = {
  "u-me": "Você",
  "u-marina": "Marina",
  "u-lucas": "Lucas",
  "a-ada": "Ada",
};

const nameOf = (a: { type: "person" | "agent"; id: string }) => names[a.id] ?? a.id;

describe("Option 3A daily bar on Conversas", () => {
  const sample: LaneTask[] = [
    task(42, "Capa Entrega Norte", "u-marina", {
      dueDate: "2026-11-27",
      project: { name: "Norte", color: "blue" },
    }),
    task(18, "Aprovar pauta semanal", "u-me", { status: "in_progress" }),
    task(51, "Corte final 58s", "u-lucas", { dueDate: TODAY }),
    task(47, "Carrossel lançamento de verão", "u-marina", { dueDate: TODAY }),
    task(60, "Relatório mensal", "a-ada", { status: "in_review", dueDate: TODAY }, "agent"),
    task(53, "Estático de amanhã", "u-marina", { dueDate: TOMORROW }),
    task(70, "Tarefa sem prazo", "u-lucas", { dueDate: null }),
  ];

  test("splits Today (late, due today, in progress) cleanly from Tomorrow and excludes in_review from creation work", () => {
    expect(dailyTasksForDay(sample, TODAY, "today").map((t) => t.number)).toEqual([42, 18, 51, 47]);
    expect(dailyTasksForDay(sample, TODAY, "tomorrow").map((t) => t.number)).toEqual([53]);
  });

  test("puts me first in person chips, then people by late count, then agents, and filters preserving queue order", () => {
    const allToday = buildDailyBar({
      tasks: sample,
      today: TODAY,
      day: "today",
      who: DAILY_ALL,
      meId: "u-me",
      nameOf,
      waitingCount: 2,
      toScheduleCount: 1,
      reviewCount: 32,
    });
    expect(allToday.hasContent).toBe(true);
    expect(allToday.alertCount).toBe(3);
    expect(allToday.todayCount).toBe(4);
    expect(allToday.tomorrowCount).toBe(1);
    expect(allToday.people.map((p) => [p.name, p.count, p.late])).toEqual([
      ["Você", 1, 0],
      ["Marina", 2, 1],
      ["Lucas", 1, 0],
    ]);
    expect(allToday.stackPeople.map((p) => p.name)).toEqual(["Você", "Marina", "Lucas"]);
    expect(allToday.tasks.map((t) => t.number)).toEqual([42, 18, 51, 47]);

    const visible = visibleDailyTasks(allToday.tasks);
    expect(visible.items.map((t) => t.number)).toEqual([42, 18, 51, 47]);
    expect(visible.more).toBe(allToday.tasks.length - DAILY_PREVIEW_LIMIT);

    const marinaOnly = buildDailyBar({
      tasks: sample,
      today: TODAY,
      day: "today",
      who: "person:u-marina",
      meId: "u-me",
      nameOf,
      waitingCount: 0,
      toScheduleCount: 0,
      reviewCount: 0,
    });
    expect(marinaOnly.tasks.map((t) => [t.number, t.late])).toEqual([
      [42, true],
      [47, false],
    ]);
  });

  test("stays hidden when nothing waits and no deliveries or reviews exist", () => {
    const empty = buildDailyBar({
      tasks: [],
      today: TODAY,
      day: "today",
      who: DAILY_ALL,
      meId: "u-me",
      nameOf,
      waitingCount: 0,
      toScheduleCount: 0,
      reviewCount: 0,
    });
    expect(empty.hasContent).toBe(false);
  });

  test("formats crisp headlines in Portuguese and English without semicolons or em dashes", () => {
    const pt = dailyWords("pt-BR");
    const en = dailyWords("en");
    expect(pt.headline({ alerts: 1, deliveries: 5, reviews: 32 })).toBe("Hoje · 1 alerta · 5 entregas");
    expect(pt.headline({ alerts: 2, deliveries: 1, reviews: 0 })).toBe("Hoje · 2 alertas · 1 entrega");
    expect(pt.headline({ alerts: 0, deliveries: 0, reviews: 8 })).toBe("Hoje · 8 em revisão");
    expect(en.headline({ alerts: 1, deliveries: 3, reviews: 0 })).toBe("Today · 1 alert · 3 due");
    expect(`${pt.tapOpen}${pt.seeAgenda}${en.tapOpen}`).not.toMatch(/[;—]/);
  });

  test("HomeDailyBar uses flat GlassCard surface with no boxShadow or BlurView", () => {
    const bar = src("features/chats/HomeDailyBar.tsx");
    expect(bar).toContain("<GlassCard");
    expect(bar).not.toContain("boxShadow");
    expect(bar).not.toContain("BlurView");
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
