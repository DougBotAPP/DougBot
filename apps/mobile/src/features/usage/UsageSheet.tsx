import { useAiLimits, useApi } from "@dougbot/client";
import { formatPercent, formatUsd, namesText } from "@dougbot/client/lib/format";
import { planMeterText, planModelUsage } from "@dougbot/client/lib/plan-usage";
import { planName } from "@dougbot/client/lib/plans";
import { apiBudgetLevel, leftOf, paceOf, resetIn, ringLevel } from "@dougbot/client/lib/rail-usage";
import { modelQuota, planWindowSections, planWindows } from "@dougbot/ui/plan-state";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { useOrg } from "@/providers/org";
import { Button, Icon, ProviderLogo, SheetScreen, Text } from "@/ui";
import { GlassCard } from "@/ui/GlassCard";
import { GlassMenu, GlassMenuRow } from "@/ui/GlassMenu";
import { router } from "@/ui/navigation";
import { useColors } from "../shared/hooks";
import { goBack } from "../shared/parts";
import { PlanModels, Tag, usePlanTone } from "./parts";
import { coverOf } from "./sheet-logic";
import { useConnectedUsage } from "./useConnectedUsage";

const numberFormats = new Map<string, Intl.NumberFormat>();

/** Returns a cached `Intl.NumberFormat` per locale so renders never reconstruct ICU formatters. */
export function numberFormatOf(locale: string): Intl.NumberFormat {
  const key = locale || "en";
  let fmt = numberFormats.get(key);
  if (!fmt) {
    fmt = new Intl.NumberFormat(key);
    numberFormats.set(key, fmt);
  }
  return fmt;
}

/** Closes the sheet, then opens what was asked over the screen behind it (as the settings sheet does). */
const leave = (href: string) => {
  goBack();
  setTimeout(() => router.push(href as never), 0);
};

/**
 * Remaining-capacity bar matching the web's `RailUsageCard`: fills to `left%` in the window's tone (`usePlanTone`:
 * lime while it has room, amber near the limit, danger red when critical/limited) with an optional pace tick showing
 * the share of the window still remaining.
 */
function RemainingBar({
  left,
  pace,
  label,
  color,
}: {
  left: number;
  pace: number | null;
  label: string;
  color: string;
}) {
  const c = useColors();
  const clamped = Math.max(0, Math.min(100, left));
  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityValue={{ min: 0, max: 100, now: Math.round(clamped) }}
      style={[styles.track, { backgroundColor: c.plate }]}
    >
      <View style={[styles.fill, { width: `${clamped}%`, backgroundColor: color }]} />
      {pace !== null ? <View style={[styles.pace, { left: `${pace}%`, backgroundColor: c.ink }]} /> : null}
    </View>
  );
}

/**
 * Connected AIs' usage sheet, opened from the usage icon in the header bar or iPad rail (mirrors the web's
 * `RailUsageCard`): lists every connected AI account, plan and API key with remaining-capacity windows (grouped by
 * model pool when present), per-model limits, active stand-in cover notes, workspace API spend, and credits, plus
 * "Ver tudo" leading to `/usage`.
 */
