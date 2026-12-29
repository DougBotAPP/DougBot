import {
  type Dashboard,
  useDashboards,
  useDeleteDashboard,
  useSetHomeDashboard,
  useUpdateDashboard,
} from "@dougbot/client";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Alert } from "react-native";
import { useToast } from "@/ui";
import { router } from "@/ui/navigation";
import { useFailed } from "../routines/hooks";
import { type MenuItem as ActionMenuItem, useActionMenu } from "../shared/ActionMenu";
import { useOrgId } from "../shared/hooks";
import { pickOne } from "../shared/PickerSheet";
import { goBack, successHaptic } from "../shared/parts";
import { type BoardMenuKey, boardMenuKeys, HOME } from "./logic";

type MenuItem = ActionMenuItem & { key: BoardMenuKey | "add" | "newBoard" };

/**
 * A board's "…" (ADR 0135): Use on Home or Remove from Home (§18), Organize, Share, Rename, Pin to the top or Unpin,
 * and Delete (with a confirmation), only what the viewer may do. As the routines' menu: the system's action sheet on
 * iOS, the app's own list in a sheet on Android (the screen hosts it: `SheetHostProvider`). Called before the board
 * loads: it offers nothing until then. Dashboards' "Editar" adds New widget first (`add`) and New dashboard last
 * (`newBoard`), and stays on its pages when the board is deleted (`onDeleted`, else the screen goes back).
 */
export function useBoardMenu(
  board: Dashboard | undefined,
  more: { add?: () => void; newBoard?: () => void; onDeleted?: () => void } = {},
) {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const toast = useToast();
  const failed = useFailed();
  const showMenu = useActionMenu();
  const update = useUpdateDashboard(orgId);
  const remove = useDeleteDashboard(orgId);
  const list = useDashboards(orgId);
  const setHome = useSetHomeDashboard(orgId);
  if (!board) return { any: false, open: () => {}, label: t("widgets.menu.label") };
  const home = board.kind === "home";
  const chosen = list.data?.homeDashboardId ?? null;
  const onHome = home ? !chosen : chosen === board.id;
  const showOnHome = (id: string | null) =>
    setHome.mutate(id, {
      onSuccess: () => {
        successHaptic();
        if (id) toast({ title: t("dashboards.onHomeDone") });
      },
      onError: failed,
    });
  const title = home ? t("dashboards.home") : board.title;
  const setPinned = (pinned: boolean) =>
    update.mutate(
      { dashboardId: board.id, pinned },
      {
        onSuccess: () => {
          successHaptic();
          toast({ title: pinned ? t("mobile.dashboards.pinned") : t("mobile.dashboards.unpinned") });
        },
        onError: failed,
      },
    );
  const confirmDelete = () =>
    Alert.alert(
      t("dashboards.delete.title", { title }),
      t("common.joinSentences", { a: t("dashboards.delete.text"), b: t("common.cantUndo") }),
      [
        { text: t("mobile.common.cancel"), style: "cancel" },
        {
          text: t("dashboards.delete.confirm"),
          style: "destructive",
          onPress: () =>
            remove.mutate(board.id, {
              onSuccess: () => {
                successHaptic();
                toast({ title: t("dashboards.delete.done", { title }) });
                if (more.onDeleted) more.onDeleted();
                else goBack();
              },
              onError: failed,
            }),
        },
      ],
    );
  const all: Record<BoardMenuKey, Omit<MenuItem, "key">> = {
    home: { icon: "home", label: t("dashboards.useOnHome"), run: () => showOnHome(home ? null : board.id) },
    unhome: { icon: "home", label: t("dashboards.stopOnHome"), run: () => showOnHome(null) },
    organize: {
      icon: "list",
      label: t("widgets.organize.start"),
      run: () => router.push(`/board-organize/${home ? HOME : board.id}`),
    },
    share: { icon: "share", label: t("dashboards.share.action"), run: () => router.push(`/board-share/${board.id}`) },
    edit: { icon: "pen", label: t("dashboards.rename"), run: () => router.push(`/board-edit/${board.id}`) },
    pin: { icon: "pin", label: t("dashboards.pinTop"), run: () => setPinned(true) },
    unpin: { icon: "pin", label: t("dashboards.unpin"), run: () => setPinned(false) },
    delete: { icon: "trash", label: t("dashboards.delete.action"), danger: true, run: confirmDelete },
  };
  const items: MenuItem[] = [
    ...(more.add ? [{ key: "add" as const, icon: "plus" as const, label: t("widgets.add.label"), run: more.add }] : []),
    ...boardMenuKeys(board, onHome).map((key) => ({ key, ...all[key] })),
    ...(more.newBoard
      ? [{ key: "newBoard" as const, icon: "chart" as const, label: t("dashboards.new"), run: more.newBoard }]
      : []),
  ];
  const open = () => showMenu(title, items);
  return { any: items.length > 0, open, label: t("widgets.menu.label") };
}

/** One choice of a pick menu: its word, a second line (an agent's role), and what goes before it on Android. */
export interface PickItem<K extends string> {
  key: K;
  label: string;
  hint?: string | null;
  leading?: ReactNode;
}

/**
 * A pick list from a form row ("Who looks after it", "Format"), in the app's picker on both systems: each choice with
 * what goes before it (a kind's glyph, a face), its second line, and the check on the current one.
 */
export function usePickMenu() {
  return function open<K extends string>(
    title: string,
    items: readonly PickItem<K>[],
    value: K | null,
    onPick: (key: K) => void,
  ) {
    if (items.length === 0) return;
    void pickOne({
      title,
      value,
      options: items.map((i) => ({
        key: i.key,
        label: i.label,
        ...(i.hint ? { sub: i.hint } : {}),
        ...(i.leading ? { leading: { kind: "node" as const, node: i.leading } } : {}),
      })),
    }).then((key) => {
      const item = items.find((i) => i.key === key);
      if (item) onPick(item.key);
    });
  };
}
