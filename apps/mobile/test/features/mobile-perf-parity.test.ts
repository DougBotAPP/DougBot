import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AppNotification } from "@dougbot/client";
import {
  addDays,
  type CalItem,
  collapseRoutines,
  dayEntries,
  shortDay,
  startOfDay,
} from "@dougbot/client/lib/calendar";
import { decisionSearch } from "../../src/features/activity/decisions";
import { agendaDays, agendaGroups, collapseAgendaRoutines, shortDayLabel } from "../../src/features/calendar/agenda";
import { buildEdgePath, type EdgePathBuilder, edgePath, OPEN_H, OPEN_W } from "../../src/features/chat/edge-picker";
import { agentsMatching, barValueText, formatWidgetNumber } from "../../src/features/dashboards/logic";
import { onceRule } from "../../src/features/routines/rule";
import { matches } from "../../src/features/search/logic";

const src = (rel: string) => readFileSync(join(import.meta.dir, "../../src", rel), "utf8");

describe("routines onceRule cached Intl formatter parity", () => {
  test("extracts exact local date and 24h time across timezones and midnight boundaries", () => {
    expect(onceRule("2026-11-02T12:00:00.000Z", "America/Sao_Paulo")).toEqual({
      freq: "once",
      interval: 1,
      times: ["09:00"],
      timezone: "America/Sao_Paulo",
      start: "2026-11-02",
    });
    expect(onceRule("2026-01-01T00:05:00.000Z", "UTC")).toEqual({
      freq: "once",
      interval: 1,
      times: ["00:05"],
      timezone: "UTC",
      start: "2026-01-01",
    });
    expect(onceRule("2026-07-15T23:30:00.000Z", "Asia/Tokyo")).toEqual({
      freq: "once",
      interval: 1,
      times: ["08:30"],
      timezone: "Asia/Tokyo",
      start: "2026-07-16",
    });
  });

  test("RoutineForm caches Intl.DateTimeFormat by locale", () => {
    const form = src("features/routines/RoutineForm.tsx");
    expect(form).toContain("const dayWordFormats = new Map<string, Intl.DateTimeFormat>();");
    expect(form).toContain("dayWordFormatter(i18n.language)");
  });
});

describe("calendar agendaGroups & collapseAgendaRoutines exact parity with client calendar", () => {
  const today = startOfDay(new Date(2026, 10, 21));
  const at = (d: number, h: number, m = 0) => {
    const dt = addDays(today, d);
    dt.setHours(h, m, 0, 0);
    return dt;
  };
  const makeEvent = (key: string, start: Date, end: Date, extra: Partial<CalItem> = {}): CalItem => ({
    key,
    kind: "event",
    source: "person",
    title: key,
    start,
    end,
    allDay: false,
    recurring: false,
    people: [],
    ...extra,
  });
  const makeRun = (routineId: string, title: string, start: Date): CalItem => ({
    key: `${routineId}@${start.toISOString()}`,
    kind: "routine",
    source: "routine",
    title,
    start,
    end: new Date(start.getTime() + 15 * 60_000),
    allDay: false,
    recurring: true,
    routineId,
    people: [],
  });

  test("matches reference collapseRoutines + dayEntries across dense/sparse routines, multi-day events, all-day items, and filters", () => {
    const days = agendaDays(today, 14);
    const items: CalItem[] = [
      // All-day event and deadline
      makeEvent("feriado", at(0, 0), at(1, 0), { allDay: true }),
      makeEvent("prazo-1", at(2, 0), at(3, 0), { kind: "deadline", source: "deadline", allDay: true }),
      // Multi-day event spanning days 1..3
      makeEvent("conferencia", at(1, 9), at(3, 18)),
      // Same-time events and reminder (tie-breaker stability)
      makeEvent("sync-a", at(0, 10), at(0, 10, 30)),
      makeEvent("sync-b", at(0, 10), at(0, 11)),
      makeEvent("lembrete", at(0, 10), at(0, 10, 1), { kind: "reminder", source: "reminder" }),
      // Out-of-range event before and after the 14-day window
      makeEvent("passado", at(-2, 10), at(-2, 11)),
      makeEvent("futuro", at(20, 10), at(20, 11)),
      // Sparse routine (2 runs on day 0, 1 on day 2)
      makeRun("sparse", "Zebra Check", at(0, 10)),
      makeRun("sparse", "Zebra Check", at(0, 18)),
      makeRun("sparse", "Zebra Check", at(2, 9)),
      // Another sparse routine at exact same time on day 0 to verify alphabetical tie-break
      makeRun("alpha", "Alpha Check", at(0, 10)),
      // Dense routine across days 0..2 (5 runs/day, regular 60m spacing), gap on day 3, dense again on day 4 (4 runs, irregular)
      ...[0, 1, 2].flatMap((d) => [8, 9, 10, 11, 12].map((h) => makeRun("dense-reg", "Monitor", at(d, h)))),
      ...[7, 9, 13, 19].map((h) => makeRun("dense-reg", "Monitor", at(4, h))),
      // Routine with no routineId
      { ...makeRun("no-id", "Solo Run", at(1, 8)), routineId: undefined },
    ];

    // Verify collapseAgendaRoutines parity with client collapseRoutines
    const refCollapsed = collapseRoutines(items, [...days]);
    const fastCollapsed = collapseAgendaRoutines(items, days);
    expect(fastCollapsed).toEqual(refCollapsed);

    // Verify agendaGroups parity across all filters, both raw and pre-collapsed input
    for (const filter of ["all", "schedule", "routines"] as const) {
      const refFiltered =
        filter === "all"
          ? items
          : filter === "routines"
            ? items.filter((i) => i.kind === "routine")
            : items.filter((i) => i.kind !== "routine");
      const refGroups = days
        .map((day) => ({ day, list: dayEntries(collapseRoutines(refFiltered, [...days]), day) }))
        .filter((g) => g.list.length > 0);

      expect(agendaGroups(items, days, filter)).toEqual(refGroups);
      expect(agendaGroups(fastCollapsed, days, filter)).toEqual(refGroups);
    }

    // Verify cached shortDayLabel matches client shortDay across locales
    for (const locale of ["pt-BR", "en-US", "es"]) {
      for (const d of days.slice(0, 5)) {
        expect(shortDayLabel(locale, d)).toBe(shortDay(locale, d));
      }
    }
  });
});

