import { Icon, PageHeader } from "@dougbot/ui";
import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { AppsNudge } from "@/components/AppsDownload";
import { useOrg } from "@/components/org-context";
import { openPalette } from "@/components/shell-events";
import { HomeRoster } from "@/components/widgets/HomeRoster";
import { HomeWidgets } from "@/components/widgets/HomeWidgets";
import { useOpenParam } from "@/lib/open-param";
import "./home.css";

/*
 * Conversas, the first of the five places (docs/adr/doug-0055-redesign-vidro.md): its small title and the row of
 * widgets, two to a page, held to edit. The conversations themselves are the sidebar's roster. What Início held moved:
 * what waits on me is Decisões (and its widget), who works is the "Time agora" widget and the task manager, routines
 * and the team's boards are tiles of Ferramentas, "Ao abrir o app" is a row of Ajustes › Geral.
 */
export function HomePage() {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const navigate = useNavigate();
  // A widget of the person's home board (a notice's link, ADR 0135) opens in Meu Início, where that board lives now.
  const [widget] = useOpenParam("widget");
  useEffect(() => {
    if (widget)
      void navigate({
        to: "/org/$orgId/dashboards/$dashboardId",
        params: { orgId: org.id, dashboardId: "home" },
        search: { widget },
        replace: true,
      });
  }, [widget, navigate, org.id]);
  return (
    <div className="page page--list home home--places">
      <PageHeader
        title={t("places.conversations")}
        actions={
          // The phone's small search beside the title (phone.html's list); on a wide window the sidebar has its own.
          <button type="button" className="vd-home-search vd-pill" onClick={openPalette}>
            <Icon name="search" size={14} />
            <span>{t("places.search")}</span>
          </button>
        }
      />
      <HomeWidgets />
      <HomeRoster />
      {/* Once per person on this browser: DougBot on their computer and iPhone (doug-0055). */}
      <AppsNudge orgId={org.id} userId={me.user.id} />
    </div>
  );
}
