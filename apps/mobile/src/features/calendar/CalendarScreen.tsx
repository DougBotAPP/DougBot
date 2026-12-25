import type { AgendaTask, CalendarProposal, Organization } from "@dougbot/client";
import { useAgendaDay } from "@dougbot/client";
import {
  AGENDA_STEP,
  type AgendaBlock,
  type AgendaDay,
  agendaDay,
  atMinutes,
  dayEnd,
  freeMinutes,
  freeSpans,
  placeFrom,
  shortLength,
  type TeamRow,
  teamRows,
  undatedTasks,
} from "@dougbot/client/lib/agenda";
import { dayWords } from "@dougbot/client/lib/agenda-words";
import { mayAsk } from "@dougbot/client/lib/audience";
import { addDays, type DayEntry, shortDay } from "@dougbot/client/lib/calendar";
import { formatTime, toYmd, upperFirst } from "@dougbot/client/lib/format";
import { can } from "@dougbot/client/lib/permissions";
import { useHeaderHeight } from "expo-router/react-navigation";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Platform, RefreshControl, Text as RNText, StyleSheet, View } from "react-native";
import Animated from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { DB_FONTES } from "@/brand/tokens";
import { useOrg } from "@/providers/org";
import { Button, PAGE_X, SCREEN_X, SectionHeader, Segmented, SkeletonList, Text, useToast } from "@/ui";
import { FadingHeaderTitle, useCoverScroll, useScrollFade } from "@/ui/cover";
import { router } from "@/ui/navigation";
import { useColors, useDirectory, useNow, usePullRefresh } from "../shared/hooks";
import { FocusLive, PushedHeader } from "../shared/parts";
import { RetryLine, TeamSkyEmpty } from "../shared/TeamSkyEmpty";
import { EventRow, GapRow, MateRow, NowRow, ProposalRow, TaskRow } from "./AgendaRows";
import { AgendaWrite } from "./AgendaWrite";
import { agendaFilterWords, agendaGroups, dayName } from "./agenda";
import { CalendarRow } from "./CalendarRow";
import { useAgenda } from "./hooks";
import { TaskSheet } from "./TaskSheet";

/** Scroll (from rest) by which the large title has faded out under the bar (`PushedLargeTitle` parity). */
const TITLE_GONE = 40;
/** The bar's title fades in over this stretch, as the large title leaves. */
const BAR_TITLE_FROM = 28;
const BAR_TITLE_TO = 48;

const WEEK_DAYS = 7;
const TEAM_SHOWN = 4;

type View3 = "today" | "week" | "calendar";
/** The workspace's calendar: what people committed to, or what routines will run. */
type AgendaTab = "schedule" | "routines";

type Row =
  | { type: "head"; key: string; title: string; count?: number; action?: { label: string; onPress: () => void } }
  | { type: "proposal"; key: string; proposal: CalendarProposal }
  | { type: "now"; key: string }
  | { type: "event"; key: string; block: AgendaBlock; ymd: string }
  | { type: "task"; key: string; task: AgendaTask; time?: string; done?: boolean; ymd: string | null }
  | { type: "gap"; key: string; time: string; text: string }
  | { type: "mate"; key: string; row: TeamRow; divider: boolean }
  | { type: "note"; key: string; text: string; action?: { label: string; onPress: () => void } }
  | { type: "filter"; key: string }
  | { type: "entry"; key: string; entry: DayEntry; divider: boolean };

/**
 * Agenda (docs/adr/doug-0222-agenda.md), the web's on the phone: the person's day as one list, with a line to write a
 * task as it is said, what to do now, and what agents have of theirs. "Calendário" keeps the workspace's own (what
 * people committed to and what routines will run), the next 14 days.
 */
export function CalendarScreen() {
  const { org } = useOrg();
  return org ? <MyAgenda org={org} /> : null;
}