describe("edge-picker buildEdgePath exact geometric parity with edgePath", () => {
  function recordPath(w: number, h: number, c: number, edge: number): string {
    const ops: string[] = [];
    const n = (x: number) => Math.round(x * 100) / 100;
    const p: EdgePathBuilder = {
      moveTo(x, y) {
        ops.push(`M${n(x)} ${n(y)}`);
      },
      cubicTo(x1, y1, x2, y2, x3, y3) {
        ops.push(`C${n(x1)} ${n(y1)} ${n(x2)} ${n(y2)} ${n(x3)} ${n(y3)}`);
      },
      lineTo(x, y) {
        ops.push(`L${n(x)} ${n(y)}`);
      },
      close() {
        ops.push("Z");
      },
    };
    buildEdgePath(p, w, h, c, edge);
    return ops.join("");
  }

  /** Expand H/V shorthand in SVG `edgePath` to L so coordinates compare 1:1. */
  function expandHv(svg: string): string {
    let x = 0;
    let y = 0;
    const out: string[] = [];
    const re = /([MCHVLZ])([^MCHVLZ]*)/g;
    for (const m of svg.matchAll(re)) {
      const cmd = m[1];
      const nums = (m[2] ?? "").trim().split(/\s+/).filter(Boolean).map(Number);
      if (cmd === "M") {
        x = nums[0] ?? 0;
        y = nums[1] ?? 0;
        out.push(`M${x} ${y}`);
      } else if (cmd === "C") {
        x = nums[4] ?? 0;
        y = nums[5] ?? 0;
        out.push(`C${nums[0]} ${nums[1]} ${nums[2]} ${nums[3]} ${x} ${y}`);
      } else if (cmd === "H") {
        x = nums[0] ?? 0;
        out.push(`L${x} ${y}`);
      } else if (cmd === "V") {
        y = nums[0] ?? 0;
        out.push(`L${x} ${y}`);
      } else if (cmd === "Z") {
        out.push("Z");
      }
    }
    return out.join("");
  }

  test("emits empty builder for sub-pixel dimensions and identical coordinates for open/pulling sizes", () => {
    expect(recordPath(0, 100, 300, 100)).toBe("");
    expect(recordPath(10, 0.2, 300, 100)).toBe("");
    for (const [w, h, c, edge] of [
      [OPEN_W, OPEN_H, 300, 100],
      [8, 30, 220, 80],
      [35, 110, 410.5, 96],
      [OPEN_W, 40, 150, 100],
    ] as const) {
      expect(recordPath(w, h, c, edge)).toBe(expandHv(edgePath(w, h, c, edge)));
    }
  });

  test("EdgePicker uses usePathValue and zero MakeFromSVGString calls", () => {
    const picker = src("features/chat/EdgePicker.tsx");
    expect(picker).toContain("usePathValue");
    expect(picker).toContain("buildEdgePath");
    expect(picker).not.toContain("MakeFromSVGString");
  });
});

