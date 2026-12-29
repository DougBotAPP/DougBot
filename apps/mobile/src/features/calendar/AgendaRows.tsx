import type { AgendaTask, CalendarProposal } from "@dougbot/client";
import { useCalendarAction, useMeetingLink } from "@dougbot/client";
import type { AgendaBlock, AgendaNow, TeamRow } from "@dougbot/client/lib/agenda";
import { placeLink } from "@dougbot/client/lib/agenda";
import { slotText } from "@dougbot/client/lib/calendar";
import { joinNames, uses12h } from "@dougbot/client/lib/format";
import { memo, type ReactNode, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, View } from "react-native";
import { openLink } from "@/lib/open-link";
import {
  Button,
  CARD_PAD,
  Card,
  Icon,
  LIST_AVATAR,
  ListRow,
  PAGE_X,
  SCREEN_X,
  SwipeRow,
  Text,
  TOUCH,
  useToast,
} from "@/ui";
import { router } from "@/ui/navigation";
import { Face } from "../shared/Face";
import { useColors, useDirectory, useOrgId } from "../shared/hooks";
import { eventFacts, taskFacts } from "./words";

/** The hour's column: "16:30", or "10:30 AM" where the clock has twelve hours. */
const HOUR = 44;
const HOUR_12 = 64;
const CHECK = 24;
const CHECK_SLOP = (TOUCH - CHECK) / 2;

/** One line of the day: its hour (none in a list with no times) and what is there. */
const Line = memo(function Line({ time, children, quiet }: { time?: string; children: ReactNode; quiet?: boolean }) {
  const { i18n } = useTranslation();
  const c = useColors();
  const hourWidth = uses12h(i18n.language) ? HOUR_12 : HOUR;
  return (
    <View style={[styles.line, { backgroundColor: c.bg }]}>
      {time !== undefined ? (
        <Text variant="footnote" tone={quiet ? "faint" : "muted"} style={[styles.hour, { width: hourWidth }]}>
          {time}
        </Text>
      ) : null}
      {children}
    </View>
  );
});

/** A task: its round mark, its name and its facts. Swiped right it is done, left it goes to tomorrow. */
export const TaskRow = memo(function TaskRow({
  task,
  time,
  now,
  done = false,
  onOpen,
  onFinish,
  onTomorrow,
}: {
  task: AgendaTask;
  time?: string;
  now: Date;
  done?: boolean;
  onOpen: (() => void) | undefined;
  /** Not there for who may only read. */
  onFinish: ((done: boolean) => void) | undefined;
  onTomorrow: (() => void) | undefined;
}) {
  const { t, i18n } = useTranslation();
  const c = useColors();
  const facts = useMemo(() => taskFacts(t, i18n.language, task, now), [t, i18n.language, task, now]);
  const leftAction = useMemo(
    () =>
      !done && onFinish
        ? {
            label: t("agenda.day.done"),
            icon: "check" as const,
            color: c.green,
            ink: c.greenInk,
            onAction: () => onFinish(true),
          }
        : undefined,
    [done, onFinish, t, c.green, c.greenInk],
  );
  const rightAction = useMemo(
    () =>
      !done && onFinish && onTomorrow
        ? {
            label: t("agenda.task.tomorrow"),
            icon: "calendar" as const,
            color: c.raised2,
            ink: c.ink,
            onAction: onTomorrow,
          }
        : undefined,
    [done, onFinish, onTomorrow, t, c.raised2, c.ink],
  );
  const row = (
    <Line {...(time !== undefined ? { time } : {})} quiet={done}>
      <Pressable
        onPress={() => onFinish?.(!done)}
        disabled={!onFinish}
        hitSlop={CHECK_SLOP}
        accessibilityRole="checkbox"
        accessibilityState={{ checked: done, disabled: !onFinish }}
        accessibilityLabel={t(done ? "agenda.day.uncheck" : "agenda.day.check", { title: task.title })}
        style={[
          styles.check,
          done ? { backgroundColor: c.green, borderColor: c.green } : { borderColor: c.faint, backgroundColor: c.bg },
        ]}
      >
        {done ? <Icon name="check" size={14} color={c.greenInk} /> : null}
      </Pressable>
      <Pressable
        onPress={onOpen}
        disabled={!onOpen}
        style={styles.text}
        accessibilityRole="button"
        accessibilityLabel={[task.title, facts.late, facts.rest].filter(Boolean).join(", ")}
        accessibilityActions={[
          ...(onFinish ? [{ name: "done", label: t("agenda.day.done") }] : []),
          ...(onTomorrow ? [{ name: "tomorrow", label: t("agenda.task.tomorrow") }] : []),
        ]}
        onAccessibilityAction={(e) => (e.nativeEvent.actionName === "done" ? onFinish?.(true) : onTomorrow?.())}
      >
        <Text variant="body" tone={done ? "faint" : "ink"} style={done ? styles.over : undefined}>
          {task.title}
        </Text>
        {done ? null : <Facts late={facts.late} rest={facts.rest} />}
      </Pressable>
    </Line>
  );
  if (!leftAction) return row;
  return (
    <SwipeRow left={leftAction} right={rightAction}>
      {row}
    </SwipeRow>
  );
});