function MyAgenda({ org }: { org: Organization }) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const c = useColors();
  const toast = useToast();
  const dir = useDirectory();
  const insets = useSafeAreaInsets();
  const headerHeight = useHeaderHeight();
  const { y, onScroll } = useCoverScroll(Platform.OS === "ios" ? headerHeight : 0);
  const titleFade = useScrollFade(y, 0, TITLE_GONE);
  const now = new Date(useNow(30_000));

  const [view, setView] = useState<View3>("today");
  const [tab, setTab] = useState<AgendaTab>("schedule");
  const [open, setOpen] = useState<string | null>(null);
  const [showUndated, setShowUndated] = useState(false);
  const [allTeam, setAllTeam] = useState(false);

  const mayPost = can(org, "post");
  const agents = dir.agents.filter((a) => mayAsk(org, a)).map((a) => ({ id: a.id, name: a.name, handle: a.handle }));
  const mine = useAgendaDay({
    orgId: org.id,
    now,
    t,
    locale: lang,
    say: (title, tone, undo) =>
      toast({
        title,
        lines: 2,
        ...(tone === "error" ? { icon: "x" as const } : {}),
        ...(undo ? { action: { label: t("agenda.undo"), onPress: () => void undo() } } : {}),
      }),
    nameOf: (id) => dir.nameOf({ type: "agent", id }),
    onChange: () => setOpen(null),
  });
  const calendar = useAgenda();
  const read = view === "calendar" ? calendar.query : mine.read;
  const pull = usePullRefresh(() => read.refetch());

  const clockOn = (ymd: string, m: number) => formatTime(lang, atMinutes(ymd, m).toISOString());
  const blockRow = (b: AgendaBlock, ymd: string): Row[] =>
    b.event
      ? [{ type: "event", key: `e:${ymd}:${b.id}`, block: b, ymd }]
      : b.task
        ? [
            {
              type: "task",
              key: `t:${b.id}`,
              task: b.task,
              time: clockOn(ymd, b.start),
              ymd,
              ...(b.done ? { done: true } : {}),
            },
          ]
        : [];
  const allDayRow = (day: AgendaDay): Row[] =>
    day.allDay.length > 0
      ? [
          {
            type: "note",
            key: `all:${day.ymd}`,
            text: `${t("agenda.day.allDay")}: ${day.allDay.map((e) => e.title).join(", ")}`,
          },
        ]
      : [];

  const todayRows = (): Row[] => {
    const { data, day, what, today, nowMinutes, clock } = mine;
    const current = what.kind === "running" ? what.block : null;
    const end = dayEnd(day, nowMinutes);
    const ahead = [
      ...day.blocks
        .filter((b) => b !== current && b.end > nowMinutes)
        .map((b) => ({ at: b.start, rows: blockRow(b, today) })),
      ...freeSpans(day.blocks, placeFrom(what, nowMinutes), end).map(([a, b]) => ({
        at: a,
        rows: [
          {
            type: "gap",
            key: `gap:${b}`,
            time: clock(a),
            text: b === end ? t("agenda.day.freeRest") : t("agenda.day.free", { length: shortLength(b - a) }),
          } satisfies Row,
        ],
      })),
    ].sort((a, b) => a.at - b.at);
    const loose = day.loose.filter((x) => what.kind !== "task" || x.id !== what.task.id);
    const undated = undatedTasks(data);
    const team = teamRows(
      data.team,
      agents.map((a) => a.id),
    );
    const nothing = data.events.length + data.tasks.length + data.done.length === 0;
    return [
      ...data.proposals.map((proposal): Row => ({ type: "proposal", key: proposal.id, proposal })),
      ...allDayRow(day),
      ...day.blocks.filter((b) => b !== current && b.end <= nowMinutes).flatMap((b) => blockRow(b, today)),
      { type: "now", key: "now" },
      ...ahead.flatMap((x) => x.rows),
      ...(nothing && mayPost ? [{ type: "note", key: "empty", text: t("agenda.empty.write") } satisfies Row] : []),
      ...(loose.length > 0
        ? [
            {
              type: "head",
              key: "h:loose",
              title: t("agenda.side.loose"),
              count: loose.length,
              ...(mayPost ? { action: { label: t("agenda.side.fit"), onPress: mine.fit } } : {}),
            } satisfies Row,
            ...loose.map((task): Row => ({ type: "task", key: `t:${task.id}`, task, ymd: today })),
          ]
        : []),
      ...(undated.length > 0
        ? [
            {
              type: "head",
              key: "h:undated",
              title: t("agenda.side.undated"),
              count: undated.length,
              action: {
                label: t(showUndated ? "agenda.side.hide" : "agenda.side.show"),
                onPress: () => setShowUndated((v) => !v),
              },
            } satisfies Row,
            ...(showUndated
              ? undated.map((task): Row => ({ type: "task", key: `t:${task.id}`, task, ymd: null }))
              : []),
          ]
        : []),
      ...(team.length > 0
        ? [
            {
              type: "head",
              key: "h:team",
              title: t("agenda.side.team"),
              ...(team.length > TEAM_SHOWN && !allTeam
                ? { action: { label: t("agenda.side.all"), onPress: () => setAllTeam(true) } }
                : {}),
            } satisfies Row,
            ...team
              .slice(0, allTeam ? undefined : TEAM_SHOWN)
              .map((row, i): Row => ({ type: "mate", key: `a:${row.agentId}`, row, divider: i > 0 })),
          ]
        : []),
      ...(data.calendar.connected
        ? []
        : [
            {
              type: "note",
              key: "connect",
              text: t("agenda.empty.calendar"),
              action: { label: t("agenda.empty.connect"), onPress: () => router.push("/connectors") },
            } satisfies Row,
          ]),
    ];
  };

  const weekRows = (): Row[] =>
    Array.from({ length: WEEK_DAYS }, (_, i) => agendaDay(mine.data, toYmd(addDays(now, i)), now)).flatMap((day) => {
      const free = Math.floor(freeMinutes(day, now) / AGENDA_STEP) * AGENDA_STEP;
      const load = free > 0 ? t("agenda.week.free", { length: shortLength(free) }) : t("agenda.week.full");
      return [
        { type: "head", key: `h:${day.ymd}`, title: `${dayWords(lang, day.ymd, now)} · ${load}` } satisfies Row,
        ...allDayRow(day),
        ...day.blocks.filter((b) => !b.done).flatMap((b) => blockRow(b, day.ymd)),
        ...day.loose.map((task): Row => ({ type: "task", key: `t:${task.id}`, task, time: "", ymd: day.ymd })),
      ];
    });

  const calendarRows = (): Row[] => {
    const words = { today: t("mobile.vidro.agenda.today"), tomorrow: t("mobile.vidro.agenda.tomorrow") };
    const groups = agendaGroups(calendar.items, calendar.days, tab);
    return [
      { type: "filter", key: "filter" },
      ...groups.flatMap(({ day, list }): Row[] => [
        {
          type: "head",
          key: `day:${day.toISOString()}`,
          title: dayName(day, calendar.today, words, shortDay(lang, day)),
        },
        ...list.map(
          (entry, i): Row => ({
            type: "entry",
            key: `${day.toISOString()}:${entry.key}`,
            entry,
            divider: i > 0,
          }),
        ),
      ]),
    ];
  };

  const loading = read.isLoading;
  const errored = read.isError && !read.data;
  const rows = loading || errored ? [] : view === "today" ? todayRows() : view === "week" ? weekRows() : calendarRows();
  const filterWords = agendaFilterWords(lang);
  const tomorrow = toYmd(addDays(now, 1));

  const renderItem = ({ item }: { item: Row }) => {
    switch (item.type) {
      case "head":
        return (
          <SectionHeader
            title={item.title}
            {...(item.count ? { count: item.count } : {})}
            action={item.action ? { ...item.action, chevron: false } : null}
          />
        );
      case "proposal":
        return <ProposalRow proposal={item.proposal} />;
      case "now":
        return (
          <NowRow
            what={mine.what}
            now={now}
            clock={mine.clock}
            onFinish={mayPost ? (task) => mine.finish(task, true) : undefined}
            onLater={mine.later}
            onOpen={setOpen}
          />
        );
      case "event":
        return (
          <EventRow
            block={item.block}
            time={clockOn(item.ymd, item.block.start)}
            until={clockOn(item.ymd, item.block.end)}
            now={now}
          />
        );
      case "task":
        return (
          <TaskRow
            task={item.task}
            {...(item.time !== undefined ? { time: item.time } : {})}
            now={now}
            done={item.done ?? false}
            onOpen={item.done ? undefined : () => setOpen(item.task.id)}
            onFinish={mayPost ? (done) => mine.finish(item.task, done) : undefined}
            onTomorrow={mayPost && item.ymd !== tomorrow ? () => mine.place(item.task, tomorrow, null) : undefined}
          />
        );
      case "gap":
        return <GapRow time={item.time} text={item.text} />;
      case "mate":
        return <MateRow row={item.row} divider={item.divider} />;
      case "note":
        return (
          <View style={styles.note}>
            <Text variant="footnote" tone="muted">
              {item.text}
            </Text>
            {item.action ? (
              <View style={styles.noteAct}>
                <Button variant="secondary" size="sm" label={item.action.label} onPress={item.action.onPress} />
              </View>
            ) : null}
          </View>
        );
      case "filter":
        return (
          <View style={styles.segWrap}>
            <Segmented
              wide
              value={tab}
              onChange={(k) => setTab(k === "routines" ? "routines" : "schedule")}
              items={[
                { key: "schedule", label: filterWords.schedule },
                { key: "routines", label: filterWords.routines },
              ]}
            />
          </View>
        );
      case "entry":
        return <CalendarRow entry={item.entry} divider={item.divider} />;
    }
  };

  const { what, day } = mine;
  const headline =
    view === "calendar"
      ? t("mobile.homeTools.calendar")
      : view === "week"
        ? t("agenda.head.week")
        : !mine.read.data
          ? t("mobile.homeTools.calendar")
          : what.kind === "running"
            ? t("agenda.head.busy", { time: mine.clock(what.block.end) })
            : what.next
              ? t("agenda.head.free", {
                  length: shortLength(what.next.start - mine.nowMinutes),
                  time: mine.clock(what.next.start),
                }).replace(/<\/?0>/g, "")
              : t(day.blocks.length > 0 || day.loose.length > 0 ? "agenda.head.rest" : "agenda.head.empty");
  const date = upperFirst(
    new Intl.DateTimeFormat(lang, { weekday: "long", day: "numeric", month: "long" }).format(now),
    lang,
  );
  const empty = loading ? (
    <SkeletonList rows={4} />
  ) : errored ? (
    <RetryLine onRetry={() => void read.refetch()} />
  ) : undefined;

  return (
    <View style={[styles.screen, { backgroundColor: c.bg }]}>
      <PushedHeader
        title={
          <FadingHeaderTitle y={y} from={BAR_TITLE_FROM} to={BAR_TITLE_TO} text={t("mobile.homeTools.calendar")} />
        }
        solid={false}
      />
      <FocusLive>
        <Animated.FlatList
          data={rows}
          keyExtractor={(item) => item.key}
          renderItem={renderItem}
          ListHeaderComponent={
            <>
              <Animated.View style={[styles.head, titleFade]}>
                <RNText accessibilityRole="header" style={[styles.title, { color: c.ink }]}>
                  {headline}
                </RNText>
                <Text variant="footnote" tone="muted">
                  {[date, view === "calendar" ? "" : mine.count].filter(Boolean).join(", ")}
                </Text>
              </Animated.View>
              <View style={styles.segWrap}>
                <Segmented
                  wide
                  value={view}
                  onChange={(k) => setView(k as View3)}
                  items={(["today", "week", "calendar"] as const).map((key) => ({
                    key,
                    label: t(`agenda.views.${key}`),
                  }))}
                />
              </View>
              {mayPost && view !== "calendar" ? (
                <AgendaWrite now={now} today={day} agents={agents} fits={mine.fits} onAdd={mine.add} />
              ) : null}
            </>
          }
          ListEmptyComponent={empty}
          ListFooterComponent={
            view === "calendar" && !loading && !errored && rows.length === 1 ? (
              <TeamSkyEmpty
                title={tab === "schedule" ? filterWords.emptyScheduleTitle : filterWords.emptyRoutinesTitle}
                text={tab === "schedule" ? filterWords.emptyScheduleText : filterWords.emptyRoutinesText}
              />
            ) : undefined
          }
          onScroll={onScroll}
          scrollEventThrottle={16}
          contentInsetAdjustmentBehavior="automatic"
          automaticallyAdjustKeyboardInsets
          refreshControl={<RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} />}
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          initialNumToRender={12}
          maxToRenderPerBatch={12}
          windowSize={5}
          removeClippedSubviews={Platform.OS === "android"}
          contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
        />
      </FocusLive>
      <TaskSheet
        task={mine.data.tasks.find((x) => x.id === open) ?? null}
        now={now}
        day={mine}
        agents={agents}
        mayPost={mayPost}
        onClose={() => setOpen(null)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  head: { paddingHorizontal: PAGE_X, paddingTop: 2, paddingBottom: 12, gap: 4 },
  title: { fontFamily: DB_FONTES.titulo800, fontSize: 22, lineHeight: 28, letterSpacing: -0.66 },
  segWrap: { paddingHorizontal: SCREEN_X, paddingBottom: 12 },
  note: { paddingHorizontal: PAGE_X, paddingVertical: 12, gap: 8 },
  noteAct: { flexDirection: "row" },
});
