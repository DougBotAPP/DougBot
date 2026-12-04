import { useAiLimits } from "@dougbot/client";
import { shownAiLimits } from "@dougbot/client/lib/ai-limits";
import { namesText } from "@dougbot/client/lib/format";
import { outageKey } from "@dougbot/client/lib/outages";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Text as RNText, StyleSheet, View } from "react-native";
import { DB_DARK, DB_FONTES } from "@/brand/tokens";
import { readValueSync, STORED } from "@/lib/storage";
import { Icon, useTheme } from "@/ui";
import { GlassCard } from "@/ui/GlassCard";
import { glassInk } from "@/ui/glass-look";
import { PressScale } from "@/ui/PressScale";
import { PAGE_X } from "@/ui/rhythm";
import { CHROME_MAX_SCALE } from "@/ui/type-scale";
import { AiLimitNotices } from "../ai/AiLimitNotices";
import { dismissedOutages, noticeText } from "../outages/logic";
import { OutageNotices } from "../outages/OutageNotice";
import { useMachineOutages } from "../outages/queries";
import { useOrgId } from "../shared/hooks";
import { useSheet } from "../shared/SheetHost";

/** A sentence's own end, dropped where the parts are joined with " · " ("Rosa parou." · …). */
const END = /[.。．]\s*$/u;

/**
 * What stopped someone's work, in one line over Conversas (the owner, 4 December 2026: no card pushes the list down):
 * "Rosa parou · O MacBook Air desconectou", an amber dot, the line's own words from the notices it stands for (an AI
 * account at its limit with agents stopped on it, a computer offline with agents waiting). A tap opens them whole in a
 * sheet, with their ways out (a backup account, another AI, another computer) and their ×. Closed ones stay closed, as
 * there. Nothing stopped, no line.
 */
export function StoppedLine() {
  const { t } = useTranslation();
  const sheet = useSheet();
  const { scheme } = useTheme();
  const ink = glassInk(scheme);
  const orgId = useOrgId();
  const ai = useAiLimits(orgId).data?.alerts;
  const { outages } = useMachineOutages();
  // A notice closed in the sheet: read again once it closes.
  const [, seen] = useState(0);
  const closedAi = dismissedOutages(readValueSync(STORED.aiLimitsDismissed));
  const closedOutages = dismissedOutages(readValueSync(STORED.outagesDismissed));
  const parts = [
    ...shownAiLimits(ai, closedAi).map((a) =>
      t("aiLimit.stopped", {
        count: a.agents.length,
        names: namesText(
          t,
          a.agents.map((x) => x.name),
          2,
        ),
      }),
    ),
    ...outages.filter((o) => !closedOutages.includes(outageKey(o))).map((o) => noticeText(t, o).title),
  ].map((p) => p.replace(END, ""));
  if (parts.length === 0) return null;
  const line = parts.join(" · ");
  return (
    <View style={styles.wrap}>
      <PressScale
        onPress={() => sheet.open(<StoppedSheet />, { onClose: () => seen((n) => n + 1) })}
        accessibilityRole="button"
        accessibilityLabel={line}
        to={0.98}
      >
        <GlassCard kind="card" radius={RADIUS} style={styles.pill}>
          <View style={[styles.dot, { backgroundColor: DB_DARK.atencao }]} />
          <RNText maxFontSizeMultiplier={CHROME_MAX_SCALE} style={[styles.line, { color: ink.ink }]}>
            {line}
          </RNText>
          <View>
            <Icon name="right" size={14} color={ink.ink2} />
          </View>
        </GlassCard>
      </PressScale>
    </View>
  );
}

/** The notices whole, in the sheet the line opens. */
function StoppedSheet() {
  return (
    <View style={styles.sheet}>
      <AiLimitNotices flush />
      <OutageNotices flush />
    </View>
  );
}

/** A row's 44 for a finger, its corner the kit's (30% of it, rule 16a's rounded-inside-rounded aside). */
const LINE_H = 44;
const RADIUS = 14;

const styles = StyleSheet.create({
  wrap: { paddingHorizontal: PAGE_X, paddingBottom: 8 },
  pill: {
    minHeight: LINE_H,
    paddingHorizontal: 14,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  dot: { width: 8, height: 8, borderRadius: 4 },
  // Whole, never cut (rule 17): two causes at a large text size take two lines.
  line: { flex: 1, minWidth: 0, fontFamily: DB_FONTES.texto500, fontSize: 14, lineHeight: 19 },
  sheet: { gap: 12, paddingBottom: 8 },
});
