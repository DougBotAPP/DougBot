import type { OrgSummary } from "@dougbot/client";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { useOrg } from "@/providers/org";
import { IconButton, useTheme } from "@/ui";
import { router } from "@/ui/navigation";
import { useConnectedUsage } from "../usage/useConnectedUsage";
import { ringToneColor, USAGE_DOT_SIZE, usageButtonLabel } from "./usage-ring";

/**
 * Connected AIs' usage button in the top-right header bar and iPad rail (mirrors the web's `RailUsage`): one usage
 * icon (`chart`) inside the same glass plate as `NoticesButton`, with a corner status dot only when an account or API
 * budget runs low. Tapping opens `UsageSheet` listing every connected AI and its usage. Renders nothing when no AIs,
 * API spend, or credits exist.
 */
export function HeaderUsageRing() {
  const { orgId, org } = useOrg();
  if (!orgId) return null;
  return <HeaderUsageRingInner orgId={orgId} org={org} />;
}

function HeaderUsageRingInner({ orgId, org }: { orgId: string; org: OrgSummary | null }) {
  const { t, i18n } = useTranslation();
  const { colors, scheme } = useTheme();
  const { rows, apiSummary, level, hasAny, now } = useConnectedUsage(orgId, org);

  if (!hasAny) return null;

  const label = usageButtonLabel(t, i18n.language, { rows, apiSummary, now });

  return (
    <View>
      <IconButton plate icon="chart" label={label} onPress={() => router.push("/usage-sheet")} />
      {level !== "ok" ? (
        <View
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={[styles.dot, { backgroundColor: ringToneColor(level, scheme), borderColor: colors.bg }]}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  dot: {
    position: "absolute",
    top: 1,
    right: 1,
    width: USAGE_DOT_SIZE,
    height: USAGE_DOT_SIZE,
    borderRadius: USAGE_DOT_SIZE / 2,
    borderWidth: 2,
  },
});
