import { useNavigationContainerRef } from "expo-router";
import { useCallback } from "react";
import { recordAction } from "@/lib/breadcrumbs";
import { useOrg } from "@/providers/org";
import { haptics } from "@/ui";
import type { ResolvedPlace } from "../shell/places";
import { goToPlace } from "./navigate";
import { CHATS_ROUTE } from "./where";

/** The press on a place, in the rail or in the book's bar (`goToPlace`). */
export function useGoToPlace(keepPage: boolean) {
  const container = useNavigationContainerRef();
  const owner = useOrg().org?.id ?? "";
  return useCallback(
    (place: ResolvedPlace) => {
      haptics.selection();
      recordAction("Tabs", "select");
      goToPlace(container, place.route, place.route === CHATS_ROUTE ? "/" : `/${place.route}`, keepPage, owner);
    },
    [container, keepPage, owner],
  );
}