describe("dashboards logic & decisionSearch cache parity and mutation safety", () => {
  test("formatWidgetNumber and barValueText stay identical across repeated calls and locales", () => {
    for (const locale of ["pt-BR", "en", "es"]) {
      for (const val of [0, 0.25, 4.256, 48, 186.44, 18420, 1250000]) {
        const expectedFull = new Intl.NumberFormat(locale, {
          maximumFractionDigits: Math.abs(val) < 10 ? 2 : Math.abs(val) < 1000 ? 1 : 0,
        }).format(val);
        expect(formatWidgetNumber(val, locale)).toBe(expectedFull);
      }
    }
    expect(barValueText(18420, "en", 30)).toBe("18.4K");
    expect(barValueText(18420, "en", 60)).toBe("18,420");
  });

  test("agentsMatching caches folded text and handles object mutation safely", () => {
    const list = [
      { id: "1", name: "Ana Júlia", role: "Produção" },
      { id: "2", name: "Carlos", role: null },
    ];
    expect(agentsMatching(list, "producao").map((a) => a.id)).toEqual(["1"]);
    const second = list[1];
    if (second) second.role = "Produção audiovisual";
    expect(agentsMatching(list, "audiovisual").map((a) => a.id)).toEqual(["2"]);
  });

  test("decisionSearch matches legacy matches() semantics across accents, proposals, and mutations", () => {
    const proposals = [
      { id: "p1", title: "Orçamento de Mídia" },
      { id: "p2", title: "Revisão Semanal" },
    ];
    const items: Pick<AppNotification, "latest" | "source">[] = [
      { latest: { title: "Publicação", text: "Post pronto", quote: null }, source: { proposalId: "p1" } },
      { latest: { title: null, text: "Ajustar arte", quote: "Corrigir título" }, source: {} },
      { latest: { title: "Aprovação", text: null, quote: null }, source: { proposalId: "p2" } },
    ];
    for (const q of ["", "   ", "orcamento", "TITULO", "publicacao", "revisao", "inexistente"]) {
      const fast = items.filter(decisionSearch(q, proposals));
      const legacy = items.filter(({ latest, source }) => {
        const title = source.proposalId ? proposals.find((p) => p.id === source.proposalId)?.title : null;
        return matches(q, latest.title, latest.text, latest.quote, title);
      });
      expect(fast).toEqual(legacy);
    }
    const target = items[1];
    if (target) target.latest.text = "Nova campanha";
    expect(items.filter(decisionSearch("campanha", proposals))).toEqual([items[1]]);
  });
});

