import {
  type AgentGroup,
  type SidebarFolder,
  type SidebarView,
  useAgentGroupAction,
  useAgentGroups,
  useSetSidebarView,
  useSidebarView,
} from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import {
  type ConversationKey,
  deleteFolder,
  FOLDER_LIMIT,
  folderOf,
  folderPart,
  inPartOrder,
  LIST_GROUPINGS,
  type ListGrouping,
  movePart,
  moveToFolder,
  sectorPart,
} from "@dougbot/client/lib/lab-list";
import { can } from "@dougbot/client/lib/permissions";
import { useCallback, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/providers/org";
import { Icon, useToast } from "@/ui";
import { router } from "@/ui/navigation";
import type { RowAction } from "../categories/menus";
import { SectionLabel } from "../home/SectionLabel";
import { useColors, useDirectory, useOrgId } from "../shared/hooks";
import { SheetTitle } from "../shared/PromptForm";
import { ActionList } from "../shared/parts";
import { useSheet } from "../shared/SheetHost";
import { labKeyOf, pinStep } from "./lab-list";
import type { ConversationRow } from "./logic";
import { usePins } from "./pins";

const NO_FOLDERS: SidebarFolder[] = [];
const NO_GROUPS: AgentGroup[] = [];

/** How Todas stands and the way to change it (`STORED.listGrouping`, sectors.ts). */
export interface Arrangement {
  value: ListGrouping;
  set: (grouping: ListGrouping) => void;
}

const GROUPING_ICON = { category: "drive", kind: "members", none: "chat" } as const;

/**
 * The category screen (`app/(app)/conversation-category.tsx`): `id` edits one, none makes one, with `key` already in it.
 */
export const categoryHref = ({ id, key }: { id?: string; key?: ConversationKey }) =>
  id
    ? `/conversation-category?id=${encodeURIComponent(id)}`
    : key
      ? `/conversation-category?key=${encodeURIComponent(key)}`
      : "/conversation-category";

/**
 * The long presses of the lab's list (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26): a row's Fixar no topo,
 * Mover para categoria (or a new one, made on the category screen with the row in it) and Tirar de…, and a category's
 * Editar (its name and conversations, `CategoryEditScreen`) and Excluir. The person's own pins and categories
 * (`SidebarView.pins`, `.folders`), the same on every device. The Doug stays pinned: his row offers no pin. A pinned
 * row shown on Todas also moves one place up or down among the pinned (`shownPins`: their keys as Todas shows them,
 * set by the list as it draws). A sector's chip or part (docs/adr/doug-0045-simple-mode.md, addendum 2026-12-09):
 * Recolher todos, Expandir todos, and for who manages agents Editar setores (`partsMenu`); every part's and Todas' chip
 * also say how Todas stands, "Agrupar por" (addendum 2026-12-18, `arrangeMenu`).
 */
export function useLabMenus(dougId: string | undefined, onToggleMute?: (channelId: string, muted: boolean) => void) {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const { org } = useOrg();
  const shownPins = useRef<readonly string[]>([]);
  const sheet = useSheet();
  const dir = useDirectory();
  const pins = usePins();
  const c = useColors();
  const view = useSidebarView(orgId);
  const folders = view.folders ?? NO_FOLDERS;
  const setView = useSetSidebarView(orgId);
  const setFolders = (change: (now: SidebarFolder[]) => SidebarFolder[]) =>
    setView((now) => ({ ...now, folders: change(now.folders ?? []) }));
  // The team's sectors (ADR 0083): an agent's row moves to another one for who manages agents, the same move the web's
  // list makes when its row is let go on a sector (docs/adr/doug-0045-simple-mode.md, addendum 2026-12-18).
  const groups = useAgentGroups(orgId).data ?? NO_GROUPS;
  const groupAction = useAgentGroupAction(orgId);
  const toast = useToast();
  const movesAgents = can(org, "manage_agents");

  const pickFolder = (key: ConversationKey, title: string) => {
    const now = folderOf(folders, key);
    sheet.open(
      <>
        <SheetTitle title={title} subtitle={t("lab.folders.moveTo")} />
        <ActionList
          items={[
            ...folders
              .filter((f) => f.id !== now?.id)
              .map((f) => ({
                key: f.id,
                icon: "drive" as const,
                label: f.name,
                onPress: () => {
                  sheet.close();
                  setFolders((all) => moveToFolder(all, key, f.id));
                },
              })),
            ...(folders.length < FOLDER_LIMIT
              ? [
                  {
                    key: "new",
                    icon: "plus" as const,
                    label: t("lab.folders.new"),
                    onPress: () => {
                      sheet.close();
                      router.push(categoryHref({ key }));
                    },
                  },
                ]
              : []),
          ]}
        />
      </>,
    );
  };

  const pickSector = (agentId: string, name: string) => {
    const now = groups.find((g) => g.agentIds.includes(agentId)) ?? null;
    const moveTo = (groupId: string | null) => {
      sheet.close();
      const to = groups.find((g) => g.id === groupId);
      groupAction.mutate(
        { type: "move", agentId, groupId },
        {
          onSuccess: () =>
            toast({
              title: to
                ? t("agentGroups.moved", { name, group: to.name })
                : t("agentGroups.movedOut", { name, group: now?.name ?? "" }),
              icon: "check",
            }),
          onError: (e) => toast({ title: errorText(t, e), icon: "x" }),
        },
      );
    };
    sheet.open(
      <>
        <SheetTitle title={name} subtitle={t("lab.sectors.moveTo")} />
        <ActionList
          items={[
            ...groups
              .filter((g) => g.id !== now?.id)
              .map((g) => ({ key: g.id, icon: "members" as const, label: g.name, onPress: () => moveTo(g.id) })),
            ...(now
              ? [{ key: "none", icon: "x" as const, label: t("agentGroups.none"), onPress: () => moveTo(null) }]
              : []),
          ]}
        />
      </>,
    );
  };

  const nameOf = useCallback(
    (r: ConversationRow) =>
      r.kind === "channel" ? r.displayName || `#${r.name}` : r.kind === "dm" ? dir.nameOf(r.with) : "",
    [dir.nameOf],
  );
  const rowActions = (r: ConversationRow): RowAction[] => {
    const key = labKeyOf(r);
    if (!key || (r.kind !== "channel" && r.kind !== "dm")) return [];
    const doug = r.kind === "dm" && r.with.type === "agent" && r.with.id === dougId;
    const kind = r.kind === "channel" ? "channels" : r.with.type === "agent" ? "agents" : "people";
    const id = r.kind === "channel" ? r.channelId : r.with.id;
    const pinned = pins.isPinned(kind, id);
    const inFolder = folderOf(folders, key);
    const step = (by: -1 | 1) => (pinned ? pinStep(pins.order, shownPins.current, key, by) : null);
    const up = step(-1);
    const down = step(1);
    const actions: RowAction[] = [
      ...(doug
        ? []
        : [
            {
              key: "pin",
              icon: "pin" as const,
              symbol: pinned ? ("pin.slash" as const) : ("pin" as const),
              label: pinned ? t("sidebarPins.unpin") : t("sidebarPins.pin"),
              run: () => pins.toggle(kind, id),
            },
          ]),
      ...(up !== null
        ? [
            {
              key: "pin-up",
              icon: "up" as const,
              symbol: "arrow.up" as const,
              label: t("mobile.chats.pins.moveUp"),
              run: () => pins.move(key, up),
            },
          ]
        : []),
      ...(down !== null
        ? [
            {
              key: "pin-down",
              icon: "down" as const,
              symbol: "arrow.down" as const,
              label: t("mobile.chats.pins.moveDown"),
              run: () => pins.move(key, down),
            },
          ]
        : []),
      {
        key: "folder",
        icon: "drive" as const,
        symbol: "folder" as const,
        label: t("lab.folders.moveTo"),
        run: () => pickFolder(key, nameOf(r)),
      },
      ...(r.kind === "dm" && r.with.type === "agent" && movesAgents && groups.length > 0
        ? [
            {
              key: "sector",
              icon: "members" as const,
              symbol: "square.stack.3d.up" as const,
              label: t("lab.sectors.moveTo"),
              run: () => pickSector(id, nameOf(r)),
            },
          ]
        : []),
      ...(inFolder
        ? [
            {
              key: "out",
              icon: "x" as const,
              symbol: "folder.badge.minus" as const,
              label: t("lab.folders.takeOut", { name: inFolder.name }),
              run: () => setFolders((all) => moveToFolder(all, key, null)),
            },
          ]
        : []),
      ...(r.kind === "channel" && onToggleMute
        ? [
            {
              key: "mute",
              icon: "mute" as const,
              symbol: r.muted ? ("bell" as const) : ("bell.slash" as const),
              label: t(r.muted ? "mobile.chats.swipe.unmute" : "mobile.chats.swipe.mute"),
              run: () => onToggleMute(r.channelId, !r.muted),
            },
          ]
        : []),
    ];
    return actions;
  };
  const rowMenu = (r: ConversationRow) => {
    const actions = rowActions(r);
    if (actions.length === 0) return;
    sheet.open(
      <>
        <SheetTitle title={nameOf(r)} />
        <ActionList
          items={actions.map((a) => ({
            key: a.key,
            icon: a.icon,
            label: a.label,
            onPress: () => {
              // Moving to a category or a sector opens its own sheet in place of this one.
              if (a.key !== "folder" && a.key !== "sector") sheet.close();
              a.run();
            },
          }))}
        />
      </>,
    );
  };
  /**
   * A category or a sector one place up or down among the ones the list shows (`shownOrder`, set by the list as it
   * draws): what the web does by dragging its title (addendum 2026-12-25), saved for every device.
   */
  const shownOrder = useRef<readonly string[]>([]);
  const orderSteps = (id: string) => {
    const shown = shownOrder.current;
    const at = shown.indexOf(id);
    if (at < 0) return [];
    const next = (now: SidebarView, to: number) =>
      movePart(
        inPartOrder(
          [...(now.folders ?? []).map((f) => folderPart(f.id)), ...groups.map((g) => sectorPart(g.id))],
          (x) => x,
          now.partOrder,
        ),
        shown,
        id,
        to,
      );
    const step = (to: number) => () => {
      sheet.close();
      if (!next(view, to)) return;
      setView((now) => {
        const partOrder = next(now, to);
        return partOrder ? { ...now, partOrder } : now;
      });
    };
    return [
      ...(at > 0
        ? [{ key: "up", icon: "up" as const, label: t("mobile.chats.pins.moveUp"), onPress: step(at - 1) }]
        : []),
      ...(at < shown.length - 1
        ? [{ key: "down", icon: "down" as const, label: t("mobile.chats.pins.moveDown"), onPress: step(at + 1) }]
        : []),
    ];
  };
  const folderMenu = (folder: SidebarFolder) =>
    sheet.open(
      <>
        <SheetTitle title={folder.name} />
        <ActionList
          items={[
            {
              key: "edit",
              icon: "pen",
              label: t("lab.folders.edit"),
              onPress: () => {
                sheet.close();
                router.push(categoryHref({ id: folder.id }));
              },
            },
            ...orderSteps(folderPart(folder.id)),
            {
              key: "delete",
              icon: "trash",
              danger: true,
              label: t("lab.folders.delete"),
              onPress: () => {
                sheet.close();
                setFolders((all) => deleteFolder(all, folder.id));
              },
            },
          ]}
        />
      </>,
    );
  const newFolder = () => router.push(categoryHref({}));
  /**
   * A sector's chip or part held (or "Outras conversas"): close or open every part, and for who manages agents the
   * sector's own screen (`sectorId`), or Equipe from "Outras conversas", where the sectors are.
   */
  const groupingChoices = (arrange: Arrangement) => (
    <>
      <SectionLabel text={t("lab.arrange.groupBy")} />
      <ActionList
        items={LIST_GROUPINGS.map((g) => ({
          key: `group-${g}`,
          icon: GROUPING_ICON[g],
          label: t(`lab.arrange.group.${g}`),
          trailing: arrange.value === g ? <Icon name="check" size={20} color={c.agent} /> : undefined,
          onPress: () => {
            sheet.close();
            arrange.set(g);
          },
        }))}
      />
    </>
  );
  /** Todas' chip held: how the list stands (`arrange`). */
  const arrangeMenu = (arrange: Arrangement) =>
    sheet.open(
      <>
        <SheetTitle title={t("lab.arrange.title")} />
        {groupingChoices(arrange)}
      </>,
    );
  const partsMenu = (
    title: string,
    all: (open: boolean) => void,
    sectorId?: string,
    arrange?: Arrangement,
    partId?: string,
  ) =>
    sheet.open(
      <>
        <SheetTitle title={title} />
        <ActionList
          items={[
            ...(partId ? orderSteps(partId) : []),
            {
              key: "close",
              icon: "shrink",
              label: t("sidebarAgents.collapseAll"),
              onPress: () => {
                sheet.close();
                all(false);
              },
            },
            {
              key: "open",
              icon: "expand",
              label: t("sidebarAgents.expandAll"),
              onPress: () => {
                sheet.close();
                all(true);
              },
            },
            ...(can(org, "manage_agents")
              ? [
                  {
                    key: "edit",
                    icon: "members" as const,
                    label: t("lab.sectors.edit"),
                    onPress: () => {
                      sheet.close();
                      router.push(sectorId ? `/sector/${sectorId}` : "/team");
                    },
                  },
                ]
              : []),
          ]}
        />
        {arrange ? groupingChoices(arrange) : null}
      </>,
    );

  // One function for every render (the rows are memoized), always running the latest menu.
  const latest = useRef({ rowMenu, rowActions });
  latest.current = { rowMenu, rowActions };
  const openRowMenu = useCallback((r: ConversationRow) => latest.current.rowMenu(r), []);
  const rowActionsOf = useCallback((r: ConversationRow) => latest.current.rowActions(r), []);
  return {
    folders,
    partOrder: view.partOrder,
    openRowMenu,
    rowActionsOf,
    folderMenu,
    newFolder,
    nameOf,
    partsMenu,
    arrangeMenu,
    shownPins,
    shownOrder,
  };
}
