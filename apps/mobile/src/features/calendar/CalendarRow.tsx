import type { CalItem, DayEntry } from "@dougbot/client/lib/calendar";
import { formatTime } from "@dougbot/client/lib/format";
import { memo } from "react";
import { useTranslation } from "react-i18next";
import { type IconName, LIST_AVATAR, ListRow } from "@/ui";
import { router } from "@/ui/navigation";
import { routineHref } from "../links/logic";
import { Face } from "../shared/Face";
import { useDirectory, useMeId } from "../shared/hooks";
import { Tile } from "../shared/parts";
import { routineMaker } from "./agenda";

const KIND_ICON: Record<CalItem["kind"], IconName> = {
  event: "calendar",
  routine: "repeat",
  reminder: "clock",
  deadline: "flag",
};

/** Drawn again only when its own data changes: a long list stays light. */
export const CalendarRow = memo(function CalendarRow({ entry, divider }: { entry: DayEntry; divider: boolean }) {
  const { t, i18n } = useTranslation();
  const dir = useDirectory();
  const meId = useMeId();
  const maker = routineMaker(entry.item, meId);
  const it = entry.item;
  const owner = it.owners?.[0] ?? it.owner;
  const who = owner ? dir.nameOf(owner) : "";
  const kind = t(`mobile.vidro.agenda.kind.${it.kind}`);
  const about = it.kind === "event" ? (it.location ?? it.description?.split("\n")[0] ?? "").trim() : "";
  const by = maker ? t("mobile.vidro.agenda.by", { name: dir.nameOf({ type: "person", id: maker }) }) : "";
  const sub = [kind, who, by, about].filter(Boolean).join(" · ");
  const title = it.kind === "deadline" ? t("calendar.deadline", { number: it.issueNumber, title: it.title }) : it.title;
  const timeText = it.allDay ? t("calendar.allDay") : formatTime(i18n.language, entry.at.toISOString());
  const time =
    entry.day && entry.day.count > 1 ? `${timeText} · ${t("calendar.runTimes", { count: entry.day.count })}` : timeText;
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
