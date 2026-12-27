import { type Actor, type CalendarEvent, type CalendarEventPatch, useAgenda } from "@dougbot/client";
import {
  agendaAnchor,
  calendarConflict,
  type EventSlot,
  eventInstant,
  shiftDay,
  slotClock,
} from "@dougbot/client/lib/calendar-conflict";
import { FIELD_LIMITS } from "@dougbot/client/lib/field-limits";
import { dateOnly, daysBetween, toYmd } from "@dougbot/client/lib/format";
import { zoneInstant, zoneWall } from "@dougbot/client/lib/zone-clock";
import {
  Button,
  DatePicker,
  Dialog,
  DialogBody,
  DialogFooter,
  Field,
  Icon,
  Input,
  Locked,
  overLimit,
  RecurrencePicker,
  type RecurrenceRule,
  Switch,
  Textarea,
  TimeSelect,
  weekdayOfYmd,
} from "@dougbot/ui";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { PeoplePicker, type PickKey } from "@/components/MemberPicker";
import { useOrg } from "@/components/org-context";
import { ZoneSelect } from "@/components/ZoneSelect";
import { useEdited } from "@/hooks/useEdited";
import { useTextLimit } from "@/hooks/useTextLimit";
import { fromApiRule, recurrenceLabels, ruleSentence, toApiRule, upcomingLabels } from "@/lib/recurrence";

/** A new event has the wall times the person chose on the calendar grid. */
export interface EventDraft extends EventSlot {
  allDay?: boolean;
}

function fields({ start, end }: EventSlot, zone?: string) {
  const wall = (d: Date) => (zone && zoneWall(d, zone)) || { day: toYmd(d), time: d.toTimeString().slice(0, 5) };
  const a = wall(start);
  const b = wall(end);
  return { startDay: a.day, startTime: a.time, endDay: b.day, endTime: b.time };
}

export interface EventSave {
  /** New event: everything; editing: only what changed. */
  input: CalendarEventPatch & { title: string; start: string; end: string; participants: Actor[] };
  patch: CalendarEventPatch;
}

export interface EventDialogProps {
  open: boolean;
  /** A new event's slot (from a drag or N). */
  draft: EventDraft | null;
  viewZone: string;
  /** The event being edited (an occurrence of a series keeps its own times). */
  event: CalendarEvent | null;
  onClose: () => void;
  onSave: (save: EventSave) => void;
  saving: boolean;
}

/**
 * "Novo evento" / "Editar evento": title, all day, start and end (dates and
 * times, several days allowed), the recurrence picker, participants (people
 * and agents), location or link, description.
 */
export function EventDialog(props: EventDialogProps) {
  const [everOpened, setEverOpened] = useState(props.open);
  useEffect(() => {
    if (props.open) setEverOpened(true);
  }, [props.open]);
  if (!everOpened && !props.open) return null;
  return <EventDialogContent {...props} />;
}

