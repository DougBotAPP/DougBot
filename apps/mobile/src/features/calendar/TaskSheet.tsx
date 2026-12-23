import type { AgendaTask, useAgendaDay } from "@dougbot/client";
import { atMinutes, lengthsFor, shortLength, taskMinutes } from "@dougbot/client/lib/agenda";
import { dayWords } from "@dougbot/client/lib/agenda-words";
import { addDays } from "@dougbot/client/lib/calendar";
import { formatTime, toYmd } from "@dougbot/client/lib/format";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { Button, FILTER_MARK, type FilterItem, Filters, Sheet, Text } from "@/ui";
import { router } from "@/ui/navigation";
import { Face } from "../shared/Face";
import { SheetTitle } from "../shared/PromptForm";
import { taskFacts } from "./words";

const DAYS = 7;

/** What a task takes: when, how long and who, each one tap (the web's panel). */
export function TaskSheet({
  task,
  now,
  day,
  agents,
  mayPost,
  onClose,
}: {
  /** The task whose choices are open, or null. */
  task: AgendaTask | null;
  now: Date;
  day: ReturnType<typeof useAgendaDay>;
  agents: { id: string; name: string }[];
  mayPost: boolean;
  onClose: () => void;
}) {
  // The last one stays drawn while the sheet slides out.
  const [last, setLast] = useState(task);
  if (task && task !== last) setLast(task);
  return (
    <Sheet open={task !== null} onClose={onClose}>
      {last ? <Choices task={last} now={now} day={day} agents={agents} mayPost={mayPost} onClose={onClose} /> : null}
    </Sheet>
  );
}

function Choices({
  task,
  now,
  day,
  agents,
  mayPost,
  onClose,
}: {
  task: AgendaTask;
  now: Date;
  day: ReturnType<typeof useAgendaDay>;
  agents: { id: string; name: string }[];
  mayPost: boolean;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const { today } = day;
  const on = task.day ?? task.dueDate;
  const planned = on && on < today ? today : on;
  const facts = taskFacts(t, lang, task, now);
  const times = day.starts(task).map(
    (m): FilterItem => ({
      key: `at:${m}`,
      label: formatTime(lang, atMinutes(today, m).toISOString()),
    }),
  );
  const days = Array.from({ length: DAYS }, (_, i) => toYmd(addDays(now, i))).map(
    (ymd): FilterItem => ({
      key: `day:${ymd}`,
      label: dayWords(lang, ymd, now),
    }),
  );
  const pickDay = (key: string) => {
    if (key.startsWith("at:")) return day.place(task, today, Number(key.slice(3)));
    day.place(task, key.slice(4), null);
  };
  return (
    <View style={styles.in}>
      <SheetTitle title={task.title} subtitle={[facts.late, facts.rest].filter(Boolean).join(" · ")} />
      {mayPost ? (
        <>
          <Choice label={t("agenda.task.when")}>
            <Filters
              items={[
                ...times,
                ...(times.length > 0 ? [{ ...days[0], divider: true } as FilterItem] : days.slice(0, 1)),
                ...days.slice(1),
              ]}
              value={planned && !task.at ? `day:${planned}` : ""}
              onChange={pickDay}
            />
          </Choice>
          <Choice label={t("agenda.task.length")}>
            <Filters
              items={lengthsFor(task).map((m) => ({ key: String(m), label: shortLength(m) }))}
              value={String(taskMinutes(task))}
              onChange={(m) => day.setLength(task, Number(m))}
            />
          </Choice>
          {agents.length > 0 ? (
            <Choice label={t("agenda.task.who")}>
              <Filters
                items={[
                  { key: "", label: t("agenda.task.me") },
                  ...agents.map((a) => ({
                    key: a.id,
                    label: a.name,
                    mark: <Face who={{ type: "agent", id: a.id }} size={FILTER_MARK} live={false} />,
                  })),
                ]}
                value=""
                onChange={(id) => (id ? void day.give(task, id) : onClose())}
              />
            </Choice>
          ) : null}
        </>
      ) : null}
      <View style={styles.acts}>
        {mayPost ? (
          <Button variant="primary" wide label={t("agenda.day.done")} onPress={() => day.finish(task, true)} />
        ) : null}
        <Button
          variant="secondary"
          wide
          label={t("agenda.task.open")}
          onPress={() => {
            onClose();
            router.push(`/issues/${task.id}`);
          }}
        />
        {task.repeat && mayPost ? (
          <Button
            variant="ghost"
            wide
            label={t("agenda.task.noRepeat")}
            onPress={() => {
              onClose();
              day.stopRepeat(task);
            }}
          />
        ) : null}
      </View>
    </View>
  );
}

/** A line of choices under its name, running to the sheet's edges. */
function Choice({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <View style={styles.choice}>
      <Text variant="eyebrow">{label}</Text>
      <View style={styles.bleed}>{children}</View>
    </View>
  );
}

const styles = StyleSheet.create({
  in: { gap: 16 },
  choice: { gap: 8 },
  // The chips' row has the page's margin of its own.
  bleed: { marginHorizontal: -20 },
  acts: { gap: 8 },
});
