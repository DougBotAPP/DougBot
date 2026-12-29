import type { TFunction } from "i18next";
import { useState } from "react";
import {
  agendaDay,
  agendaMove,
  agendaNow,
  agendaRange,
  atMinutes,
  clashAt,
  dayEnd,
  firstFit,
  fitTasks,
  freeSpans,
  minutesOf,
  placeFrom,
  planOf,
  TASK_MINUTES,
  taskMinutes,
} from "../lib/agenda";
import { type PhraseContext, type PhraseMark, phraseAt, phraseKey, readPhrase } from "../lib/agenda-phrase";
import { whenWords } from "../lib/agenda-words";
import { agendaAnchor, calendarConflict, slotClock } from "../lib/calendar-conflict";
import { errorText } from "../lib/errors";
import { formatTime, toYmd } from "../lib/format";
import { browserTimezone } from "../lib/routines";
import { useAgenda, useAgendaActions } from "./agenda-queries";
import type { Agenda, AgendaMove, AgendaTask, AgendaTaskInput } from "./types";

const EMPTY: Agenda = {
  events: [],
  tasks: [],
  done: [],
  team: [],
  proposals: [],
  calendar: { connected: true, syncing: false },
};

/** Says what happened; `undo` puts it back ("Desfazer"). */
export type AgendaSay = (text: string, tone: "success" | "info" | "error", undo?: () => Promise<unknown>) => void;

/**
 * The person's day and all that can be done to it (docs/adr/doug-0222-agenda.md), the same on the web and the phone:
 * each screen draws it and gives the way it says things. Every change shows at once and has its way back.
 */
