import { keys, useAgentGroups, useChannels, useDms, useSetSidebarView, useSidebarView } from "@dougbot/client";
import { opensDm } from "@dougbot/client/lib/audience";
import { type PinKind, SIDEBAR_VIEW_DEFAULT, sidebarPins } from "@dougbot/client/lib/sidebar-view";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import type { MenuEntry } from "@/lib/context-menu";
import { useToast } from "@/lib/toast";
import { useDirectory } from "./useDirectory";

/**
 * "Fixar no topo" (pins inside each sidebar section): what is pinned (on day one the person's own agents) and the menu
 * item that pins or unpins a row. Saved per person (`…/me/sidebar/view`). In the lab's sidebar the pinned are a strip
 * of faces in the person's own order (`order`), changed by `move`, `pinAt` and `unpin`.
 */
export function useSidebarPins() {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const toast = useToast();
  const view = useSidebarView(org.id);
  // Until the person's own view arrives, nothing is pinned: never a day-one roster that the real one then replaces.
  // Read from the view itself (the query's default stands in until it comes), never from the cache outside a
  // subscription: the React Compiler keeps such a read, and the pins then never showed.
  const viewFailed = useQueryClient().getQueryState(keys.sidebarView(org.id))?.status === "error";
  const viewLoading = view === SIDEBAR_VIEW_DEFAULT && !viewFailed;
  const setView = useSetSidebarView(org.id);
  const dir = useDirectory(org.id);
  const dms = useDms(org.id).data;
  const groups = useAgentGroups(org.id).data;
  const channels = useChannels(org.id).data;
  const controls = sidebarPins({
    view,
    setView,
    agents: dir.agents.filter(opensDm),
    me: me.user.id,
    dms,
    groups,
    loading: viewLoading,
    people: dir.members.map((m) => m.userId),
    channels: channels?.filter((c) => c.isMember).map((c) => c.id),
    full: (kind) => toast.show(t(`sidebarPins.full.${kind}`), "info"),
  });
  return {
    view,
    setView,
    ...controls,
    /** "Fixar no topo" / "Tirar do topo" for a row's menus. */
    entry: (kind: PinKind, id: string): MenuEntry => ({
      kind: "item",
      id: "pin",
      label: controls.isPinned(kind, id) ? t("sidebarPins.unpin") : t("sidebarPins.pin"),
      icon: "pin",
      run: () => controls.toggle(kind, id),
    }),
  };
}
