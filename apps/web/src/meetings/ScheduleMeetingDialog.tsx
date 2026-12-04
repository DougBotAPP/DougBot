import type { MeetingCalendarConnectionItem, UpcomingMeetingItem } from "@dougbot/client";
import { useApi } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { Button, Dialog, DialogFooter, Field, Input, Segmented, Select, Textarea } from "@dougbot/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { localInputValue, nextSlot, splitEmails } from "./hub-format";

const DURATIONS = ["15", "30", "45", "60", "90"] as const;

/**
 * "Nova reunião" and "Remarcar" in the Meetings hub (docs/adr/doug-0127-meetings-hub.md): title, day and time,
 * duration, attendees, which calendar (Google Calendar makes the Meet link) and an optional pasted link.
 */
export function ScheduleMeetingDialog({
  connections,
  editing,
  onClose,
}: {
  connections: MeetingCalendarConnectionItem[];
  editing?: UpcomingMeetingItem | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const api = useApi();
  const { org } = useOrg();
  const qc = useQueryClient();
  const googleReady = connections.some((c) => c.provider === "google_calendar" && c.canSchedule);
  const start0 = editing ? new Date(editing.startAt) : nextSlot();
  const minutes0 = editing
    ? Math.round((new Date(editing.endAt).getTime() - new Date(editing.startAt).getTime()) / 60_000)
    : 30;
  const [title, setTitle] = useState(editing?.title ?? "");
  const [when, setWhen] = useState(localInputValue(start0));
  const [duration, setDuration] = useState(String(minutes0));
  const [attendees, setAttendees] = useState(editing ? editing.attendees.map((a) => a.email).join(", ") : "");
  const [calendar, setCalendar] = useState<"internal" | "google_calendar">(
    googleReady ? "google_calendar" : "internal",
  );
  const [link, setLink] = useState("");
  const [description, setDescription] = useState(editing?.description ?? "");
  const [error, setError] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: async () => {
      const startAt = new Date(when).toISOString();
      const durationMinutes = Number(duration);
      const emails = splitEmails(attendees);
      if (editing) {
        return api.meetings!.updateUpcoming!(org.id, editing.id, {
          title: title.trim(),
          startAt,
          durationMinutes,
          attendees: emails,
          ...(description !== editing.description ? { description } : {}),
        });
      }
      return api.meetings!.schedule!(org.id, {
        title: title.trim(),
        description: description.trim() || undefined,
        startAt,
        durationMinutes,
        attendees: emails,
        calendar,
        meetingUrl: link.trim() || null,
      });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["meetings", org.id, "upcoming"] });
      onClose();
    },
    onError: (e) => setError(errorText(t, e)),
  });

  const durationOptions = DURATIONS.includes(duration as (typeof DURATIONS)[number])
    ? DURATIONS
    : ([...DURATIONS, duration] as string[]);
  const ready = title.trim().length > 0 && !Number.isNaN(new Date(when).getTime());

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={editing ? "Remarcar reunião" : "Nova reunião"}
      description={
        editing
          ? "As mudanças vão para o calendário da reunião, que avisa os convidados."
          : "Os convidados recebem o convite pelo calendário escolhido."
      }
      closeLabel={t("common.close")}
      width={520}
    >
      <div className="mh-form">
        <Field label="Título">
          <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Ex.: Proposta com cliente" />
        </Field>
        <div className="mh-form__row">
          <Field label="Dia e hora">
            <Input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} />
          </Field>
          <Field label="Duração">
            <Select
              value={duration}
              onValueChange={setDuration}
              options={durationOptions.map((d) => ({ value: d, label: `${d} min` }))}
            />
          </Field>
        </div>
        <Field label="Convidados" example="E-mails separados por vírgula.">
          <Input
            value={attendees}
            onChange={(e) => setAttendees(e.target.value)}
            placeholder="ana@empresa.com, cliente@exemplo.com"
          />
        </Field>
        {!editing && (
          <>
            {googleReady && (
              <Field label="Calendário" group>
                <Segmented
                  label="Calendário"
                  value={calendar}
                  onValueChange={setCalendar}
                  options={[
                    { value: "google_calendar", label: "Google Calendar" },
                    { value: "internal", label: "Calendário DougBot" },
                  ]}
                />
              </Field>
            )}
            <Field
              label="Link da reunião (opcional)"
              example={
                calendar === "google_calendar"
                  ? "Sem link, o Google cria um Google Meet."
                  : "Cole um link de Google Meet ou Microsoft Teams."
              }
            >
              <Input
                value={link}
                onChange={(e) => setLink(e.target.value)}
                placeholder="https://meet.google.com/abc-defg-hij"
              />
            </Field>
          </>
        )}
        <Field label="Pauta (opcional)">
          <Textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={3} />
        </Field>
        {error && (
          <p className="mh-error" role="alert">
            {error}
          </p>
        )}
      </div>
      <DialogFooter>
        <Button onClick={onClose}>{t("common.cancel")}</Button>
        <Button variant="primary" disabled={!ready} loading={save.isPending} onClick={() => save.mutate()}>
          {editing ? "Salvar" : "Agendar"}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
