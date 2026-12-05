import { useAiAccounts, usePlanUsage } from "@dougbot/client";
import { groupUsageAccounts } from "@dougbot/client/lib/plan-usage";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import Svg, { Circle } from "react-native-svg";
import { useOrg } from "@/providers/org";
import { haptics, ProviderLogo, useTheme } from "@/ui";
import { glassInk, specularGlassBox } from "@/ui/glass-look";
import { router } from "@/ui/navigation";
import { PressScale } from "@/ui/PressScale";
import { ringStrokeDashoffset, ringToneColor, selectHeaderUsage, usageRingWords } from "./usage-ring";

const BOX = 34;
const CENTER = BOX / 2;
const OUTER_R = 14;
const INNER_R = 10.6;

/**
 * Compact 34x34 concentric AI-usage ring in the top-right header bar showing the tightest active plan's primary +
 * secondary windows around its provider mark. Tapping opens its glance as a sheet (`UsageSheet`; the owner, 4 December
 * 2026), whose "Ver tudo" leads to `/usage`. Renders nothing when no plan accounts exist.
 */
export function HeaderUsageRing() {
  const { orgId } = useOrg();
  if (!orgId) return null;
  return <HeaderUsageRingInner orgId={orgId} />;
}

function HeaderUsageRingInner({ orgId }: { orgId: string }) {
  const { i18n } = useTranslation();
  const { scheme } = useTheme();
  const ink = glassInk(scheme);
  const w = usageRingWords(i18n.language);

  const usage = usePlanUsage(orgId);
  const mine = useAiAccounts(orgId);

  const summary = useMemo(() => {
    if (!usage.data?.accounts.length) return null;
    const grouped = groupUsageAccounts(usage.data.accounts, mine.data);
    return selectHeaderUsage(grouped);
  }, [usage.data, mine.data]);

  if (!summary) return null;

  const tone = ringToneColor(summary.level, scheme);
  const trackColor = scheme === "dark" ? "rgba(255, 255, 255, 0.12)" : "rgba(13, 14, 12, 0.11)";
  const outer = ringStrokeDashoffset(summary.outerPercent, OUTER_R);
  const inner = summary.innerPercent !== null ? ringStrokeDashoffset(summary.innerPercent, INNER_R) : null;

  return (
    <PressScale
      onPress={() => {
        haptics.light();
        router.push("/usage-sheet");
      }}
      accessibilityRole="button"
      accessibilityLabel={w.a11y(summary.brand, Math.round(summary.outerPercent))}
      hitSlop={5}
      style={[styles.button, specularGlassBox(scheme, "plate", BOX / 2)]}
      contentStyle={styles.buttonIn}
    >
      <Svg width={BOX} height={BOX} viewBox={`0 0 ${BOX} ${BOX}`} style={StyleSheet.absoluteFill} pointerEvents="none">
        <Circle cx={CENTER} cy={CENTER} r={OUTER_R} stroke={trackColor} strokeWidth={2.3} fill="none" />
        <Circle
          cx={CENTER}
          cy={CENTER}
          r={OUTER_R}
          stroke={tone}
          strokeWidth={2.3}
          strokeDasharray={`${outer.circumference} ${outer.circumference}`}
          strokeDashoffset={outer.dashOffset}
          strokeLinecap="round"
          rotation={-90}
          origin={`${CENTER}, ${CENTER}`}
          fill="none"
        />
        {inner ? (
          <>
            <Circle cx={CENTER} cy={CENTER} r={INNER_R} stroke={trackColor} strokeWidth={1.8} fill="none" />
            <Circle
              cx={CENTER}
              cy={CENTER}
              r={INNER_R}
              stroke={ink.ink2}
              strokeWidth={1.8}
              strokeDasharray={`${inner.circumference} ${inner.circumference}`}
              strokeDashoffset={inner.dashOffset}
              strokeLinecap="round"
              rotation={-90}
              origin={`${CENTER}, ${CENTER}`}
              fill="none"
            />
          </>
        ) : null}
      </Svg>
      <View style={styles.logoWrap} pointerEvents="none">
        <ProviderLogo id={summary.markId} size="xs" />
      </View>
    </PressScale>
  );
}

const styles = StyleSheet.create({
  button: {
    width: BOX,
    height: BOX,
  },
  buttonIn: {
    alignItems: "center",
    justifyContent: "center",
  },
  logoWrap: {
    width: 14,
    height: 14,
    alignItems: "center",
    justifyContent: "center",
  },
});