describe("structural performance regressions stay locked in", () => {
  test("BoardDrag skips geometry rebuilds on idle and active scroll-only updates", () => {
    const drag = src("features/portal/BoardDrag.tsx");
    expect(drag).toContain("const geoDirty = useRef(false);");
    expect(drag).toContain("const scrollDirty = useRef(false);");
    expect(drag).toContain("const scrollList = useCallback(");
    expect(drag).toContain("if (draggingRef.current) flush();");
  });

  test("MarketplaceScreen memoizes marketplaceShown", () => {
    const screen = src("features/marketplace/MarketplaceScreen.tsx");
    expect(screen).toContain("useMemo(() => marketplaceShown(data, tab, query), [data, tab, query])");
  });

  test("DitherShape disposes SkPaths and WidgetView consolidates Bars/CompactBars into 1 Canvas", () => {
    const dither = src("features/dashboards/Dither.tsx");
    expect(dither).toContain("body?.dispose?.()");
    expect(dither).toContain("ownLine?.dispose?.()");
    const view = src("features/dashboards/WidgetView.tsx");
    const barsSection = view.slice(view.indexOf("function Bars("), view.indexOf("function CompactBars("));
    expect(barsSection.match(/<Canvas\b/g)).toHaveLength(1);
    const compactSection = view.slice(view.indexOf("function CompactBars("), view.indexOf("function LineBody("));
    expect(compactSection.match(/<Canvas\b/g)).toHaveLength(1);
  });

  test("PlanCalendar and CardEdit cache Intl formatters and memoize grid labels", () => {
    const planCal = src("features/portal/PlanCalendar.tsx");
    expect(planCal).toContain("const cellDateWords = useMemo(");
    expect(planCal).not.toMatch(/cells\.map\([\s\S]*new Intl\.DateTimeFormat/);
    const cardEdit = src("features/portal/CardEdit.tsx");
    expect(cardEdit).toContain("const dayLabels = useMemo(");
    expect(cardEdit).not.toMatch(/cells\.map\([\s\S]*new Intl\.DateTimeFormat/);
  });

  test("CardScreen isolates ChecklistInput and CommentComposer from memoized lists", () => {
    const card = src("features/portal/CardScreen.tsx");
    expect(card).toContain("const ChecklistItems = memo(");
    expect(card).toContain("const ChecklistInput = memo(");
    expect(card).toContain("const CommentComposer = memo(");
    expect(card).toContain("const CommentList = memo(");
    expect(card).toContain("useMemo(() => commentsNewestFirst(comments), [comments])");
  });

  test("TaskScreen isolates useNow(1000) and ToolCalls hoists TextEncoder and lazy detail thunk", () => {
    const task = src("features/task-manager/TaskScreen.tsx");
    const liveBody = task.slice(task.indexOf("function Live("), task.indexOf("function Ended("));
    expect(liveBody).not.toContain("useNow(");
    expect(task).toContain("function LiveStateHeader(");
    const tools = src("features/chat/ToolCalls.tsx");
    expect(tools).toContain("const UTF8 = new TextEncoder();");
    expect(tools).not.toContain("new TextEncoder().encode");
    expect(tools).toContain("hasLineDetail(t, l) ? () => lineDetail(t, l) : undefined");
  });

  test("BlockPipeline memoizes clientNameBySlug and pre-folded indexedPool", () => {
    const bp = src("features/blocks/BlockPipeline.tsx");
    expect(bp).toContain("const clientNameBySlug = useMemo(");
    expect(bp).toContain("const indexedPool = useMemo(");
  });

  test("ActivityScreen memoizes activitySections and hoists waiting approval maps", () => {
    const act = src("features/activity/ActivityScreen.tsx");
    expect(act).toContain("useMemo(() => activitySections(items, filter), [items, filter])");
    expect(act).toContain("indexWaitingApprovals(waitingApprovals)");
    expect(act).toContain("StandaloneDecisionView");
  });

  test("RoutineHorizon caches Intl formatters and memoizes lanes and futureOf", () => {
    const hz = src("features/routines/RoutineHorizon.tsx");
    expect(hz).toContain("const timeFmts = new Map<string, Intl.DateTimeFormat>();");
    expect(hz).toContain("const lanes = useMemo(() => horizonLanes(routines), [routines]);");
    expect(hz).toContain("const futureOf = useMemo(");
  });

  test("AgentSkillsScreen caches Intl.Collator and partitions in O(N)", () => {
    const sk = src("features/agents/AgentSkillsScreen.tsx");
    expect(sk).toContain("new Intl.Collator(lang)");
    expect(sk).not.toContain("localeCompare(");
    expect(sk).toContain("const on: AgentSkill[] = [];");
  });

  test("computer AgentScreen Watching drops useNow(1000) and LiveTrail isolates LiveDuration", () => {
    const agent = src("features/computer/AgentScreen.tsx");
    const watching = agent.slice(
      agent.indexOf("function Watching("),
      agent.indexOf("const styles = StyleSheet.create("),
    );
    expect(watching).not.toContain("useNow(");
    const trail = src("features/computer/LiveTrail.tsx");
    expect(trail).toContain("function LiveDuration(");
    expect(trail).toContain("const computed = useMemo(");
  });

  test("useLiveVoiceButton stabilizes object identity and ChatComposer isolates SendChecksBanner", () => {
    const voice = src("features/chat/useLiveVoiceButton.ts");
    expect(voice).toContain("return useMemo(() => ({ label, onPress }), [label, onPress]);");
    const chat = src("features/chat/ChatScreen.tsx");
    expect(chat).toContain("const SendChecksBanner = memo(");
    const composerFn = chat.slice(chat.indexOf("const ChatComposer = memo("), chat.indexOf("function ToLatest("));
    expect(composerFn).not.toContain("useSendChecks(");
    expect(composerFn).not.toContain("setTyped(");
  });

  test("UsageDays hoists Skia.Color and disposes SkPaint in finally", () => {
    const parts = src("features/usage/parts.tsx");
    const usageDays = parts.slice(parts.indexOf("export function UsageDays("));
    expect(usageDays).toContain("finally {");
    expect(usageDays).toContain("paint.dispose?.();");
    expect(usageDays).not.toMatch(/for \(let y = top[\s\S]*Skia\.Color/);
  });
});
