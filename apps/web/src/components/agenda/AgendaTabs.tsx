import { Segmented } from "@dougbot/ui";
import { useNavigate } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";

export type AgendaTab = "today" | "week" | "calendar";
const TABS: AgendaTab[] = ["today", "week", "calendar"];

/** Hoje, Semana, Calendário: the three ways to look at the Agenda, on each of them (docs/adr/doug-0222-agenda.md). */
export function AgendaTabs({ value }: { value: AgendaTab }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const navigate = useNavigate();
  return (
    <Segmented<AgendaTab>
      label={t("agenda.view")}
      value={value}
      onValueChange={(view) =>
        void navigate({
          to: "/org/$orgId/calendar",
          params: { orgId: org.id },
          search: view === "today" ? {} : { view },
          replace: true,
        })
      }
      options={TABS.map((v) => ({ value: v, label: t(`agenda.views.${v}`) }))}
    />
  );
}
