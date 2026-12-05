import type { CalItem, DayEntry } from "@dougbot/client/lib/calendar";
import { shortDay } from "@dougbot/client/lib/calendar";
import { formatTime } from "@dougbot/client/lib/format";
import { memo } from "react";
import { useTranslation } from "react-i18next";
import { RefreshControl, View } from "react-native";
import { type IconName, LIST_AVATAR, ListRow, SectionHeader, SkeletonList } from "@/ui";
import { router } from "@/ui/navigation";
import { routineHref } from "../links/logic";
import { Face } from "../shared/Face";
import { useDirectory, useMeId, usePullRefresh } from "../shared/hooks";
import { PushedLargeTitle } from "../shared/PushedLargeTitle";
import { Tile } from "../shared/parts";
import { RetryLine, TeamSkyEmpty } from "../shared/TeamSkyEmpty";
import { agendaGroups, dayName, routineMaker } from "./agenda";
import { useAgenda } from "./hooks";

const KIND_ICON: Record<CalItem["kind"], IconName> = {
  event: "calendar",
  routine: "repeat",
  reminder: "clock",
  deadline: "flag",
};

/**
 * Agenda, from Ferramentas (the redesign's tile, docs/adr/doug-0057-redesign-vidro-celular.md): the workspace's own
 * calendar, the web's (`GET …/calendar`), today and the next days as one list, a day's heading over its rows: what,
 * when, and whose face. A routine's run opens the routine, a task's deadline the task. Loading: rows of its shape;
 * failed: the line that says so and tries again; nothing: the free days in lay words.
 */
export function CalendarScreen() {
  const { t, i18n } = useTranslation();
  const { query, items, today, days } = useAgenda();
  const pull = usePullRefresh(() => query.refetch());
  const groups = agendaGroups(items, days);
  return (
    <PushedLargeTitle
      title={t("mobile.homeTools.calendar")}
      refreshControl={<RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} />}
    >
      {query.isLoading ? (
        <SkeletonList rows={4} />
      ) : query.isError && !query.data ? (
        <RetryLine onRetry={() => void query.refetch()} />
      ) : groups.length === 0 ? (
        <TeamSkyEmpty title={t("calendar.agendaEmptyTitle")} text={t("calendar.agendaEmpty")} />
      ) : (
        groups.map((g) => (
          <View key={g.day.toISOString()}>
            <SectionHeader
              title={dayName(
                g.day,
                today,
                { today: t("mobile.vidro.agenda.today"), tomorrow: t("mobile.vidro.agenda.tomorrow") },
                shortDay(i18n.language, g.day),
              )}
            />
            {g.list.map((e, i) => (
              <AgendaRow key={e.key} entry={e} divider={i > 0} />
            ))}
          </View>
        ))
      )}
    </PushedLargeTitle>
  );
}

/** Drawn again only when its own data changes: a long list stays light. */
const AgendaRow = memo(function AgendaRow({ entry, divider }: { entry: DayEntry; divider: boolean }) {
  const { t, i18n } = useTranslation();
  const dir = useDirectory();
  const maker = routineMaker(entry.item, useMeId());
  const it = entry.item;
  const owner = it.owners?.[0] ?? it.owner;
  const who = owner ? dir.nameOf(owner) : "";
  const kind = t(`mobile.vidro.agenda.kind.${it.kind}`);
  const about = it.kind === "event" ? (it.location ?? it.description?.split("\n")[0] ?? "").trim() : "";
  const by = maker ? t("mobile.vidro.agenda.by", { name: dir.nameOf({ type: "person", id: maker }) }) : "";
  const sub = [kind, who, by, about].filter(Boolean).join(" · ");
  const title = it.kind === "deadline" ? t("calendar.deadline", { number: it.issueNumber, title: it.title }) : it.title;
  const time = it.allDay ? t("calendar.allDay") : formatTime(i18n.language, entry.at.toISOString());
  const open =
    it.kind === "routine" && it.routineId
      ? () => router.push(routineHref(it.routineId))
      : it.kind === "deadline" && it.issueId
        ? () => router.push(`/issues/${it.issueId}`)
        : undefined;
  return (
    <ListRow
      leading={
        owner ? (
          <Face who={owner} size={LIST_AVATAR - 8} live={false} />
        ) : (
          <Tile icon={KIND_ICON[it.kind]} size={LIST_AVATAR - 8} />
        )
      }
      title={title}
      time={time}
      sub={sub}
      subLines={1}
      divider={divider}
      {...(open ? { onPress: open, accessibilityRole: "button" as const } : {})}
    />
  );
});
