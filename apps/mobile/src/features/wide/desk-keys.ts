import { type EventSubscription, requireOptionalNativeModule } from "expo";
import { useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Platform } from "react-native";
import { touched } from "@/ui/last-touch";
import { router } from "@/ui/navigation";
import { useTabPlaces } from "../shell/useTabPlaces";
import { setListHidden } from "./list-hidden";
import { useGoToPlace } from "./useGoToPlace";

export interface DeskKeySpec {
  id: string;
  input: string;
  title: string;
}

const module =
  Platform.OS === "ios"
    ? requireOptionalNativeModule<{
        set: (keys: DeskKeySpec[]) => Promise<void>;
        addListener: (event: "key", listener: (event: { id: string }) => void) => EventSubscription;
      }>("DeskKeys")
    : null;

/** Builds the iPad keyboard shortcut list and its compact equality signature; returns null when inactive. */
export function buildDeskKeys(
  enabled: boolean,
  places: readonly { route: string; label: string }[],
  listFits: boolean,
  labels: { search: string; newConversation: string; listToggle: string },
): { list: DeskKeySpec[]; sig: string } | null {
  if (!enabled) return null;
  const list: DeskKeySpec[] = [
    ...places.map((place, i) => ({ id: place.route, input: String(i + 1), title: place.label })),
    { id: "search", input: "k", title: labels.search },
    { id: "new", input: "n", title: labels.newConversation },
    ...(listFits ? [{ id: "list", input: "\\", title: labels.listToggle }] : []),
  ];
  let sig = "";
  for (const item of list) sig += `${item.id}\0${item.input}\0${item.title}\n`;
  return { list, sig };
}

/**
 * An iPad's keyboard (docs/adr/doug-0237-big-screens.md): ⌘1 to ⌘4 the places in the rail's order, ⌘K the search, ⌘N a
 * new conversation, ⌘\ the list beside the page. The system lists them while ⌘ is held.
 */
export function useDeskKeys(on: boolean, listFits: boolean, listHidden: boolean) {
  const { t } = useTranslation();
  const places = useTabPlaces();
  const go = useGoToPlace(false);
  const active = on && module !== null;
  const act = useRef<(id: string) => void>(() => {});
  useEffect(() => {
    if (!active) return;
    act.current = (id) => {
      // What the keyboard opens goes over the page, as a press on it does.
      touched.page();
      if (id === "search") return router.push("/search");
      if (id === "new") return router.push("/new-chat");
      if (id === "list") return setListHidden(!listHidden);
      const place = places.find((p) => p.route === id);
      if (place) go(place);
    };
  }, [active, places, go, listHidden]);

  const built = useMemo(
    () =>
      active
        ? buildDeskKeys(true, places, listFits, {
            search: t("mobile.vidro.search"),
            newConversation: t("mobile.find.action.newConversation"),
            listToggle: t(listHidden ? "shell.expandNav" : "shell.collapseNav"),
          })
        : null,
    [active, places, listFits, listHidden, t],
  );
  const sig = built?.sig ?? "";
  const listRef = useRef<DeskKeySpec[]>([]);
  if (built) listRef.current = built.list;

  useEffect(() => {
    if (!active || !module || !sig) return;
    void module.set(listRef.current);
    const pressed = module.addListener("key", ({ id }) => act.current(id));
    return () => {
      pressed.remove();
      void module.set([]);
    };
  }, [active, sig]);
}
