import { type EventSubscription, requireOptionalNativeModule } from "expo";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Platform } from "react-native";
import { touched } from "@/ui/last-touch";
import { router } from "@/ui/navigation";
import { useTabPlaceMeta } from "../shell/useTabPlaces";
import { setListHidden } from "./list-hidden";
import { useGoToPlace } from "./useGoToPlace";

const module =
  Platform.OS === "ios"
    ? requireOptionalNativeModule<{
        set: (keys: { id: string; input: string; title: string }[]) => Promise<void>;
        addListener: (event: "key", listener: (event: { id: string }) => void) => EventSubscription;
      }>("DeskKeys")
    : null;

/**
 * An iPad's keyboard (docs/adr/doug-0237-big-screens.md): ⌘1 to ⌘4 the places in the rail's order, ⌘K the search, ⌘N a
 * new conversation, ⌘\ the list beside the page. The system lists them while ⌘ is held.
 */
export function useDeskKeys(on: boolean, listFits: boolean, listHidden: boolean) {
  const { t } = useTranslation();
  const places = useTabPlaceMeta();
  const go = useGoToPlace(false);
  const act = useRef<(id: string) => void>(() => {});
  useEffect(() => {
    act.current = (id) => {
      // What the keyboard opens goes over the page, as a press on it does.
      touched.page();
      if (id === "search") return router.push("/search");
      if (id === "new") return router.push("/new-chat");
      if (id === "list") return setListHidden(!listHidden);
      const place = places.find((p) => p.route === id);
      if (place) go(place);
    };
  });
  const keys = JSON.stringify([
    ...places.map((place, i) => ({ id: place.route, input: String(i + 1), title: place.label })),
    { id: "search", input: "k", title: t("mobile.vidro.search") },
    { id: "new", input: "n", title: t("mobile.find.action.newConversation") },
    ...(listFits ? [{ id: "list", input: "\\", title: t(listHidden ? "shell.expandNav" : "shell.collapseNav") }] : []),
  ]);
  useEffect(() => {
    if (!on || !module) return;
    void module.set(JSON.parse(keys));
    const pressed = module.addListener("key", ({ id }) => act.current(id));
    return () => {
      pressed.remove();
      void module.set([]);
    };
  }, [on, keys]);
}
