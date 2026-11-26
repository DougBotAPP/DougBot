import { type SidebarFolder, useSetSidebarView, useSidebarView } from "@dougbot/client";
import {
  addFolder,
  type ConversationKey,
  deleteFolder,
  folderOf,
  moveToFolder,
  renameFolder,
} from "@dougbot/client/lib/lab-list";
import { useCallback, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { RowAction } from "../categories/menus";
import { useDirectory, useOrgId } from "../shared/hooks";
import { PromptForm, SheetTitle } from "../shared/PromptForm";
import { ActionList } from "../shared/parts";
import { useSheet } from "../shared/SheetHost";
import { labKeyOf } from "./lab-list";
import type { ConversationRow } from "./logic";
import { usePins } from "./pins";

const NO_FOLDERS: SidebarFolder[] = [];

/** A new category's id: short and random, as the web's. */
const newFolderId = () => Math.random().toString(36).slice(2, 14);

/**
 * The long presses of the lab's list (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26): a row's Fixar no topo,
 * Mover para categoria (or a new one) and Tirar de…, and a category's Renomear and Excluir. The person's own pins and
 * categories (`SidebarView.pins`, `.folders`), the same on every device. The Doug stays pinned: his row offers no pin.
 */
export function useLabMenus(dougId: string | undefined) {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const sheet = useSheet();
  const dir = useDirectory();
  const pins = usePins();
  const folders = useSidebarView(orgId).folders ?? NO_FOLDERS;
  const setView = useSetSidebarView(orgId);
  const setFolders = (change: (now: SidebarFolder[]) => SidebarFolder[]) =>
    setView((now) => ({ ...now, folders: change(now.folders ?? []) }));

  const nameFolder = (title: string, initial: string, save: (name: string) => void) =>
    sheet.open(
      <PromptForm
        title={title}
        placeholder={t("lab.folders.placeholder")}
        submitLabel={t("common.save")}
        initial={initial}
        onSubmit={(name) => {
          save(name);
          sheet.close();
        }}
      />,
    );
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
            {
              key: "new",
              icon: "plus" as const,
              label: t("lab.folders.new"),
              onPress: () =>
                nameFolder(t("lab.folders.new"), "", (name) =>
                  setFolders((all) => addFolder(all, name, newFolderId(), key) ?? all),
                ),
            },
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
              key: "rename",
              icon: "pen",
              label: t("lab.folders.rename"),
              onPress: () =>
                nameFolder(t("lab.folders.rename"), folder.name, (name) =>
                  setFolders((all) => renameFolder(all, folder.id, name)),
                ),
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
  const newFolder = () =>
    nameFolder(t("lab.folders.new"), "", (name) => setFolders((all) => addFolder(all, name, newFolderId()) ?? all));

  // One function for every render (the rows are memoized), always running the latest menu.
  const latest = useRef({ rowMenu, rowActions });
  latest.current = { rowMenu, rowActions };
  const openRowMenu = useCallback((r: ConversationRow) => latest.current.rowMenu(r), []);
  const rowActionsOf = useCallback((r: ConversationRow) => latest.current.rowActions(r), []);
  return { folders, openRowMenu, rowActionsOf, folderMenu, newFolder, nameOf };
}