function EventDialogContent({ open, draft, viewZone, event, onClose, onSave, saving }: EventDialogProps) {
  const { t, i18n } = useTranslation();
  const { me } = useOrg();
  const zone = event?.timezone || viewZone;
  const start0 = event ? new Date(event.start) : (draft?.start ?? new Date());
  const end0 = event ? new Date(event.end) : (draft?.end ?? new Date(start0.getTime() + 30 * 60_000));
  const [title, setTitle] = useState(event?.title ?? "");
  const [allDay, setAllDay] = useState(event?.allDay ?? draft?.allDay ?? false);
  const [initial] = useState(() => {
    const times = fields({ start: start0, end: end0 }, event ? zone : undefined);
    if (event?.allDay) {
      times.startDay = event.startDate ?? times.startDay;
      times.endDay = event.endDate ?? shiftDay(times.endDay, -1);
    }
    return times;
  });
  const [when, setWhen] = useState(initial);
  const { startDay, startTime, endDay, endTime } = when;
  const [move, setMove] = useState<{ before: EventSlot; after: EventSlot } | null>(null);
  const change = (patch: Partial<typeof when>) => {
    setMove(null);
    setWhen({ ...when, ...patch });
  };
  const changeDay = (day: string) => {
    const days = daysBetween(dateOnly(startDay).toISOString(), dateOnly(endDay));
    change({ startDay: day, endDay: shiftDay(day, days) });
  };
  const [location, setLocation] = useState(event?.location ?? "");
  const [description, setDescription] = useState(event?.description ?? "");
  const descriptionLimit = useTextLimit(FIELD_LIMITS.eventDescription);
  const tooLong = overLimit(description, descriptionLimit);
  const [picked, setPicked] = useState<Set<PickKey>>(
    () =>
      new Set(
        (event?.participants ?? [])
          .filter((p) => !(p.type === "person" && p.id === me.user.id))
          .map((p) => `${p.type}:${p.id}` as PickKey),
      ),
  );
  const [rule, setRule] = useState<RecurrenceRule>(() =>
    event?.rule
      ? fromApiRule(event.rule, initial.startDay)
      : { freq: "once", interval: 1, times: [initial.startTime], timezone: zone, start: initial.startDay },
  );
  // The rule follows the event's first day and time.
  const syncedRule: RecurrenceRule = {
    ...rule,
    start: startDay,
    times: [allDay ? "00:00" : startTime],
    ...(rule.freq === "weekly" && !rule.byWeekday?.length ? { byWeekday: [weekdayOfYmd(startDay)] } : {}),
  };
  const unsaved = useEdited(open, [
    title,
    location,
    description,
    [...picked],
    rule,
    allDay,
    startDay,
    startTime,
    endDay,
    endTime,
  ]);
  const tz = syncedRule.timezone;
  const start = allDay
    ? zoneInstant(startDay, "00:00", tz)
    : eventInstant(startDay, startTime, tz, move?.after.start ?? (event ? start0 : undefined));
  const end = allDay
    ? zoneInstant(shiftDay(endDay, 1), "00:00", tz)
    : eventInstant(endDay, endTime, tz, move?.after.end ?? (event ? end0 : undefined));
  const timeOk = start && end && end > start;
  const participants: Actor[] = [
    { type: "person", id: me.user.id },
    ...[...picked].map((k) => {
      const [type, id] = k.split(":");
      return { type: type as Actor["type"], id: id ?? "" };
    }),
  ];
  const submit = () => {
    if (!title.trim() || !timeOk || tooLong) return;
    const input = {
      title: title.trim(),
      start: start.toISOString(),
      end: end.toISOString(),
      allDay,
      timezone: syncedRule.timezone,
      participants,
      rule: syncedRule.freq === "once" ? null : toApiRule(syncedRule),
      ...(allDay ? { startDate: startDay, endDate: endDay } : {}),
      location: location.trim() || null,
      description: description.trim(),
    };
    const patch: CalendarEventPatch = {};
    if (event) {
      if (input.title !== event.title) patch.title = input.title;
      if (input.start !== new Date(event.start).toISOString()) patch.start = input.start;
      if (input.end !== new Date(event.end).toISOString()) patch.end = input.end;
      if (input.timezone !== event.timezone) patch.timezone = input.timezone;
      if (input.allDay !== event.allDay) patch.allDay = input.allDay;
      if (allDay && (startDay !== event.startDate || endDay !== event.endDate)) {
        patch.startDate = startDay;
        patch.endDate = endDay;
      }
      if (input.location !== (event.location ?? null)) patch.location = input.location;
      if (input.description !== (event.description ?? "")) patch.description = input.description;
      const before = event.rule ? JSON.stringify(toApiRule(fromApiRule(event.rule, initial.startDay))) : "null";
      if (JSON.stringify(input.rule) !== before) patch.rule = input.rule;
      const keys = (list: Actor[]) =>
        list
          .map((p) => `${p.type}:${p.id}`)
          .sort()
          .join(",");
      if (keys(participants) !== keys(event.participants)) patch.participants = participants;
    }
    onSave({ input, patch });
  };
  const dateLabels = {
    previousMonth: t("common.previousMonth"),
    nextMonth: t("common.nextMonth"),
    choose: t("common.chooseDate"),
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={event ? t("calendar.form.editTitle") : t("calendar.new")}
      closeLabel={t("common.close")}
      unsaved={unsaved}
      width={600}
    >
      <form
        style={{ display: "contents" }}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <Locked when={saving}>
          <DialogBody>
            <Field label={t("calendar.form.title")} id="ev-title">
              <Input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t("calendar.form.titlePlaceholder")}
              />
            </Field>
            <label className="cal-form__switch" htmlFor="ev-allday">
              <Switch
                id="ev-allday"
                checked={allDay}
                onCheckedChange={(v) => {
                  setMove(null);
                  setAllDay(v);
                }}
              />
              <span>{t("calendar.form.allDay")}</span>
            </label>
            <div className="cal-form__when">
              <Field label={t("calendar.form.startDate")} id="ev-sd">
                <DatePicker value={startDay} onChange={changeDay} locale={i18n.language} labels={dateLabels} />
              </Field>
              {!allDay && (
                <Field label={t("calendar.form.startTime")} id="ev-st">
                  <TimeSelect value={startTime} onChange={(v) => change({ startTime: v })} />
                </Field>
              )}
              <Field label={t("calendar.form.endDate")} id="ev-ed">
                <DatePicker
                  value={endDay}
                  onChange={(v) => change({ endDay: v })}
                  locale={i18n.language}
                  labels={dateLabels}
                  min={startDay}
                />
              </Field>
              {!allDay && (
                <Field
                  label={t("calendar.form.endTime")}
                  id="ev-et"
                  error={timeOk ? undefined : t(!start || !end ? "calendar.form.timeGap" : "calendar.form.timeInvalid")}
                >
                  <TimeSelect value={endTime} onChange={(v) => change({ endTime: v })} />
                </Field>
              )}
            </div>
            {!allDay && timeOk && (
              <SlotAdvice
                slot={{ start, end }}
                event={event}
                zone={tz}
                before={move?.before}
                onMove={(after) => {
                  setMove({ before: { start, end }, after });
                  setWhen(fields(after, tz));
                }}
                onUndo={() => {
                  if (move) setWhen(fields(move.before, tz));
                  setMove(null);
                }}
              />
            )}
            <div className="cal-form__repeat">
              <span className="ac-field__label">{t("calendar.form.repeat")}</span>
              <RecurrencePicker
                value={syncedRule}
                onChange={(v) => {
                  if (v.start !== startDay) changeDay(v.start);
                  if (v.timezone !== tz) setMove(null);
                  setRule(v);
                }}
                labels={recurrenceLabels(t, i18n.language, syncedRule)}
                locale={i18n.language}
                renderTimezone={(value, change) => (
                  <ZoneSelect value={value} onChange={change} aria-label={t("recurrence.timezone")} />
                )}
                summary={syncedRule.freq === "once" ? undefined : ruleSentence(t, i18n.language, syncedRule)}
                upcoming={syncedRule.freq === "once" ? undefined : upcomingLabels(i18n.language, syncedRule)}
                hideTimes
              />
            </div>
            <PeoplePicker
              label={t("calendar.form.participants")}
              searchLabel={t("calendar.form.participantsSearch")}
              hint={t("calendar.form.participantsHelp")}
              emptyText={() => t("calendar.form.participantsEmpty")}
              selected={picked}
              onChange={setPicked}
            />
            <Field label={t("calendar.form.location")} id="ev-loc">
              <Input
                value={location}
                onChange={(e) => setLocation(e.target.value)}
                placeholder={t("calendar.form.locationPlaceholder")}
              />
            </Field>
            <Field label={t("calendar.form.description")} id="ev-desc">
              <Textarea
                rows={3}
                limit={descriptionLimit}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </Field>
          </DialogBody>
        </Locked>
        <DialogFooter>
          <Button type="button" onClick={onClose}>
            {t("calendar.form.cancel")}
          </Button>
          <Button
            type="submit"
            variant="primary"
            disabled={!title.trim() || !timeOk || tooLong || saving}
            loading={saving}
          >
            {event ? t("calendar.form.save") : t("calendar.form.create")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

/** The requested day can be outside the visible week. Never offer a slot from a previous day's cached answer. */
function SlotAdvice({
  slot,
  event,
  zone,
  before,
  onMove,
  onUndo,
}: {
  slot: EventSlot;
  event: CalendarEvent | null;
  zone: string;
  before: EventSlot | undefined;
  onMove: (slot: EventSlot) => void;
  onUndo: () => void;
}) {
  const { org } = useOrg();
  const { t, i18n } = useTranslation();
  const read = useAgenda(org.id, agendaAnchor(slot.start));
  const agenda = !read.isPlaceholderData && !read.isError ? read.data : null;
  const conflict = agenda && calendarConflict(agenda, slot, zone, event);
  if (!conflict && !before && !read.isError) return null;
  const checking = !agenda || read.isFetching || agenda.calendar.syncing;
  const day = zoneWall(slot.start, zone)?.day ?? "";
  const clock = (at: Date) => slotClock(i18n.language, zone, at, day);
  const next = !checking && conflict?.next;
  const nextDay = next && zoneWall(next.start, zone)?.day;
  return (
    <div className="cal-form__advice ac-actline small" aria-live="polite">
      <span className="ac-iconline">
        <Icon name={conflict || read.isError ? "alert" : checking ? "clock" : "check"} size={16} />
        <span>
          {read.isError
            ? t("calendar.form.checkFailed")
            : conflict
              ? t("calendar.form.busy", { time: clock(conflict.until) })
              : t(checking ? "calendar.form.checking" : "calendar.form.free")}
        </span>
      </span>
      {read.isError ? (
        <Button size="sm" onClick={() => void read.refetch()}>
          {t("common.retry")}
        </Button>
      ) : next ? (
        <Button size="sm" variant="primary" onClick={() => onMove(next)}>
          {nextDay && nextDay !== day
            ? t("agenda.write.use", {
                time: `${clock(next.start)}–${slotClock(i18n.language, zone, next.end, nextDay)}`,
              })
            : t("calendar.form.useSlot", { start: clock(next.start), end: clock(next.end) })}
        </Button>
      ) : before ? (
        <Button size="sm" onClick={onUndo}>
          {t("calendar.form.restore", { time: clock(before.start) })}
        </Button>
      ) : null}
    </div>
  );
}