const Facts = memo(function Facts({ late, rest }: { late: string; rest: string }) {
  const c = useColors();
  return (
    <Text variant="footnote" tone="muted">
      {late ? (
        <Text variant="footnote" style={{ color: c.amberInk }}>
          {rest ? `${late} · ` : late}
        </Text>
      ) : null}
      {rest}
    </Text>
  );
});

/** A meeting on the day, with "Entrar" from an hour before its call. */
export const EventRow = memo(function EventRow({
  block,
  time,
  until,
  now,
}: {
  block: AgendaBlock;
  time: string;
  until: string;
  now: Date;
}) {
  const { t } = useTranslation();
  const c = useColors();
  const { event } = block;
  if (!event) return null;
  const over = new Date(event.end).getTime() <= now.getTime();
  return (
    <Line time={time} quiet={over}>
      <View style={[styles.bar, { backgroundColor: over ? c.line : c.muted }]} />
      <View style={styles.text}>
        <Text variant="body" tone={over ? "faint" : "ink"}>
          {event.title}
        </Text>
        {over ? null : (
          <Text variant="footnote" tone="muted">
            {eventFacts(t, event, until)}
          </Text>
        )}
      </View>
      <Join block={block} now={now} />
    </Line>
  );
});

const JOIN_BEFORE_MS = 60 * 60_000;

const Join = memo(function Join({ block, now, primary = false }: { block: AgendaBlock; now: Date; primary?: boolean }) {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const { event } = block;
  const near =
    event !== undefined &&
    new Date(event.start).getTime() - JOIN_BEFORE_MS <= now.getTime() &&
    new Date(event.end).getTime() > now.getTime();
  const written = placeLink(event?.location ?? null);
  const asked = useMeetingLink(orgId, near && !written && event.call ? event.id : null);
  const url = near ? (written ?? asked) : null;
  if (!url) return null;
  return (
    <Button
      variant={primary ? "primary" : "secondary"}
      size={primary ? "md" : "sm"}
      label={t("agenda.day.join")}
      hint={block.title}
      onPress={() => openLink(url)}
    />
  );
});

/** Free time, said quietly where it is. */
export const GapRow = memo(function GapRow({ time, text }: { time: string; text: string }) {
  return (
    <Line time={time} quiet>
      <Text variant="footnote" tone="faint" style={styles.gap}>
        {text}
      </Text>
    </Line>
  );
});

