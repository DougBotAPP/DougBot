import { usePortalOverview } from "@dougbot/client";
import { portalClientName } from "@dougbot/client/lib/portal";
import { Icon } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { useOrg } from "../org-context";
import { useHiddenTools, usePortalOn } from "../SidebarSetup";

/**
 * Decisões' "Pedidos de alteração dos clientes" (docs/adr/doug-0055-redesign-vidro.md): each client that asked for
 * changes in the approval portal, with how many, one tap to its board. Read from the portal's overview; nothing here
 * where the workspace has no portal or nobody asked.
 */
export function ClientChanges() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const on = usePortalOn() && !useHiddenTools().includes("portal");
  const clients = (usePortalOverview(org.id, on).data?.clients ?? []).filter((c) => c.counts.adjusting > 0);
  if (!on || clients.length === 0) return null;
  return (
    <section className="vd-decisions" aria-labelledby="client-changes">
      <h2 className="vd-label" id="client-changes">
        {t("places.decisionsPage.changes")}
      </h2>
      <ul className="vd-grid2">
        {clients.map((c) => {
          const name = c.name ?? portalClientName(c.client);
          return (
            <li key={c.client} className="vd-row vd-card">
              <span className="vd-row__lead">{name.slice(0, 1).toUpperCase()}</span>
              <span className="vd-row__text">
                <b>{name}</b>
                <small>{t("places.decisionsPage.adjusting", { count: c.counts.adjusting })}</small>
              </span>
              <Link
                to="/org/$orgId/portal"
                params={{ orgId: org.id }}
                search={{ client: c.client }}
                className="vd-btn"
              >
                {t("places.decisionsPage.open")}
                <Icon name="chevronRight" size={14} />
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
