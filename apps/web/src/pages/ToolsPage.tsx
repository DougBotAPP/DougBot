import {
  MISSIONS_WAITING_COUNT,
  useMissionList,
  useNotificationCount,
  useOverview,
  useWhatsApp,
} from "@dougbot/client";
import { type ToolTile, toolTilesHere } from "@dougbot/client/lib/places";
import { badgeCount } from "@dougbot/client/lib/unread";
import { Icon, PageHeader } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { SIDEBAR_TOOLS, useHiddenTools, useMediaOn } from "@/components/SidebarSetup";
import { openPalette } from "@/components/shell-events";
import { WhatsAppMark } from "@/components/whatsapp/WhatsAppMark";
import "./tools.css";

/** Where each tile opens. */
const TILE_TO = {
  ...Object.fromEntries(Object.entries(SIDEBAR_TOOLS).map(([id, tool]) => [id, tool.to])),
  whatsapp: "/org/$orgId/whatsapp",
  notifications: "/org/$orgId/notifications",
  memory: "/org/$orgId/memory",
} as Record<ToolTile, string>;

/**
 * Ferramentas (docs/adr/doug-0055-redesign-vidro.md): every tool that had a row in the old sidebar, as a glass tile with
 * its name, what it is for, and a count where something waits in it. Nothing left the app: the five places are on
 * top, the rest is here, and the technical settings are in Ajustes › Desenvolvedor.
 */
export function ToolsPage() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const hidden = useHiddenTools();
  const media = useMediaOn();
  const whatsapp = useWhatsApp(org.id).data;
  const whatsappOn = !!whatsapp?.on && (whatsapp.manage || whatsapp.accounts.length > 0);
  const tiles = toolTilesHere(hidden, { media, whatsapp: whatsappOn });
  const unread = useNotificationCount(org.id).data?.unread ?? 0;
  const proposals = useOverview(org.id).data?.proposalsWaitingForMe ?? 0;
  const missions = useMissionList(org.id, MISSIONS_WAITING_COUNT).data?.counts.waitingYou ?? 0;
  const counts: Partial<Record<ToolTile, number>> = { notifications: unread, proposals, issues: missions };
  const label = (id: ToolTile) =>
    id === "whatsapp"
      ? "WhatsApp"
      : id === "notifications"
        ? t("shell.notifications")
        : id === "memory"
          ? t("places.memory.title")
          : t(`shell.${id}`);
  const hint = (id: ToolTile) =>
    id === "whatsapp" || id === "notifications" || id === "memory"
      ? t(`places.toolHint.${id}`)
      : t(`shell.moreWhat.${id}`);
  const icon = (id: Exclude<ToolTile, "whatsapp">) =>
    id === "notifications" ? "bell" : id === "memory" ? "star" : SIDEBAR_TOOLS[id].icon;
  return (
    <div className="page tools-page">
      <PageHeader
        title={t("places.tools")}
        meta={t("places.toolsLead")}
        actions={
          // The phone's small search beside the title (phone.html); hidden on a wide window (vidro.css).
          <button type="button" className="vd-home-search vd-pill" onClick={openPalette}>
            <Icon name="search" size={14} />
            <span>{t("places.search")}</span>
          </button>
        }
      />
      <ul className="tools-grid">
        {tiles.map((id) => {
          const count = counts[id] ?? 0;
          return (
            <li key={id}>
              <Link to={TILE_TO[id]} params={{ orgId: org.id }} className="tools-tile vd-card" data-tool={id}>
                <span className="tools-tile__icon">
                  {id === "whatsapp" ? <WhatsAppMark size={18} /> : <Icon name={icon(id)} size={18} />}
                </span>
                {count > 0 && <span className="tools-tile__count">{badgeCount(count)}</span>}
                <span className="tools-tile__name">{label(id)}</span>
                <span className="tools-tile__hint">{hint(id)}</span>
              </Link>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
