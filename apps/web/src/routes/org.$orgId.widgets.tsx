import { createFileRoute } from "@tanstack/react-router";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";

/**
 * Douggy Widgets entry (`/org/$orgId/widgets`): the feature's page is a small standalone surface of its own
 * (docs/adr/doug-0191-douggy-widgets.md), served from the same web build at `/douggy-widgets/index.html`.
 */
export const Route = createFileRoute("/org/$orgId/widgets")({
  component: function WidgetsRoute() {
    const { t } = useTranslation();
    const { orgId } = Route.useParams();
    useEffect(() => {
      window.location.replace(`/douggy-widgets/index.html?org=${encodeURIComponent(orgId)}`);
    }, [orgId]);
    return (
      <div className="page page--list">
        <p className="lede">{t("common.loading")}</p>
      </div>
    );
  },
});
