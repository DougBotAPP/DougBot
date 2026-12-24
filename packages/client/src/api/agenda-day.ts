import type { TFunction } from "i18next";
import { useState } from "react";
import {
  agendaDay,
  agendaMove,
  agendaNow,
  agendaRange,
  atMinutes,
  captureTime,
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
import { errorText } from "../lib/errors";
import { dateOnly, formatTime, toYmd } from "../lib/format";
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
    planning: {
      orgId,
      agenda: read.isPlaceholderData ? undefined : read.data,
      fitsToday: (minutes: number) => firstFit(day.blocks, minutes, from, end),
    },
    finish,
    place,
    give,
    later,
    fit,
    add,
    setLength,
    stopRepeat,
    starts,
  };
}

export type AgendaPlanning = ReturnType<typeof useAgendaDay>["planning"];

/** A line being written: what it says, read as it is typed, and the task it makes. */
export function useAgendaWrite({
  now,
  planning,
  onAdd,
  ...ctx
}: Pick<PhraseContext, "language" | "projects" | "agents"> & {
  now: Date;
  planning: AgendaPlanning;
  onAdd: (input: AgendaTaskInput, agentId: string | null) => Promise<boolean>;
}) {
  const [text, setText] = useState("");
  const [ignore, setIgnore] = useState<ReadonlySet<string>>(() => new Set());
  /** No day said: today, unless the person took that off too. */
  const [noDay, setNoDay] = useState(false);
  const [saving, setSaving] = useState(false);

  const phrase = readPhrase(text, { ...ctx, now, ignore });
  const ymd = toYmd(now);
  const day = phrase.day ?? (noDay ? null : ymd);
  const minutes = phrase.minutes ?? TASK_MINUTES;
  const time = day ? phrase.time : null;
  const isToday = day === ymd;
  const at = day && time !== null ? atMinutes(day, time) : null;
  const past = isToday && at !== null && at.getTime() < Math.floor(now.getTime() / 60_000) * 60_000;
  // The page has the next two weeks already. Further out, never use a previous date's placeholder while typing.
  const check = day && time !== null && !past && !phrase.agentId ? day : null;
  const outside = check && check > agendaRange(now).lastDay ? check : null;
  const more = useAgenda(planning.orgId, outside ? dateOnly(outside) : now, outside !== null);
  const agenda = outside ? (more.isPlaceholderData ? undefined : more.data) : planning.agenda;
  const slot = agenda && check && time !== null ? captureTime(agenda, check, time, minutes) : null;
  const clash = slot?.clash ?? null;
  const offer =
    isToday && agenda && !phrase.agentId && (time === null || past)
      ? planning.fitsToday(minutes)
      : (slot?.offer ?? null);
  const offerAt = day && offer !== null ? atMinutes(day, offer).toISOString() : null;

  const change = (next: string) => {
    setText(next);
    if (next.trim()) return;
    setIgnore(new Set());
    setNoDay(false);
  };
  const submit = async () => {
    if (!phrase.title || saving) return;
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
    past,
    clash,
    checking: Boolean(outside && !agenda && !more.isError),
    checkAgain: outside && !agenda && more.isError ? () => void more.refetch() : null,
    offerAt,
    /** Writes the offered time into the line. */
    takeOffer: () => offer !== null && setText(phraseAt(text, phrase, offer, ctx.language)),
    /** What was understood isn't that: its words go back into the title. */
    drop: (mark: PhraseMark) => setIgnore((was) => new Set([...was, phraseKey(mark)])),
    say: (words: string) => setText((was) => [was.trimEnd(), words.replace(/[.\s]+$/, "")].filter(Boolean).join(" ")),
    saving,
    submit,
  };
}
