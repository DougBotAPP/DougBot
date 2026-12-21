import {
  type DougCentralDayEvent,
  type DougCentralDayTask,
  useCompleteDougCentralTask,
  useDougCentralDay,
} from "@dougbot/client";
import { addDays, sameDay, shortDay, viewRange } from "@dougbot/client/lib/calendar";
import { centralDayView, DUE_GROUPS } from "@dougbot/client/lib/central-day-view";
import type { DougCentralWorkspace } from "@dougbot/client/lib/doug-central";
import { clockAt, dateOnly, formatShortDate, toYmd } from "@dougbot/client/lib/format";
import type { Href } from "expo-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import {
  Button,
  FILTER_MARK,
  Filters,
  haptics,
  Icon,
  IconButton,
  PAGE_X,
  PressScale,
  SkeletonList,
  Text,
  TOUCH,
  useTheme,
  useToast,
} from "@/ui";
import { router } from "@/ui/navigation";
import { useNow } from "../shared/hooks";
import { RetryLine } from "../shared/TeamSkyEmpty";
import { DougFace } from "./DougMark";
import type { CentralLayout } from "./layout";
import { workspaceHref } from "./logic";
import { Notice } from "./Sheets";
import { ToolList } from "./ToolList";

export function Day({ workspaces, layout }: { workspaces: DougCentralWorkspace[]; layout: CentralLayout }) {
  const { t, i18n } = useTranslation();
  const today = new Date(useNow());
  const [picked, setPicked] = useState<Date | null>(null);
  const [filter, setFilter] = useState("");
  const byOrg = new Map(workspaces.map((w) => [w.orgId, w]));
  const orgId = byOrg.has(filter) ? filter : "";
  const day = picked ?? today;
  const { from, to } = viewRange("day", day);
  const query = useDougCentralDay(from.toISOString(), to.toISOString());
  const view = query.data && centralDayView(query.data, byOrg, orgId, day, today);
  const toast = useToast();
  const complete = useCompleteDougCentralTask();
  const finish = (task: DougCentralDayTask) => {
    if (!task.canComplete || complete.isPending) return;
    complete.mutate(
      { orgId: task.orgId, id: task.id },
      {
        onSuccess: () => {
          haptics.success();
          toast({ title: t("centralTools.completed") });
        },
        onError: () => toast({ title: t("centralTools.completeFailed"), icon: "x", lines: 2 }),
      },
    );
  };
  const move = (by: number) => {
    const next = addDays(day, by);
    setPicked(sameDay(next, today) ? null : next);
  };
  const date = shortDay(i18n.language, day);
  const unavailable = view?.unavailable ?? [];
  const partial = unavailable.length > 0;
  const empty = !partial && !query.isError;
  const hasTasks = Boolean(view?.taskCount);

  return (
    <View style={styles.groups}>
      {workspaces.length > 1 ? (
        <View accessibilityLabel={t("centralTools.filter")} style={styles.filter}>
          <Filters
            value={orgId}
            onChange={setFilter}
            items={[
              { key: "", label: t("centralTools.all") },
              ...workspaces.map((w) => ({
                key: w.orgId,
                label: w.name,
                mark: <DougFace size={FILTER_MARK} color={w.color} />,
              })),
            ]}
          />
        </View>
      ) : null}
      {query.isError ? <RetryLine onRetry={() => void query.refetch()} /> : null}
      {partial && !query.isError ? (
        <View style={styles.group}>
          <Notice icon="info" tone="amber" text={t("centralTools.partialDay")} />
          <Text variant="footnote">
            {unavailable
              .map((id) => byOrg.get(id)?.name)
              .filter(Boolean)
              .join(", ")}
          </Text>
          <Button
            variant="secondary"
            size="sm"
            label={t("dougCentral.retry")}
            loading={query.isFetching}
            onPress={() => void query.refetch()}
          />
        </View>
      ) : null}
      <View style={[styles.groups, layout.hero === "split" && styles.columns]}>
        <View style={[styles.group, layout.hero === "split" && styles.column]}>
          <Text variant="title" accessibilityRole="header">
            {t("centralTools.agenda")}
          </Text>
          <View style={styles.dates}>
            <IconButton icon="left" label={t("centralTools.earlier")} onPress={() => move(-1)} />
            <View style={styles.date}>
              <Text variant="callout" accessibilityLiveRegion="polite" style={styles.center}>
                {day.getFullYear() === today.getFullYear() ? date : `${date} ${day.getFullYear()}`}
              </Text>
              {sameDay(day, today) ? (
                <Text variant="footnote" tone="ok">
                  {t("centralTools.today")}
                </Text>
              ) : (
                <Button variant="secondary" size="sm" label={t("centralTools.today")} onPress={() => setPicked(null)} />
              )}
            </View>
            <IconButton icon="right" label={t("centralTools.later")} onPress={() => move(1)} />
          </View>
          {query.isPending ? <SkeletonList rows={3} /> : null}
          {view && view.events.length === 0 && empty ? (
            <Notice icon="calendar" text={t("centralTools.emptyDay")} />
          ) : null}
          {view ? (
            <ToolList
              key={from.toISOString() + filter}
              rows={view.events}
              rowKey={(event) => `${event.orgId}:${event.id}:${event.start}`}
            >
              {(event) => (
                <EventRow
                  event={event}
                  day={day}
                  workspace={byOrg.get(event.orgId)?.name}
                  conflict={view.conflicts.has(event)}
                />
              )}
            </ToolList>
          ) : null}
        </View>
        {query.isPending || hasTasks || (view && empty) ? (
          <View style={[styles.section, layout.hero === "split" && styles.column]}>
            <Text variant="title" accessibilityRole="header">
              {t("centralTools.tasks")}
            </Text>
            {query.isPending ? <SkeletonList rows={3} /> : null}
            {view && !hasTasks && empty ? <Notice icon="checkc" text={t("centralTools.emptyTasks")} /> : null}
            {view
              ? DUE_GROUPS.map((group) => (
                  <ToolList
                    key={filter + group}
                    title={group === "selected" ? date : t(`centralTools.${group}`)}
                    rows={view.tasks[group]}
                    rowKey={(task) => `${task.orgId}:${task.id}`}
                  >
                    {(task) => (
                      <TaskRow
                        task={task}
                        workspace={byOrg.get(task.orgId)?.name}
                        today={today}
                        finish={
                          task.canComplete && byOrg.get(task.orgId)?.standing === "active"
                            ? () => finish(task)
                            : undefined
                        }
                        saving={
                          complete.isPending &&
                          complete.variables.orgId === task.orgId &&
                          complete.variables.id === task.id
                        }
                        busy={complete.isPending}
                      />
                    )}
                  </ToolList>
                ))
              : null}
          </View>
        ) : null}
      </View>
    </View>
  );
}

