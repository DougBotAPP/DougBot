import type { PortalItem, PortalPlan } from "@dougbot/client";
import { type PortalCalendarBy, type PortalCalendarEntry, portalCalendar } from "@dougbot/client/lib/portal";
import { Segmented } from "@dougbot/ui";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { BoardCalendar } from "@/components/BoardCalendar";
import { stageName } from "./stage";

/**
 * The strategic schedule as a calendar (ADR 9001 §8): a month, its weeks as rows from Monday, each card a small chip
 * in its stage's colour on the day its post goes out, and each post at the portal no card stands for on the day it is
 * set for or went out. "Production date" shows the cards on the day the team makes them instead. A chip opens its
 * card, or the portal's post. Days are read as the portal wrote them, never moved to this time zone.
 */
export function PlanCalendar({
  plan,
  onOpen,
  onItem,
}: {
  plan: PortalPlan;
  onOpen: (cardId: string) => void;
  onItem: (item: PortalItem) => void;
}) {
  const { t } = useTranslation();
  const [by, setBy] = useState<PortalCalendarBy>("post");
  const days = useMemo(() => portalCalendar(plan, by), [plan, by]);
  const chip = (entry: PortalCalendarEntry) => (
    <li key={`${entry.kind}:${entry.id}`}>
      <button
        type="button"
        className="plan-cal__chip"
        data-stage={entry.stage}
        title={`${entry.title} · ${stageName(t, entry.stage)}`}
        onClick={() => (entry.kind === "card" ? onOpen(entry.id) : onItem(entry.item))}
      >
        {entry.title}
      </button>
    </li>
  );
  return (
    <BoardCalendar kind="portal" days={days} chip={chip}>
      <Segmented
        size="sm"
        label={t("portal.calendar.by")}
        value={by}
        onValueChange={setBy}
        options={[
          { value: "post", label: t("portal.calendar.byPost") },
          { value: "produce", label: t("portal.calendar.byProduce") },
        ]}
      />
    </BoardCalendar>
  );
}
