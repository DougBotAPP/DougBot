import { MISSIONS_WAITING_COUNT, useMissionList, useNotificationCount } from "@dougbot/client";
import { useTranslation } from "react-i18next";
import { Dimensions, Platform, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Button, Icon, PressScale, Text, useTheme } from "@/ui";
import { type CoverRoute, compactSurface } from "./fold-layout";

const SUPPORTS_COMPACT_SURFACE = Platform.OS === "android" || Platform.OS === "web";

function useWindowCompactSurface(): boolean {
  const { width, height } = useWindowDimensions();
  return compactSurface(width, height, Dimensions.get("screen").height);
}

function useIosCompactSurface(): boolean {
  return false;
}

/**
 * Only Android foldables and web cover previews can enter compact cover mode. Choosing the hook once per platform
 * prevents iOS root screens (`GateContent`, `ChatScreen`) from subscribing to `useWindowDimensions()`.
 */
export const useCompactSurface: () => boolean = SUPPORTS_COMPACT_SURFACE
  ? useWindowCompactSurface
  : useIosCompactSurface;

export function CompactSummary({
  orgId,
  selected,
  pick,
}: {
  orgId: string;
  selected: CoverRoute | null;
  pick: (value: CoverRoute | null) => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const safe = useSafeAreaInsets();
  const query = useNotificationCount(orgId);
  const missions = useMissionList(orgId, MISSIONS_WAITING_COUNT);
  const loading = query.isFetching || missions.isFetching;
  const failed = query.isError || missions.isError;
  const rows = [
    {
      route: "/activity",
      label: t("mobile.fold.pending"),
      icon: "bell",
      count: query.data?.waiting,
      failed: query.isError,
    },
    {
      route: "/missions",
      label: t("mobile.fold.missions"),
      icon: "flag",
      count: missions.data?.counts.waitingYou,
      failed: missions.isError,
    },
  ] as const;
  return (
    <View
      style={[
        StyleSheet.absoluteFill,
        {
          backgroundColor: colors.bg,
          paddingTop: safe.top,
          paddingBottom: safe.bottom,
          paddingLeft: safe.left,
          paddingRight: safe.right,
        },
      ]}
      accessibilityViewIsModal
    >
      <ScrollView contentContainerStyle={{ flexGrow: 1, justifyContent: "center", padding: 12, gap: 6 }}>
        {rows.map(({ route, label, icon, count, failed }) => {
          const checked = route === selected;
          const value = failed ? "—" : (count ?? "…");
          const spoken = failed ? t("mobile.fold.failed") : (count ?? t("mobile.fold.loading"));
          return (
            <PressScale
              key={route}
              fill={false}
              accessibilityRole="button"
              accessibilityLabel={`${route === "/missions" ? t("mobile.fold.missionCount") : label}, ${spoken}`}
              accessibilityState={{ selected: checked }}
              contentStyle={{
                minHeight: 48,
                flexDirection: "row",
                alignItems: "center",
                backgroundColor: colors.raised,
                paddingHorizontal: 12,
                gap: 8,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: checked ? colors.greenText : colors.line,
              }}
              onPress={() => pick(checked ? null : route)}
            >
              <Icon name={checked ? "check" : icon} color={checked ? colors.greenText : colors.ink} size={18} />
              <Text style={{ flex: 1 }}>{label}</Text>
              <Text>{value}</Text>
            </PressScale>
          );
        })}
        <Text tone="muted" variant="footnote" accessibilityLiveRegion="polite" style={{ textAlign: "center" }}>
          {t(
            selected === "/activity"
              ? "mobile.fold.pendingHint"
              : selected === "/missions"
                ? "mobile.fold.missionsHint"
                : "mobile.fold.resume",
          )}
        </Text>
        <View style={{ alignSelf: "center", minHeight: 48, justifyContent: "center" }}>
          <Button
            variant="primary"
            loading={loading}
            disabled={loading}
            label={failed ? t("mobile.common.retry") : t("mobile.fold.refresh")}
            onPress={() => void Promise.allSettled([query.refetch(), missions.refetch()])}
          />
        </View>
      </ScrollView>
    </View>
  );
}
