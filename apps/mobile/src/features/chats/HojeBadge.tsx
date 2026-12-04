import { useAiLimits } from "@dougbot/client";
import { shownAiLimits } from "@dougbot/client/lib/ai-limits";
import { formatInt } from "@dougbot/client/lib/format";
import { outageKey } from "@dougbot/client/lib/outages";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Text as RNText, StyleSheet, View } from "react-native";
import { DB_FONTES } from "@/brand/tokens";
import { readValueSync, STORED } from "@/lib/storage";
import { useTheme } from "@/ui";
import { GlassCard } from "@/ui/GlassCard";
import { glassInk } from "@/ui/glass-look";
import { PressScale } from "@/ui/PressScale";
import { CHROME_MAX_SCALE } from "@/ui/type-scale";
import { AiLimitNotices } from "../ai/AiLimitNotices";
import { dismissedOutages } from "../outages/logic";
import { OutageNotices } from "../outages/OutageNotice";
import { useMachineOutages } from "../outages/queries";
import { useColors, useOrgId } from "../shared/hooks";
import { useSheet } from "../shared/SheetHost";
import { HomeDailyBar, useDailySummary } from "./HomeDailyBar";
import { useWaitingItems } from "./useWaitingItems";

/**
 * The notices that stopped someone's work, still open on this phone: an AI account at its limit with agents stopped on
 * it (`AiLimitNotices`) and a computer offline with agents waiting (`OutageNotices`). Closed ones stay closed, as there.
 */
function useStoppedNotices(): number {
  const orgId = useOrgId();
  const ai = useAiLimits(orgId).data?.alerts;
  const { outages } = useMachineOutages();
  const closedAi = dismissedOutages(readValueSync(STORED.aiLimitsDismissed));
  const closedOutages = dismissedOutages(readValueSync(STORED.outagesDismissed));
  return shownAiLimits(ai, closedAi).length + outages.filter((o) => !closedOutages.includes(outageKey(o))).length;
}

/**
 * "Hoje" in the top bar, beside the workspace's name (the owner's second pass of 4 December 2026: the list starts the
 * screen, no notice pushes it down): a small glass pill with the brand's green dot and how many things wait, the day's
 * alerts and the notices that stopped work. A tap opens the sheet of "Hoje": its title, those notices, then what waits
 * on the person and the day's tasks (`HomeDailyBar` `panel`).
 */
export function HojeBadge() {
  const { t, i18n } = useTranslation();
  const sheet = useSheet();
  const c = useColors();
  const { scheme } = useTheme();
  const ink = glassInk(scheme);
  const waiting = useWaitingItems();
  const { summary, w } = useDailySummary(waiting.items);
  const stopped = useStoppedNotices();
  // A notice closed in the sheet: read again once it closes.
  const [, seen] = useState(0);
  const count = summary.alertCount + stopped;
  if (!summary.hasContent && stopped === 0) return null;
  const headline = w.headline({
    alerts: count,
    deliveries: summary.todayCount,
    reviews: summary.reviewCount,
  });
  return (
    <PressScale
      onPress={() => sheet.open(<HojeSheet />, { onClose: () => seen((n) => n + 1) })}
      accessibilityRole="button"
      accessibilityLabel={`${headline}. ${w.tapOpen}`}
      hitSlop={8}
      style={styles.press}
    >
      <GlassCard kind="clear" radius={BADGE_H / 2} style={styles.pill}>
        <View style={[styles.dot, { backgroundColor: c.green }]} />
        {count > 0 ? (
          <RNText maxFontSizeMultiplier={CHROME_MAX_SCALE} style={[styles.count, { color: ink.ink }]}>
            {formatInt(i18n.language, count)}
          </RNText>
        ) : (
          <RNText maxFontSizeMultiplier={CHROME_MAX_SCALE} style={[styles.count, { color: ink.ink2 }]}>
            {t("home.agenda.todayChip")}
          </RNText>
        )}
      </GlassCard>
    </PressScale>
  );
}

/** The sheet of "Hoje": what stopped someone's work first, then the day. */
function HojeSheet() {
  const waiting = useWaitingItems();
  const stopped = useStoppedNotices();
  return (
    <HomeDailyBar
      waitingItems={waiting.items}
      panel
      extraAlerts={stopped}
      before={
        <>
          <AiLimitNotices flush />
          <OutageNotices flush />
        </>
      }
    />
  );
}

/** The pill's height: the chips' 24 under a 40 row, centred on the workspace's name. */
const BADGE_H = 24;

const styles = StyleSheet.create({
  press: { marginLeft: 2 },
  pill: {
    height: BADGE_H,
    minWidth: BADGE_H,
    paddingHorizontal: 8,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
  },
  dot: { width: 7, height: 7, borderRadius: 4 },
  count: { fontFamily: DB_FONTES.texto600, fontSize: 12, lineHeight: 16, fontVariant: ["tabular-nums"] },
});