function EventRow({
  event,
  day,
  workspace,
  conflict,
}: {
  event: DougCentralDayEvent;
  day: Date;
  workspace?: string;
  conflict: boolean;
}) {
  const { t, i18n } = useTranslation();
  return (
    <View style={styles.row}>
      <Text variant="footnote" tone="ink2">
        {event.allDay
          ? t("centralTools.allDay")
          : `${clockAt(i18n.language, event.start, day)}–${clockAt(i18n.language, event.end, day)}`}
      </Text>
      <Text variant="callout" style={styles.strong}>
        {event.title}
      </Text>
      {workspace ? <Text variant="footnote">{workspace}</Text> : null}
      {conflict ? <Notice icon="clock" tone="amber" text={t("centralTools.conflict")} /> : null}
    </View>
  );
}

function TaskRow({
  task,
  workspace,
  today,
  saving,
  busy,
  finish,
}: {
  task: DougCentralDayTask;
  workspace?: string;
  today: Date;
  saving: boolean;
  busy: boolean;
  finish?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { colors } = useTheme();
  const late = task.dueDate && task.dueDate < toYmd(today);
  const state = t(`issues.status.${task.status}`);
  const priority =
    task.priority === "normal"
      ? null
      : t("common.joinSentences", { a: t("issues.form.priority"), b: t(`issues.priorityLower.${task.priority}`) });
  const date = task.dueDate ? dateOnly(task.dueDate) : null;
  const due = date
    ? formatShortDate(i18n.language, date.toISOString(), date.getFullYear() !== today.getFullYear())
    : null;
  return (
    <View style={styles.task}>
      <PressScale
        accessibilityRole="button"
        onPress={() => router.push(workspaceHref(task.orgId, `/issues/${task.number}`) as Href)}
        style={styles.column}
        contentStyle={styles.row}
      >
        <Text variant="callout" style={styles.strong}>
          {task.title}
        </Text>
        <Text variant="footnote">{[workspace, `#${task.number}`].filter(Boolean).join(" · ")}</Text>
        <Text variant="footnote">
          {due ? (
            <Text variant="footnote" tone={late ? "danger" : "ink2"}>
              {due} ·{" "}
            </Text>
          ) : null}
          {[state, priority].filter(Boolean).join(" · ")}
        </Text>
      </PressScale>
      {finish ? (
        <PressScale
          accessibilityRole="checkbox"
          accessibilityLabel={t("centralTools.complete", { title: task.title })}
          accessibilityHint={workspace}
          accessibilityState={{ checked: false, disabled: busy, busy: saving }}
          disabled={busy}
          onPress={finish}
          contentStyle={styles.check}
        >
          {saving ? <ActivityIndicator color={colors.muted} /> : <Icon name="circle" size={28} color={colors.muted} />}
        </PressScale>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  groups: { gap: 24 },
  group: { gap: 8 },
  section: { gap: 16 },
  filter: { marginHorizontal: -PAGE_X },
  columns: { flexDirection: "row", alignItems: "flex-start" },
  column: { flex: 1, minWidth: 0 },
  dates: { flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 8 },
  date: { flex: 1, alignItems: "center", gap: 8 },
  center: { textAlign: "center", fontWeight: "600" },
  row: { gap: 4, paddingVertical: 12 },
  strong: { fontWeight: "600" },
  task: { flexDirection: "row", alignItems: "center", gap: 8 },
  check: { width: TOUCH, minHeight: TOUCH, alignItems: "center", justifyContent: "center" },
});
