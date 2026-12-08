import { type SidebarFolder, useSetSidebarView, useSidebarView } from "@dougbot/client";
import { type ConversationKey, deleteFolder, FOLDER_LIMIT, folderOf, moveToFolder } from "@dougbot/client/lib/lab-list";
import { useCallback, useRef } from "react";
import { useTranslation } from "react-i18next";
import { router } from "@/ui/navigation";
import type { RowAction } from "../categories/menus";
import { useDirectory, useOrgId } from "../shared/hooks";
import { SheetTitle } from "../shared/PromptForm";
import { ActionList } from "../shared/parts";
import { useSheet } from "../shared/SheetHost";
import { labKeyOf } from "./lab-list";
import type { ConversationRow } from "./logic";
import { usePins } from "./pins";

const NO_FOLDERS: SidebarFolder[] = [];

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
 * (`SidebarView.pins`, `.folders`), the same on every device. The Doug stays pinned: his row offers no pin.
 */
export function useLabMenus(dougId: string | undefined, onToggleMute?: (channelId: string, muted: boolean) => void) {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const sheet = useSheet();
  const dir = useDirectory();
  const pins = usePins();
  const folders = useSidebarView(orgId).folders ?? NO_FOLDERS;
  const setView = useSetSidebarView(orgId);
  const setFolders = (change: (now: SidebarFolder[]) => SidebarFolder[]) =>
    setView((now) => ({ ...now, folders: change(now.folders ?? []) }));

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

  const nameOf = (r: ConversationRow) =>
    r.kind === "channel" ? r.displayName || `#${r.name}` : r.kind === "dm" ? dir.nameOf(r.with) : "";
  const rowActions = (r: ConversationRow): RowAction[] => {
    const key = labKeyOf(r);
    if (!key || (r.kind !== "channel" && r.kind !== "dm")) return [];
    const doug = r.kind === "dm" && r.with.type === "agent" && r.with.id === dougId;
    const kind = r.kind === "channel" ? "channels" : r.with.type === "agent" ? "agents" : "people";
    const id = r.kind === "channel" ? r.channelId : r.with.id;
    const pinned = pins.isPinned(kind, id);
    const inFolder = folderOf(folders, key);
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
      {
        key: "folder",
        icon: "drive" as const,
        symbol: "folder" as const,
        label: t("lab.folders.moveTo"),
        run: () => pickFolder(key, nameOf(r)),
      },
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
              // Moving to a category opens its own sheet in place of this one.
              if (a.key !== "folder") sheet.close();
              a.run();
            },
          }))}
        />
      </>,
    );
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

  // One function for every render (the rows are memoized), always running the latest menu.
  const latest = useRef({ rowMenu, rowActions });
  latest.current = { rowMenu, rowActions };
  const openRowMenu = useCallback((r: ConversationRow) => latest.current.rowMenu(r), []);
  const rowActionsOf = useCallback((r: ConversationRow) => latest.current.rowActions(r), []);
  return { folders, openRowMenu, rowActionsOf, folderMenu, newFolder, nameOf };
}
