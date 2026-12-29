import { memo, useContext, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import { SafeAreaCornerAdaptedInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { useOrg } from "@/providers/org";
import { IconButton } from "@/ui";
import { DougLogo } from "@/ui/DougLogo";
import { router } from "@/ui/navigation";
import { PressScale } from "@/ui/PressScale";
import { RAIL_WIDTH } from "@/ui/pane-layout";
import { CHROME_MAX_SCALE } from "@/ui/type-scale";
import { OrgAvatar } from "../shared/OrgAvatar";
import { SectionErrorBoundary } from "../shared/SectionErrorBoundary";
import { HeaderUsageRing } from "../shell/HeaderUsageRing";
import { floatingTabWords } from "../shell/places";
import { FaceButton, NoticesButton } from "../shell/TabScreen";
import { useTabPlaces } from "../shell/useTabPlaces";
import { setListHidden } from "./list-hidden";
import { PlaceButton } from "./PlaceButton";
import { useGoToPlace } from "./useGoToPlace";
import { useWhere } from "./useWhere";

const LOGO = 40;
const openWorkspaces = () => router.push("/workspaces-sheet");
const openSearch = () => router.push("/search");
const expandNav = () => setListHidden(false);

/**
 * An iPad's rail, always in sight at the left (docs/adr/doug-0237-big-screens.md): the workspace, the places in the
 * bar's order with their glyphs, words and badges, the search, and at its foot what the top bar of a phone's page
 * holds, the usage ring, the bell and the person's face. The places scroll where a short window has no room for all.
 */
export const Rail = memo(function Rail({ width, listAway }: { width: number; listAway: boolean }) {
  const { t } = useTranslation();
  const safe = useSafeAreaInsets();
  // Where the system draws a window's own buttons at this corner, the rail starts under them.
  const corner = useContext(SafeAreaCornerAdaptedInsetsContext)?.vertical.top ?? 0;
  const { fontScale } = useWindowDimensions();
  const org = useOrg().org;
  const places = useTabPlaces();
  const here = useWhere((w) => w.place);
  const go = useGoToPlace(false);
  const clampedScale = Math.min(fontScale, CHROME_MAX_SCALE);
  const moreLabel = t("shell.more");
  const compactChatsLabel = t("mobile.compactChats");
  const { labels, fontSize } = useMemo(
    () => floatingTabWords(places, RAIL_WIDTH - 6, clampedScale, moreLabel, compactChatsLabel),
    [places, clampedScale, moreLabel, compactChatsLabel],
  );
  const paddingTop = Math.max(safe.top, corner) + 12;
  const paddingBottom = Math.max(safe.bottom, 16);
  const railStyle = useMemo(
    () => [styles.rail, { width, paddingLeft: width - RAIL_WIDTH, paddingTop, paddingBottom }],
    [width, paddingTop, paddingBottom],
  );
  return (
    <View style={railStyle}>
      <PressScale
        onPress={openWorkspaces}
        accessibilityRole="button"
        accessibilityLabel={t("mobile.vidro.workspaces.switch", { name: org?.name ?? "" })}
        hitSlop={4}
        style={styles.logo}
      >
        {org?.logo ? <OrgAvatar logo={org.logo} size={LOGO} /> : <DougLogo size={LOGO} />}
      </PressScale>
      <ScrollView
        style={styles.middle}
        contentContainerStyle={styles.places}
        showsVerticalScrollIndicator={false}
        alwaysBounceVertical={false}
      >
        <View accessibilityRole="tablist" style={styles.tabs}>
          {places.map((place, i) => (
            <PlaceButton
              key={place.route}
              place={place}
              word={labels[i] ?? place.label}
              size={fontSize}
              selected={place.route === here}
              onPress={go}
              down
            />
          ))}
        </View>
        <IconButton icon="search" label={t("mobile.vidro.search")} onPress={openSearch} />
        {listAway ? <IconButton icon="sidebar" label={t("shell.expandNav")} onPress={expandNav} /> : null}
      </ScrollView>
      <View style={styles.foot}>
        <SectionErrorBoundary component="HeaderUsageRing" silent>
          <HeaderUsageRing />
        </SectionErrorBoundary>
        <SectionErrorBoundary component="NoticesButton" silent>
          <NoticesButton />
        </SectionErrorBoundary>
        <FaceButton />
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  rail: { flex: 1, alignItems: "center", gap: 16 },
  logo: { width: LOGO, height: LOGO },
  middle: { flex: 1, alignSelf: "stretch" },
  places: { alignItems: "center", gap: 8 },
  tabs: { gap: 4 },
  foot: { alignItems: "center", gap: 8 },
});
