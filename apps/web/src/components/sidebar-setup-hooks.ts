import type { SidebarItem } from "@dougbot/client";
import { useAuthConfig, usePortalOverview } from "@dougbot/client";
import { portalHere, projectManagementOff } from "@dougbot/client/lib/sidebar-items";
import type { IconName } from "@dougbot/ui";
import { useOrgIfAny } from "./org-context";

/** The tools at the top of the sidebar: the page each opens and its icon. */
export const SIDEBAR_TOOLS = {
  waiting: { to: "/org/$orgId/waiting", icon: "question" },
  portal: { to: "/org/$orgId/portal", icon: "approve" },
  media: { to: "/org/$orgId/media", icon: "image" },
  approvals: { to: "/org/$orgId/approvals", icon: "waiting" },
  proposals: { to: "/org/$orgId/proposals", icon: "bulb" },
  threads: { to: "/org/$orgId/threads", icon: "thread" },
  issues: { to: "/org/$orgId/issues", icon: "issues" },
  kanban: { to: "/org/$orgId/kanban", icon: "table" },
  wiki: { to: "/org/$orgId/wiki", icon: "book" },
  drive: { to: "/org/$orgId/drive", icon: "drive" },
  routines: { to: "/org/$orgId/routines", icon: "routines" },
  calendar: { to: "/org/$orgId/calendar", icon: "calendar" },
  team: { to: "/org/$orgId/team", icon: "agent" },
  taskManager: { to: "/org/$orgId/task-manager", icon: "stageProgress" },
} as const satisfies Record<SidebarItem, { to: string; icon: IconName }>;

/** The two tools that share a row in the list: what waits on me, and the portal where clients approve (ADR 9001). */
export const TOOL_PAIR: readonly SidebarItem[] = ["waiting", "portal"];

/** Whether the workspace has a portal, as every one does on a server that has it (`portalHere`). */
export const usePortalOn = () => portalHere(useOrgIfAny()?.org, useAuthConfig().data?.approvalPortal);

/** Whether this workspace turned Gestão de projetos off: its place leaves the menus (`projectManagementOff`). */
export const useProjectManagementOff = () => projectManagementOff(useOrgIfAny()?.org);

/**
 * A team with no client of the portal (its groups are #general and its HQs: a new workspace) shows its Time before its
 * groups (docs/adr/doug-0055-redesign-vidro.md): the team the onboarding just made is on the first screen. With
 * clients, the mock's Clientes then Time. Unknown while the clients load (the mock's order meanwhile); a read that
 * failed counts as none.
 */
export function useTeamFirst(orgId: string, personal: boolean) {
  const portalOn = usePortalOn();
  const overview = usePortalOverview(orgId, !personal && portalOn);
  return !personal && (!portalOn || overview.isError || overview.data?.clients.length === 0);
}

/** Whether the server generates images and videos from a credit wallet (ADR doug-0011): Mídia is a tool only there. */
export const useMediaOn = () => useAuthConfig().data?.zimMedia === true;

/** Whether installable Mini-Apps are turned on for this server (`LOCAL_APPS`, ADR doug-0133). */
export const useLocalAppsOn = () => useAuthConfig().data?.localApps === true;

/** Whether Douggy Widgets are turned on for this server (`HOME_WIDGETS`, docs/adr/doug-0191-douggy-widgets.md). */
export const useHomeWidgetsOn = () => useAuthConfig().data?.homeWidgets === true;

/** The workspace's tools an admin took out of the sidebar for everyone (Settings › General). */
export const useHiddenTools = (): readonly string[] => useOrgIfAny()?.org.hiddenTools ?? [];

/**
 * The tools this sidebar lists: Portal only where the approval portal is the workspace's, so nothing changes without
 * one, none an admin took out of the workspace (`hidden`), and never Aprovações, which is a tab of "Esperando você"
 * (ADR 0172 addendum): one entry and one count for all that waits on the person.
 */
export const toolsHere = <T extends SidebarItem>(
  ids: readonly T[],
  portal: boolean,
  hidden: readonly string[] = [],
  media = false,
): T[] =>
  ids.filter(
    (id) =>
      id !== "approvals" &&
      // Threads aren't a place of their own (ADR doug-0018): work is in Tarefas, a thread opens from its channel.
      id !== "threads" &&
      (portal || id !== "portal") &&
      (media || id !== "media") &&
      !hidden.includes(id),
  );
