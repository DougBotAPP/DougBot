import {
  PERSONAL_SIDEBAR_ITEMS,
  PERSONAL_SIDEBAR_SECTIONS,
  SIDEBAR_ITEMS,
  SIDEBAR_SECTIONS,
  type SidebarItem,
  type SidebarItems,
  type SidebarPlace,
  sidebarToolOrderOf,
  WORKSPACE_TOOLS as tools,
} from "@dougbot/tokens/sidebar";

export {
  PERSONAL_SIDEBAR_ITEMS,
  PERSONAL_SIDEBAR_SECTIONS,
  SIDEBAR_COUNTED,
  SIDEBAR_ITEMS,
  SIDEBAR_SECTIONS,
  type WorkspaceTool,
} from "@dougbot/tokens/sidebar";

/** Where each tool goes for someone who never moved it. */
export const SIDEBAR_DEFAULTS: Record<SidebarItem, SidebarPlace> = {
  waiting: "auto",
  // Listed only where the server has an approval portal (ADR 9001): the apps leave it out elsewhere.
  portal: "always",
  // Listed only where the server generates media (ADR doug-0011). DougBot keeps the list to the five the team opens
  // all day (Início, Portal, Revisão, Tarefas, Configurações): Mídia, Threads and Drive start in the tools' grid.
  media: "more",
  approvals: "auto",
  proposals: "more",
  threads: "more",
  issues: "always",
  // Boards (docs/adr/doug-0050-boards.md): the team's shared plan, in sight from the start.
  kanban: "always",
  wiki: "more",
  drive: "more",
  routines: "more",
  calendar: "more",
  // DougBot: in More; the agents' list already ends with "Mais N agentes na Equipe".
  team: "more",
  taskManager: "more",
};

/** Personal workspaces keep media in sight and start the team's task tools in More (ADR 0159). */
export const PERSONAL_SIDEBAR_DEFAULTS: Record<SidebarItem, SidebarPlace> = {
  ...SIDEBAR_DEFAULTS,
  media: "always",
  issues: "more",
  kanban: "more",
};

/** Where each tool goes by default in a workspace of this mode (`personal`: ADR 0159). */
export const sidebarDefaults = (personal = false) => (personal ? PERSONAL_SIDEBAR_DEFAULTS : SIDEBAR_DEFAULTS);

/** Approvals shares the Waiting tab, so it has no separate visibility switch. */
export const WORKSPACE_TOOLS = tools.filter((id) => id !== "approvals");

type ToolsOf = { hiddenTools?: string[]; portal?: boolean; portalEmbedded?: boolean; projectManagement?: boolean };

/**
 * Whether the workspace turned Gestão de projetos off (docs/adr/doug-0228-project-management-switch.md): its place
 * leaves the menus, and its address says it is off instead of "Em breve". `portalHere` is false there too.
 */
export const projectManagementOff = (org: ToolsOf | null | undefined) => org?.projectManagement === false;

/**
 * Whether the workspace has a portal: every one does (docs/adr/doug-0214-every-workspace-has-gestao.md), unless the
 * server has none (`AuthConfig.approvalPortal`) or is an older one, which kept a single portal for one workspace. The
 * one check the web and the phone app read: where it is false Gestão says "Em breve" (no data, no count), and what
 * only the portal fills doesn't show (the clients' change requests, a client's portal link).
 */
export const portalHere = (org: ToolsOf | null | undefined, serverHasOne: boolean | undefined) =>
  serverHasOne === true && org?.portal !== false;

/**
 * Whether this workspace's portal is kept by the server itself, so its clients and their links are managed here, and
 * not at a bridge, which one workspace of a server may use. An older server says it for the whole server alone.
 */
export const portalEmbeddedHere = (org: ToolsOf | null | undefined, serverKeepsIt: boolean | undefined) =>
  org?.portalEmbedded ?? serverKeepsIt === true;

/** The tools' default order in a workspace of this mode: the list's and More's. */
export const sidebarItemOrder = (personal = false) => (personal ? PERSONAL_SIDEBAR_ITEMS : SIDEBAR_ITEMS);

/** The sections' default order in a workspace of this mode. */
export const sidebarSections = (personal = false) => (personal ? PERSONAL_SIDEBAR_SECTIONS : SIDEBAR_SECTIONS);

/** `order` with `section` (a section or a tool) moved one place up (-1) or down (+1); the same order at an end. */
export function moveSection<T extends string>(order: readonly T[], section: T, by: -1 | 1): T[] {
  const next = [...order];
  const i = next.indexOf(section);
  const j = i + by;
  if (i < 0 || j < 0 || j >= next.length) return next;
  [next[i], next[j]] = [next[j] as T, section];
  return next;
}

/**
 * The saved order as this build can show it: only the tools it knows, then any the order lacks (in the mode's default
 * order). A tab left open across a deploy reads a newer server's tools, and a tool it has no page for would break the
 * sidebar.
 */
export const knownToolOrder = (saved: readonly SidebarItem[], personal = false) =>
  sidebarToolOrderOf(saved, sidebarItemOrder(personal));

export const sameOrder = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** `order` with `item` put just before or after `target`; the same order when either isn't in it or they're one. */
export function placeTool(
  order: readonly SidebarItem[],
  item: SidebarItem,
  target: SidebarItem,
  where: "before" | "after",
): SidebarItem[] {
  if (item === target || !order.includes(item) || !order.includes(target)) return [...order];
  const rest = order.filter((x) => x !== item);
  rest.splice(rest.indexOf(target) + (where === "after" ? 1 : 0), 0, item);
  return rest;
}

/**
 * `item` one place up (-1) or down (+1) among the tools `shown` in the list: past its neighbour there, whatever sits
 * in More between them. The same order at an end.
 */
export function moveShownTool(
  order: readonly SidebarItem[],
  shown: readonly SidebarItem[],
  item: SidebarItem,
  by: -1 | 1,
): SidebarItem[] {
  const index = shown.indexOf(item);
  const target = index < 0 ? undefined : shown[index + by];
  return target ? placeTool(order, item, target, by < 0 ? "before" : "after") : [...order];
}

/** Where a tool shows: the person's choice, else the default of the workspace's mode. */
export const sidebarPlace = (items: SidebarItems | undefined, item: SidebarItem, personal = false): SidebarPlace =>
  items?.[item] ?? sidebarDefaults(personal)[item];

/** In the list, else in More: `always`, or `auto` while its count is above zero. */
export const inSidebarList = (place: SidebarPlace, count: number) =>
  place === "always" || (place === "auto" && count > 0);

/**
 * The choices with one tool moved. One put back on its default (the mode's) is dropped, so `{}` is the default, and a
 * workspace that changes mode shows its new defaults for every tool the person never moved.
 */
export function withSidebarPlace(
  items: SidebarItems | undefined,
  item: SidebarItem,
  place: SidebarPlace,
  personal = false,
): SidebarItems {
  const next = { ...items };
  if (place === sidebarDefaults(personal)[item]) delete next[item];
  else next[item] = place;
  return next;
}