/** What to do now: the meeting going on, the task that fits before the next one, or the free time. */
export const NowRow = memo(function NowRow({
  what,
  now,
  clock,
  onFinish,
  onLater,
  onOpen,
}: {
  what: AgendaNow;
  now: Date;
  clock: (minutes: number) => string;
  onFinish: ((task: AgendaTask) => void) | undefined;
  onLater: (id: string) => void;
  onOpen: (id: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const event = what.kind === "running" ? what.block.event : undefined;
  const task = what.kind === "task" ? what.task : what.kind === "running" ? what.block.task : undefined;
  const next = what.kind === "free" ? what.next : null;
  const until = what.kind === "running" ? clock(what.block.end) : undefined;
  const facts = useMemo(
    () => (task ? taskFacts(t, i18n.language, task, now, until) : null),
    [t, i18n.language, task, now, until],
  );
  return (
    <View style={styles.now}>
      <Card>
        <View style={styles.nowIn}>
          <Text variant="eyebrow">{t("agenda.day.now")}</Text>
          <Text variant="title2" accessibilityRole="header">
            {event?.title ??
              task?.title ??
              t(what.kind === "free" && what.waiting ? "agenda.day.nothingShort" : "agenda.day.nothing")}
          </Text>
          {event && until ? (
            <Text variant="footnote" tone="muted">
              {eventFacts(t, event, until)}
            </Text>
          ) : facts ? (
            <Facts late={facts.late} rest={facts.rest} />
          ) : (
            <Text variant="footnote" tone="muted">
              {next ? t("agenda.day.next", { title: next.title, time: clock(next.start) }) : t("agenda.head.rest")}
            </Text>
          )}
          {event && what.kind === "running" ? (
            <View style={styles.acts}>
              <Join block={what.block} now={now} primary />
            </View>
          ) : null}
          {task && onFinish ? (
            <View style={styles.acts}>
              <Button variant="primary" label={t("agenda.day.done")} onPress={() => onFinish(task)} />
              <Button variant="secondary" label={t("agenda.day.later")} onPress={() => onLater(task.id)} />
              <Button variant="secondary" label={t("agenda.day.pass")} onPress={() => onOpen(task.id)} />
            </View>
          ) : null}
        </View>
      </Card>
    </View>
  );
});

/** An agent and what of the person's it has. */
export const MateRow = memo(function MateRow({ row, divider }: { row: TeamRow; divider: boolean }) {
  const { t } = useTranslation();
  const dir = useDirectory();
  const who = useMemo(() => ({ type: "agent" as const, id: row.agentId }), [row.agentId]);
  const { item } = row;
  const state = item?.state === "running" ? null : t(`agenda.side.${item ? (item.state ?? "queued") : "free"}`);
  const open = useMemo(() => (item ? () => router.push(`/issues/${item.id}`) : undefined), [item]);
  return (
    <ListRow
      leading={<Face who={who} size={LIST_AVATAR - 8} live={false} />}
      title={dir.nameOf(who)}
      sub={[
        item?.title,
        item?.state === "review" ? null : state,
        row.more > 0 ? t("agenda.side.more", { count: row.more }) : null,
      ]
        .filter(Boolean)
        .join(" · ")}
      divider={divider}
      {...(!open
        ? {}
        : item?.state === "review"
          ? { action: <Button variant="primary" size="sm" label={t("agenda.side.review")} onPress={open} /> }
          : { onPress: open, accessibilityRole: "button" as const })}
    />
  );
});

/** An event an agent proposed: confirming makes it and invites the people. */
export const ProposalRow = memo(function ProposalRow({ proposal }: { proposal: CalendarProposal }) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const dir = useDirectory();
  const action = useCalendarAction(useOrgId());
  const when = useMemo(
    () => slotText(i18n.language, proposal.start, proposal.end),
    [i18n.language, proposal.start, proposal.end],
  );
  const people = useMemo(
    () => joinNames(proposal.participants.map(dir.nameOf), t),
    [proposal.participants, dir.nameOf, t],
  );
  return (
    <View style={styles.now}>
      <Card>
        <View style={styles.nowIn}>
          <Text variant="eyebrow">
            {[t("calendar.proposal"), dir.nameOf({ type: "agent", id: proposal.agentId })].join(" · ")}
          </Text>
          <Text variant="title2">{proposal.title}</Text>
          <Text variant="footnote" tone="muted">
            {[t("calendar.proposalDetail", { when, people }), proposal.note].filter(Boolean).join(" · ")}
          </Text>
          <View style={styles.acts}>
            <Button
              variant="primary"
              label={t("calendar.confirm")}
              disabled={action.isPending}
              loading={action.isPending && action.variables?.type === "confirm"}
              onPress={() =>
                action.mutate(
                  { type: "confirm", id: proposal.id },
                  { onSuccess: () => toast({ title: t("calendar.confirmed") }) },
                )
              }
            />
            <Button
              variant="secondary"
              label={t("calendar.otherTime")}
              disabled={action.isPending}
              loading={action.isPending && action.variables?.type === "dismiss"}
              onPress={() => action.mutate({ type: "dismiss", id: proposal.id })}
            />
          </View>
        </View>
      </Card>
    </View>
  );
});

const styles = StyleSheet.create({
  line: { flexDirection: "row", alignItems: "flex-start", gap: 12, paddingHorizontal: PAGE_X, paddingVertical: 12 },
  hour: { fontVariant: ["tabular-nums"], paddingTop: 2 },
  check: {
    width: CHECK,
    height: CHECK,
    borderRadius: CHECK / 2,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  // As wide as the mark, so names line up down the day.
  bar: { width: 4, alignSelf: "stretch", borderRadius: 2, marginHorizontal: (CHECK - 4) / 2 },
  text: { flex: 1, gap: 2 },
  // On the hour's own line.
  gap: { flex: 1, paddingTop: 2 },
  over: { textDecorationLine: "line-through" },
  now: { paddingHorizontal: SCREEN_X, paddingVertical: 8 },
  nowIn: { padding: CARD_PAD, gap: 4 },
  acts: { flexDirection: "row", flexWrap: "wrap", gap: 8, paddingTop: 8 },
});
