import {
  MISSIONS_WAITING_COUNT,
  useCalendar,
  useMissionList,
  useNotificationCount,
  useOverview,
  useRoutines,
  useTaskManager,
  useTasksUnread,
  useWhatsApp,
  useWhatsAppChats,
} from "@dougbot/client";
import { type ToolTile, toolTilesHere } from "@dougbot/client/lib/places";
import { badgeCount } from "@dougbot/client/lib/unread";
import { Icon, PageHeader } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { useMemo } from "react";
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

/** After the mock's eight, under "Mais": the tools the mock's Ferramentas doesn't show on its first screen. */
const MORE = new Set<ToolTile>(["kanban", "wiki", "taskManager", "proposals", "notifications", "memory"]);
/** The mock's names for the tiles that had another one in the old sidebar (Rotinas, Arquivos, Agenda, Time). */
const MOCK_NAMES = new Set<ToolTile>(["routines", "drive", "calendar", "team"]);
/** How often the tiles' live lines ask again while the page is open (the task manager's own pace is 3 s). */
const LIVE_MS = 30_000;

/** Today, from its first to its last moment, in this computer's day. */
function today() {
  const from = new Date();
  from.setHours(0, 0, 0, 0);
  const to = new Date(from);
  to.setDate(to.getDate() + 1);
  return { from: from.toISOString(), to: to.toISOString() };
}

/**
 * Ferramentas (docs/adr/doug-0055-redesign-vidro.md): every tool that had a row in the old sidebar, as a glass tile with
 * its name as the mock gives it, a line that says what is live in it ("4 fazendo agora", "6 automáticas", "2 hoje",
 * "6 agentes · 5 pessoas", or what it is for while nothing is), and a count where something waits in it. Nothing left
 * the app: the five places are on top, the rest is here, and the technical settings are in Ajustes › Desenvolvedor.
 */
export function ToolsPage() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const hidden = useHiddenTools();
  const media = useMediaOn();
  const whatsapp = useWhatsApp(org.id).data;
  const whatsappOn = !!whatsapp?.on && (whatsapp.manage || whatsapp.accounts.length > 0);
  const tiles = toolTilesHere(hidden, { media, whatsapp: whatsappOn });
  // The first tiles close in pairs, as the mock's two columns: where one is left alone (Mídia off leaves Time so), it
  // opens "Mais" instead.
  const top = tiles.filter((id) => !MORE.has(id));
  const rest = tiles.filter((id) => MORE.has(id));
  const lone = top.length % 2 === 1 && rest.length > 0 ? top.slice(-1) : [];
  const first = top.slice(0, top.length - lone.length);
  const more = [...lone, ...rest];
  const unread = useNotificationCount(org.id).data?.unread ?? 0;
  const overview = useOverview(org.id).data;
  const proposals = overview?.proposalsWaitingForMe ?? 0;
  const missions = useMissionList(org.id, MISSIONS_WAITING_COUNT).data?.counts.waitingYou ?? 0;
  // Tarefas counts what waits on me there (missions for my ok, tasks with something I haven't read); WhatsApp, its
  // conversations with messages nobody read yet (the number this person sees first), as the mock's tiles ("9", "4").
  const tasksNew = useTasksUnread(org.id).unread;
  const firstNumber = whatsappOn ? (whatsapp?.accounts[0]?.id ?? null) : null;
  const chats = useWhatsAppChats(org.id, firstNumber).data?.pages.flatMap((p) => p.chats) ?? [];
  const counts: Partial<Record<ToolTile, number>> = {
    notifications: unread,
    proposals,
    issues: missions + tasksNew,
    whatsapp: chats.filter((c) => c.unread > 0).length,
  };
  const tasks = useTaskManager(org.id, { pollMs: LIVE_MS });
  const working = tasks.data?.tasks.length ?? 0;
  const routines = useRoutines(org.id);
  const automatic = (routines.data ?? []).filter((r) => r.active).length;
  const day = useMemo(today, []);
  const calendar = useCalendar(org.id, day.from, day.to);
  const agenda = calendar.data;
  const todayCount = (agenda?.events.length ?? 0) + (agenda?.reminders?.length ?? 0);
  const label = (id: ToolTile) =>
    id === "whatsapp"
      ? "WhatsApp"
      : id === "notifications"
        ? t("shell.notifications")
        : id === "memory"
          ? t("places.memory.title")
          : MOCK_NAMES.has(id)
            ? t(`places.tiles.${id as "routines" | "drive" | "calendar" | "team"}`)
            : t(`shell.${id}`);
  // What is live in it, else what it is for, in a few words as the mock's tiles (one line, never cut).
  // Nothing while its numbers load: never "nenhuma ligada" or "nada hoje" before the answer (an empty line keeps the
  // tile's height).
  const hint = (id: ToolTile): string => {
    if ((id === "issues" && tasks.isLoading) || (id === "routines" && routines.isLoading)) return "";
    if (id === "calendar" && calendar.isLoading) return "";
    if (id === "issues")
      return working > 0 ? t("places.tiles.doing", { count: working }) : t("places.tiles.issuesIdle");
    if (id === "routines")
      return automatic > 0 ? t("places.tiles.auto", { count: automatic }) : t("places.tiles.routinesIdle");
    if (id === "calendar")
      return todayCount > 0 ? t("places.tiles.today", { count: todayCount }) : t("places.tiles.calendarIdle");
    if (id === "team")
      return overview
        ? `${t("places.tiles.agents", { count: overview.agents })} · ${t("places.tiles.people", { count: overview.people })}`
        : "";
    return t(`places.tiles.${id}Hint`);
  };
  const icon = (id: Exclude<ToolTile, "whatsapp">) =>
    id === "notifications" ? "bell" : id === "memory" ? "star" : SIDEBAR_TOOLS[id].icon;
  const tile = (id: ToolTile) => {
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
  };
  return (
    <div className="page tools-page">
      <PageHeader
        title={t("places.tools")}
        meta={t("places.toolsLead")}
        actions={
          // The phone's small search beside the title (phone.html); hidden on a wide window (vidro.css).
          <button
            type="button"
            className="vd-home-search vd-pill"
            aria-label={t("places.search")}
            onClick={openPalette}
          >
            <Icon name="search" size={14} />
            <span>{t("places.searchShort")}</span>
          </button>
        }
      />
      <ul className="tools-grid">{first.map(tile)}</ul>
      {more.length > 0 && (
        <>
          <h2 className="vd-label tools-more">{t("shell.more")}</h2>
          <ul className="tools-grid">{more.map(tile)}</ul>
        </>
      )}
    </div>
  );
}