export function useAgendaDay({
  orgId,
  now,
  t,
  locale,
  say,
  nameOf,
  onChange,
}: {
  orgId: string;
  now: Date;
  t: TFunction;
  locale: string;
  say: AgendaSay;
  /** An agent's name. */
  nameOf: (agentId: string) => string;
  /** Before any change (what was open for a task closes). */
  onChange?: () => void;
}) {
  const read = useAgenda(orgId, now);
  const act = useAgendaActions(orgId);
  const [skipped, setSkipped] = useState<ReadonlySet<string>>(() => new Set());
  const today = toYmd(now);
  const nowMinutes = minutesOf(now);
  const data = read.data ?? EMPTY;
  const day = agendaDay(data, today, now);
  const what = agendaNow(day, nowMinutes, skipped);
  const from = placeFrom(what, nowMinutes);
  const end = dayEnd(day, nowMinutes);
  const clock = (minutes: number) => formatTime(locale, atMinutes(today, minutes).toISOString());

  /** A change that failed says so itself (the query client's). */
  const said = (run: Promise<unknown>, text: string, undo: () => Promise<unknown>) =>
    void run.then(
      () => say(text, "success", () => undo().catch(() => {})),
      () => {},
    );
  const move = (moves: AgendaMove[], text: string) => {
    const before = moves.flatMap((m) => {
      const task = data.tasks.find((x) => x.id === m.issueId);
      return task ? [planOf(task)] : [];
    });
    onChange?.();
    said(act.plan(moves), text, () => act.plan(before));
  };
  const finish = (task: AgendaTask, done: boolean) => {
    onChange?.();
    if (!done) return void act.finish({ task, done }).catch(() => {});
    said(act.finish({ task, done }), t("agenda.said.done", { title: task.title }), () =>
      act.finish({ task, done: false }),
    );
  };
  const place = (task: AgendaTask, ymd: string, minutes: number | null) =>
    move(
      [agendaMove(task, ymd, minutes)],
      minutes !== null && ymd === today
        ? t("agenda.said.atTime", { title: task.title, time: clock(minutes) })
        : ymd === today && task.at && task.day === today
          ? t("agenda.said.noTime")
          : t("agenda.said.on", { title: task.title, day: whenWords(t, locale, ymd, minutes, now) }),
    );
  const give = async (task: AgendaTask, agentId: string) => {
    const name = nameOf(agentId);
    onChange?.();
    try {
      await act.give({ task, agentId });
      say(t("agenda.said.started", { name, title: task.title }), "success", () => act.takeBack(task).catch(() => {}));
    } catch (e) {
      say(t("agenda.said.notStarted", { name, why: errorText(t, e) }), "error");
    }
  };
  /** The next hole after this one, else out of the way until something changes. */
  const later = (id: string) => {
    const task = data.tasks.find((x) => x.id === id);
    if (!task) return;
    const rest = day.blocks.filter((b) => b.id !== id);
    const at = firstFit(rest, taskMinutes(task), Math.max(from, nowMinutes + taskMinutes(task)), end);
    if (at !== null) return move([agendaMove(task, today, at)], t("agenda.said.laterAt", { time: clock(at) }));
    const skip = (on: boolean) =>
      setSkipped((was) => {
        const next = new Set(was);
        if (on) next.add(id);
        else next.delete(id);
        return next;
      });
    onChange?.();
    skip(true);
    // One with a time now leaves it, so the day goes on without it.
    said(task.at ? act.plan([agendaMove(task, today, null)]) : Promise.resolve(), t("agenda.said.later"), async () => {
      skip(false);
      if (task.at) await act.plan([planOf(task)]);
    });
  };
  const fit = () => {
    const waiting = day.loose.filter((x) => what.kind !== "task" || x.id !== what.task.id);
    const moves = fitTasks(day, waiting, from, end);
    if (moves.length === 0) return say(t("agenda.said.noRoom"), "info");
    move(moves, t("agenda.said.fitted", { count: moves.length }));
  };
  const add = async (input: AgendaTaskInput, agentId: string | null) => {
    try {
      const made = await act.create(input);
      if (agentId) {
        // Read again for the whole task: an agent takes it at once.
        const task = (await read.refetch()).data?.tasks.find((x) => x.id === made.id);
        if (task) await give(task, agentId);
        return true;
      }
      const at = input.at ? minutesOf(new Date(input.at)) : null;
      say(
        t("agenda.said.added", {
          title: input.title,
          when: input.day ? whenWords(t, locale, input.day, at, now) : t("agenda.write.noDay"),
        }),
        "success",
        () => act.remove(made.id).catch(() => {}),
      );
      return true;
    } catch {
      return false;
    }
  };
  const setLength = (task: AgendaTask, minutes: number) =>
    void act.plan([{ ...planOf(task), minutes }]).catch(() => {});
  const stopRepeat = (task: AgendaTask) =>
    void act.stopRepeat(task.id).then(
      () => say(t("agenda.said.noRepeat"), "success"),
      () => {},
    );
  /** The first free times of today for a task, three at most. */
  const starts = (task: AgendaTask) =>
    freeSpans(
      day.blocks.filter((b) => b.id !== task.id),
      Math.min(from, task.at ? nowMinutes : from),
      end,
    )
      .filter(([a, b]) => b - a >= taskMinutes(task))
      .map(([a]) => a)
      .slice(0, 3);

  const doneToday = data.done.filter((x) => x.doneAt && toYmd(new Date(x.doneAt)) === today).length;
  const left = day.loose.length + day.blocks.filter((b) => b.task && !b.done).length;
  return {
    read,
    data,
    day,
    what,
    today,
    nowMinutes,
    clock,
    /** "2 feitas, faltam 3"; empty until the day is read. */
    count: read.data
      ? [
          doneToday > 0 && t("agenda.head.done", { count: doneToday }),
          left > 0 ? t("agenda.head.left", { count: left }) : t("agenda.head.clear"),
        ]
          .filter(Boolean)
          .join(", ")
      : "",
    write: { orgId, now, language: locale, t, read, today: day, from, end, onAdd: add },
    finish,
    place,
    give,
    later,
    fit,
    setLength,
    stopRepeat,
    starts,
  };
}

export type AgendaWriter = ReturnType<typeof useAgendaDay>["write"];

/** Today's first opening follows what is happening now. On another day look forward from the requested time. */
function useWriteTime(
  { orgId, now, language, t, read, today, from, end }: AgendaWriter,
  day: string | null,
  at: Date | null,
  minutes: number,
) {
  const future = day && day > today.ymd && at ? day : null;
  // The page already has the coming fortnight. Anchor a further read to the date, independent of edits to the hour.
  const outside = future !== null && future > agendaRange(now).lastDay;
  const extra = useAgenda(orgId, outside ? agendaAnchor(atMinutes(future, 0)) : now, outside);
  if (day === today.ymd && read.data && !read.isPlaceholderData) {
    const clash = at && clashAt(today.blocks, minutesOf(at), minutes);
    const fit = !at || clash ? firstFit(today.blocks, minutes, from, end) : null;
    return {
      warning: clash ? t("agenda.write.clash", { title: clash.title }) : null,
      offer: fit !== null ? atMinutes(day, fit) : null,
    };
  }
  if (!future || !at) return {};
  const query = outside ? extra : read;
  const data = query.data;
  if (query.isError) {
    return { warning: t("calendar.form.checkFailed"), retry: () => void query.refetch() };
  }
  if (!data || query.isPlaceholderData || query.isFetching || data.calendar.syncing) {
    return { checking: t("calendar.form.checking") };
  }
  const zone = browserTimezone() ?? "UTC";
  const conflict = calendarConflict(data, { start: at, end: new Date(at.getTime() + minutes * 60_000) }, zone, null);
  if (!conflict) return {};
  const { until, next } = conflict;
  return {
    warning: t("calendar.form.busy", { time: slotClock(language, zone, until, future) }),
    offer: next && next.end <= atMinutes(future, 24 * 60) ? next.start : null,
  };
}

