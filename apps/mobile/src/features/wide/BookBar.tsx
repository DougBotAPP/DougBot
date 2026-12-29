import { useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Dimensions, PixelRatio, type ScaledSize, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Glass } from "@/ui/Glass";
import { IconButton, usePlateEdge } from "@/ui/IconButton";
import { router } from "@/ui/navigation";
import { usePane } from "@/ui/pane";
import { CHROME_MAX_SCALE } from "@/ui/type-scale";
import { floatingTabWords, WEB_TAB_BAR_HEIGHT, WEB_TAB_BAR_SIDE_INSET, webTabBarBottom } from "../shell/places";
import { useTabPlaces } from "../shell/useTabPlaces";
import { PlaceButton } from "./PlaceButton";
import { useGoToPlace } from "./useGoToPlace";
import { useWhere } from "./useWhere";

const GAP = 10;
const PAD = 4;

const readFontScale = () => PixelRatio.getFontScale();

function subscribeFontScale(onStoreChange: () => void): () => void {
  let last = readFontScale();
  const sub = Dimensions.addEventListener("change", ({ window }: { window: ScaledSize }) => {
    const next = window.fontScale || readFontScale();
    if (next === last) return;
    last = next;
    onStoreChange();
  });
  return () => sub.remove();
}

function useSystemFontScale(): number {
  return useSyncExternalStore(subscribeFontScale, readFontScale, readFontScale);
}

/**
 * The places at the foot of an iPhone Duo's left page, under the left thumb (docs/adr/doug-0237-big-screens.md): the
 * phone's floating bar and its round search, as wide as that page alone, so none of them lies across the fold.
 */
export function BookBar() {
  const { t } = useTranslation();
  const safe = useSafeAreaInsets();
  const edge = usePlateEdge();
  const { width } = usePane();
  const fontScale = useSystemFontScale();
  const places = useTabPlaces();
  const here = useWhere((w) => w.place);
  const go = useGoToPlace(true);
  const pill = width - safe.left - 2 * WEB_TAB_BAR_SIDE_INSET - GAP - WEB_TAB_BAR_HEIGHT;
  const { labels, fontSize } = floatingTabWords(
    places,
    (pill - 2 * PAD) / Math.max(1, places.length),
    Math.min(fontScale, CHROME_MAX_SCALE),
    t("shell.more"),
    t("mobile.compactChats"),
  );
  return (
    <View pointerEvents="box-none" style={[styles.wrap, { left: safe.left, bottom: webTabBarBottom(safe.bottom) }]}>
      <Glass liquid interactive={false} intensity={60} style={[styles.pill, edge]}>
        <View accessibilityRole="tablist" style={styles.tabs}>
          {places.map((place, i) => (
            <PlaceButton
              key={place.route}
              place={place}
              word={labels[i] ?? place.label}
              size={fontSize}
              selected={place.route === here}
              onPress={go}
            />
          ))}
        </View>
      </Glass>
      <Glass liquid intensity={60} style={[styles.search, edge]}>
        <IconButton icon="search" label={t("mobile.vidro.search")} onPress={() => router.push("/search")} />
      </Glass>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    position: "absolute",
    right: 0,
    height: WEB_TAB_BAR_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    gap: GAP,
    paddingHorizontal: WEB_TAB_BAR_SIDE_INSET,
  },
  pill: { flex: 1, height: WEB_TAB_BAR_HEIGHT, borderRadius: WEB_TAB_BAR_HEIGHT / 2, padding: PAD },
  tabs: { flex: 1, flexDirection: "row" },
  search: {
    width: WEB_TAB_BAR_HEIGHT,
    height: WEB_TAB_BAR_HEIGHT,
    borderRadius: WEB_TAB_BAR_HEIGHT / 2,
    alignItems: "center",
    justifyContent: "center",
  },
});