export function UsageSheet() {
  const { t, i18n } = useTranslation();
  const { orgId, org } = useOrg();
  const api = useApi();
  const c = useColors();
  const toneOf = usePlanTone();
  const alerts = useAiLimits(orgId).data?.alerts ?? [];
  const { rows, apiSummary, credits, creditsName, walletOn, hasAny, isLoading, mineAccounts, now } = useConnectedUsage(
    orgId,
    org,
  );
  const text = planMeterText(t, i18n.language, new Date(now));
  const number = numberFormatOf(i18n.language);

  // Opening the sheet asks the computer for fresh plan usage readings (delivered via `machine.updated`).
  useEffect(() => {
    void api.machines.refreshAccountUsage(orgId).catch(() => undefined);
  }, [api, orgId]);

  // The sheet's one way on, its whole width (ui-polish rule 23).
  const seeAll = (
    <Button variant="secondary" wide label={t("mobile.usageSheet.seeAll")} onPress={() => leave("/usage")} />
  );

  if (!hasAny) {
    return (
      <SheetScreen>
        <View style={styles.head}>
          <View style={styles.heading}>
            <Icon name="chart" size={20} color={c.ink} />
            <Text variant="display2" accessibilityRole="header" style={styles.grow}>
              {t("lab.aiUsage")}
            </Text>
          </View>
        </View>
        {isLoading ? <ActivityIndicator color={c.muted} /> : null}
        {seeAll}
      </SheetScreen>
    );
  }

  const apiLevel = apiBudgetLevel(apiSummary);
  const apiTone = toneOf(apiLevel);
  const apiSub = apiSummary
    ? apiSummary.costUsd !== undefined && apiSummary.budgetUsd !== undefined
      ? t("settings.usageAgentLine", {
          spent: formatUsd(i18n.language, apiSummary.costUsd),
          budget: formatUsd(i18n.language, apiSummary.budgetUsd),
        })
      : apiSummary.costUsd !== undefined
        ? formatUsd(i18n.language, apiSummary.costUsd)
        : t("usageViews.budgetShare", { percent: formatPercent(i18n.language, apiSummary.maxBudgetPercent) })
    : undefined;

  return (
    <SheetScreen>
      <View style={styles.head}>
        <View style={styles.heading}>
          <Icon name="chart" size={20} color={c.ink} />
          <Text variant="display2" accessibilityRole="header" style={styles.grow}>
            {t("lab.aiUsage")}
          </Text>
        </View>
      </View>

      {rows.length > 0 ? (
        <GlassCard radius={22} style={styles.card}>
          {rows.map((row, idx) => {
            const windows = row.usage ? planWindows(row.usage, now) : [];
            const modelLimits = planModelUsage(t, i18n.language, row.usage, row.provider, new Date(now));
            const planLabel = row.plan ? planName(row.plan) : null;
            const planBadge = planLabel && !row.name.toLowerCase().includes(planLabel.toLowerCase()) ? planLabel : null;
            const sections = windows.length > 0 ? planWindowSections(windows) : null;
            const windowItems = sections ?? windows.map((w) => ({ w, group: null as string | null, first: false }));
            const hasDetail = windows.length > 0 || modelLimits.length > 0;
            const cover =
              row.accountId && row.machineId && row.usage
                ? coverOf(
                    { accountId: row.accountId, machineId: row.machineId, usage: row.usage },
                    mineAccounts,
                    alerts,
                    now,
                  )
                : null;
            const coverLine = cover
              ? [
                  cover.standIn ? t("mobile.usageSheet.covering", { name: cover.standIn }) : null,
                  cover.stopped.length > 0
                    ? t("aiLimit.stopped", { count: cover.stopped.length, names: namesText(t, cover.stopped, 2) })
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ")
              : "";

            return (
              <View
                key={row.key}
                style={[styles.row, idx > 0 ? [styles.rowDivider, { borderTopColor: c.line }] : null]}
              >
                {hasDetail ? (
                  <>
                    <View style={styles.rowHead}>
                      <ProviderLogo id={row.logo} size="sm" />
                      <View style={styles.nameRow}>
                        <Text variant="callout" tone="ink" style={styles.bold}>
                          {row.name}
                        </Text>
                        {planBadge ? <Tag text={planBadge} color={c.muted} /> : null}
                      </View>
                    </View>
                    {coverLine ? (
                      <Text variant="caption" tone="muted">
                        {coverLine}
                      </Text>
                    ) : null}
                    {windows.length > 0 ? (
                      <View style={styles.windows}>
                        {windowItems.map(({ w, group, first }, i) => {
                          const left = leftOf(w.used);
                          const pace = paceOf(w, now);
                          const level = ringLevel(w.used);
                          const tone = toneOf(level);
                          const quota = modelQuota(w);
                          const label = sections && quota ? text.window({ kind: quota.kind }) : text.window(w);
                          const groupHeading = sections && first ? text.group(group) : null;
                          const reset = resetIn(t, w.resetsAt, now);
                          return (
                            <View key={`${w.kind}:${w.label ?? i}`} style={styles.window}>
                              {groupHeading ? (
                                <Text variant="caption" tone="muted" style={styles.bold}>
                                  {groupHeading}
                                </Text>
                              ) : null}
                              <View style={styles.windowLine}>
                                <Text variant="small" tone="ink2" style={styles.grow}>
                                  {label}
                                </Text>
                                <View style={styles.windowMeta}>
                                  <Text
                                    variant="small"
                                    style={[styles.tabular, styles.bold, { color: level === "ok" ? c.ink : tone }]}
                                  >
                                    {t("lab.aiUsageLeft", { percent: left })}
                                  </Text>
                                  {reset ? (
                                    <Text variant="caption" tone="muted" style={styles.tabular}>
                                      {reset}
                                    </Text>
                                  ) : null}
                                </View>
                              </View>
                              <RemainingBar left={left} pace={pace} label={label} color={tone} />
                            </View>
                          );
                        })}
                      </View>
                    ) : null}
                    <PlanModels usage={row.usage} provider={row.provider} />
                  </>
                ) : (
                  <View style={styles.simpleRow}>
                    <ProviderLogo id={row.logo} size="sm" />
                    <View style={styles.simpleCopy}>
                      <View style={styles.nameRow}>
                        <Text variant="callout" tone="ink" style={styles.bold}>
                          {row.name}
                        </Text>
                        {planBadge ? <Tag text={planBadge} color={c.muted} /> : null}
                      </View>
                      <Text variant="caption" tone="muted">
                        {row.apiKey ? t("lab.aiUsageNoReading") : t("lab.aiUsageNoLimit")}
                      </Text>
                    </View>
                    <Text
                      variant="small"
                      style={[styles.tabular, styles.bold, { color: row.usage?.limited ? toneOf("limited") : c.muted }]}
                    >
                      {row.apiKey
                        ? t("lab.aiUsageNotReported")
                        : row.usage?.limited
                          ? text.limited(null)
                          : t("lab.aiUsageUnavailable")}
                    </Text>
                  </View>
                )}
              </View>
            );
          })}
        </GlassCard>
      ) : null}

      {apiSummary !== null || credits !== null ? (
        <GlassMenu>
          {apiSummary !== null ? (
            <GlassMenuRow
              key="api"
              icon="key"
              label={t("usageViews.api.title")}
              strong
              {...(apiSub ? { sub: apiSub } : {})}
              trailing={
                <Text
                  variant="small"
                  style={[styles.tabular, styles.bold, { color: apiLevel === "ok" ? c.ink : apiTone }]}
                >
                  {formatPercent(i18n.language, apiSummary.maxBudgetPercent)}
                </Text>
              }
              onPress={() => leave("/usage")}
            />
          ) : null}
          {credits !== null ? (
            <GlassMenuRow
              key="credits"
              icon={walletOn ? "wallet" : "image"}
              label={creditsName}
              strong
              sub={t("lab.aiUsageCredits")}
              value={number.format(credits)}
              onPress={() => leave(walletOn ? "/wallet" : "/usage")}
            />
          ) : null}
        </GlassMenu>
      ) : null}

      {seeAll}
    </SheetScreen>
  );
}

const styles = StyleSheet.create({
  head: { flexDirection: "row", alignItems: "center", paddingHorizontal: 6, paddingTop: 4, paddingBottom: 4 },
  heading: { flex: 1, flexDirection: "row", alignItems: "center", gap: 10 },
  card: { paddingHorizontal: 16, paddingVertical: 4 },
  row: { paddingVertical: 12, gap: 10 },
  rowDivider: { borderTopWidth: StyleSheet.hairlineWidth },
  rowHead: { flexDirection: "row", alignItems: "center", gap: 10 },
  simpleRow: { flexDirection: "row", alignItems: "center", gap: 10 },
  simpleCopy: { flex: 1, minWidth: 0, gap: 2 },
  // The name wraps rather than losing its end, the plan's tag after it.
  nameRow: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    columnGap: 8,
    rowGap: 4,
  },
  bold: { fontWeight: "600" },
  tabular: { fontVariant: ["tabular-nums"] },
  grow: { flex: 1, minWidth: 0 },
  windows: { gap: 10 },
  window: { gap: 5 },
  windowLine: { flexDirection: "row", alignItems: "baseline", flexWrap: "wrap", gap: 8 },
  windowMeta: { flexDirection: "row", alignItems: "baseline", gap: 8 },
  track: { height: 6, borderRadius: 3, overflow: "hidden" },
  fill: { position: "absolute", top: 0, bottom: 0, left: 0, borderRadius: 3 },
  pace: { position: "absolute", top: 0, bottom: 0, width: 2, marginLeft: -1, borderRadius: 1 },
});