/** Matches JS RegExp `\s` (ASCII + Unicode whitespace and line terminators). */
function isSpaceCode(c: number): boolean {
  if (c <= 0x20) return c === 0x20 || (c >= 0x09 && c <= 0x0d);
  if (c < 0xa0) return false;
  return (
    c === 0xa0 ||
    c === 0xfeff ||
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000
  );
}

/** Strips trailing periods and whitespace in O(N) without regex backtracking. */
export function trimTrailingDotsAndSpace(text: string): string {
  let end = text.length;
  while (end > 0) {
    const c = text.charCodeAt(end - 1);
    if (c === 0x2e || isSpaceCode(c)) end--;
    else break;
  }
  return end === text.length ? text : text.slice(0, end);
}

/** A line being written: what it says, read as it is typed, and the task it makes. */
export function useAgendaWrite({
  write,
  ...ctx
}: Pick<PhraseContext, "projects" | "agents"> & { write: AgendaWriter }) {
  const { now, language, onAdd, t } = write;
  const [text, setText] = useState("");
  const [ignore, setIgnore] = useState<ReadonlySet<string>>(() => new Set());
  /** No day said: today, unless the person took that off too. */
  const [noDay, setNoDay] = useState(false);
  const [saving, setSaving] = useState(false);
  // An offered time in a repeated hour can be its second occurrence.
  const [picked, setPicked] = useState<Date | null>(null);

  const phrase = readPhrase(text, { ...ctx, language, now, ignore });
  const day = phrase.day ?? (noDay ? null : write.today.ymd);
  const minutes = phrase.minutes ?? TASK_MINUTES;
  const time = day ? phrase.time : null;
  const at =
    day && time !== null
      ? picked && toYmd(picked) === day && minutesOf(picked) === time
        ? picked
        : atMinutes(day, time)
      : null;
  const gap = at !== null && (minutesOf(at) !== time || toYmd(at) !== day);
  const past = day === write.today.ymd && time !== null && time < minutesOf(now);
  const { warning, checking, offer, retry } = useWriteTime(
    write,
    phrase.agentId || gap ? null : day,
    past ? null : at,
    minutes,
  );

  const change = (next: string) => {
    setText(next);
    if (next.trim()) return;
    setPicked(null);
    setIgnore(new Set());
    setNoDay(false);
  };
  const submit = async () => {
    if (!phrase.title || gap || saving) return;
    setSaving(true);
    const ok = await onAdd(
      {
        title: phrase.title,
        day,
        at: at?.toISOString() ?? null,
        minutes: phrase.minutes,
        priority: phrase.priority ?? undefined,
        projectId: phrase.projectId,
        repeat: phrase.repeat && day ? { ...phrase.repeat, timezone: browserTimezone() ?? "UTC", start: day } : null,
      },
      phrase.agentId,
    );
    setSaving(false);
    if (ok) change("");
  };
  return {
    text,
    change,
    phrase,
    day,
    time,
    minutes,
    noDay,
    toggleDay: () => setNoDay((v) => !v),
    canAdd: Boolean(phrase.title) && !gap,
    warning: gap ? t("calendar.form.timeGap") : past ? t("agenda.write.past") : warning,
    checking,
    retry,
    offer: offer
      ? t(time === null ? "agenda.write.fits" : "agenda.write.use", {
          time: formatTime(language, offer.toISOString()),
        })
      : null,
    /** Writes the offered time into the line. */
    takeOffer: () => {
      if (!offer || saving) return;
      setPicked(offer);
      setText(phraseAt(text, phrase, minutesOf(offer), language));
    },
    /** What was understood isn't that: its words go back into the title. */
    drop: (mark: PhraseMark) => setIgnore((was) => new Set([...was, phraseKey(mark)])),
    say: (words: string) =>
      setText((was) => [was.trimEnd(), trimTrailingDotsAndSpace(words)].filter(Boolean).join(" ")),
    saving,
    submit,
  };
}
