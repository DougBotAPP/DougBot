import type { AgentPlanUsage } from "@dougbot/client";
import { useAgentPlanUsage, useApi } from "@dougbot/client";
import {
  formatMonth,
  formatPercent,
  formatShortDate,
  formatTokensShort,
  formatUsd,
  joinNames,
} from "@dougbot/client/lib/format";
import { agentGrammar } from "@dougbot/client/lib/grammar";
import { brandOf, noWindowsText, partedUsage, usageSourceName, usageSourcePart } from "@dougbot/client/lib/plan-usage";
import { gradientOf } from "@dougbot/ui/agent/engine";
import { memo, useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, ScrollView, StyleSheet, View } from "react-native";
import { LayoutAnimationConfig } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useOrg } from "@/providers/org";
import { Icon, InfoHint, ProviderLogo, Text } from "@/ui";
import { useColors, useDirectory } from "../shared/hooks";
import { agentLook } from "../shared/logic";
import { Loaded, PushedHeader } from "../shared/parts";
import { AccountHead, PlanMeter, PlanModels, Swatch, UsageCard, UsageDays } from "./parts";
import { AgentUsageCapsCard } from "./UsageCapsCard";

/*
 * An agent's Uso, as the web's tab (ADR 0063): one sentence with the month by account, the month day by day colored
 * by account, the account it thinks with now with its windows (its part in full ink) and the month by account.
 * Money only where the server sent it (`view_usage`).
 */

export function AgentUsageScreen({ agentId }: { agentId: string }) {
  const { t } = useTranslation();
  const { orgId } = useOrg();
  const api = useApi();
  const c = useColors();
  const dir = useDirectory();
  const insets = useSafeAreaInsets();
  const usage = useAgentPlanUsage(orgId, agentId);
  const agent = dir.agentById.get(agentId);
  const name = agent?.name ?? "";
  // Looking at the plans: their usage is looked up again (it comes back as `machine.updated`).
  useEffect(() => {
    void api.machines.refreshAccountUsage(orgId).catch(() => undefined);
  }, [api, orgId]);
  const data = usage.data;
  // Plan accounts in inks, in the order they come (now first); the API in the agent's own color.
  const apiTone = gradientOf(agentLook(agent).color)[1];
  const tones = useMemo(() => {
    const planTones = [c.ink, c.faint, c.lineStrong];
    const map = new Map<string, string>();
    let plans = 0;
    for (const s of data?.sources ?? []) {
      map.set(s.key, s.type === "api" ? apiTone : (planTones[plans++ % planTones.length] ?? apiTone));
    }
    return map;
  }, [data?.sources, c.ink, c.faint, c.lineStrong, apiTone]);
  return (
    <View style={[styles.screen, { backgroundColor: c.grouped }]}>
      <PushedHeader title={t("usageViews.agent.title", agentGrammar(name))} solid={false} grouped />
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={[styles.in, { paddingBottom: insets.bottom + 24 }]}
      >
        {/* The numbers fade in over the spinner; numbers already here when the screen opens just show. */}
        <LayoutAnimationConfig skipEntering>
          {usage.isLoading ? <ActivityIndicator color={c.muted} /> : null}
          {!usage.isLoading && !data ? (
            <Text variant="small" tone="muted">
              {t("common.loadFailed")}
            </Text>
          ) : null}
          {data ? (
            <Loaded>
              <View style={styles.stack}>
                <Month data={data} name={name} tones={tones} />
                {data.current ? <Now data={data} agentId={agentId} name={name} /> : null}
                {data.sources.length > 0 ? (
                  <BySource
                    data={data}
                    name={name}
                    onApi={!agent?.brain || agent.brain.kind === "model"}
                    apiTone={apiTone}
                  />
                ) : null}
                <AgentUsageCapsCard agentId={agentId} />
              </View>
            </Loaded>
          ) : null}
        </LayoutAnimationConfig>
      </ScrollView>
    </View>
  );
}

/** Builds day columns in O(days) via a date-indexed Map instead of per-day linear scans. */
export function buildUsageMonthColumns(
  month: string,
  days: readonly { date: string; tokens: Record<string, number> }[],
  tones: ReadonlyMap<string, string>,
) {
  const byDate = new Map<string, { date: string; tokens: Record<string, number> }>();
  let max = 1;
  for (const day of days) {
    byDate.set(day.date, day);
    let sum = 0;
    for (const value of Object.values(day.tokens)) sum += value;
    if (sum > max) max = sum;
  }
  const daysInMonth = new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0).getDate();
  const columns = Array.from({ length: daysInMonth }, (_, i) => {
    const date = `${month}-${String(i + 1).padStart(2, "0")}`;
    const day = byDate.get(date);
    if (!day) return { key: date, parts: [], ahead: true };
    return {
      key: date,
      parts: Object.entries(day.tokens).map(([key, n]) => ({
        key,
        value: (n / max) * 100,
        color: tones.get(key) ?? "#888888",
      })),
    };
  });
  return { daysInMonth, columns };
}

const Month = memo(function Month({
  data,
  name,
  tones,
}: {
  data: AgentPlanUsage;
  name: string;
  tones: Map<string, string>;
}) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const g = useMemo(() => agentGrammar(name), [name]);
  const month = useMemo(() => formatMonth(lang, new Date(`${data.month}-15T12:00:00`)), [lang, data.month]);
  const { daysInMonth, columns } = useMemo(
    () => buildUsageMonthColumns(data.month, data.days, tones),
    [data.month, data.days, tones],
  );
  const used = useMemo(() => data.sources.filter((s) => s.tokens > 0), [data.sources]);
  const sentence = useMemo(
    () =>
      data.tokens > 0
        ? t("usageViews.agent.sentence", {
            ...g,
            month,
            tokens: formatTokensShort(t, lang, data.tokens),
            parts: joinNames(
              used.map((s) => usageSourcePart(t, lang, s)),
              t,
            ),
          })
        : "",
    [data.tokens, t, g, month, lang, used],
  );
  const equivalentAmount = useMemo(
    () => (typeof data.equivalentUsd === "number" && data.equivalentUsd > 0 ? formatUsd(lang, data.equivalentUsd) : ""),
    [lang, data.equivalentUsd],
  );
  return (
    <UsageCard icon="chart" title={t("usageViews.agent.title", g)}>
      {data.tokens === 0 ? (
        <Text variant="small" tone="muted">
          {t("usageViews.agent.empty", { ...g, month })}
        </Text>
      ) : (
        <>
          <Text variant="title" tone="ink" style={styles.sentence}>
            {sentence}
          </Text>
          {equivalentAmount ? (
            <InfoHint
              name={t("common.about", { label: t("usageViews.apiPrice") })}
              text={t("usageViews.apiPriceHint")}
              variant="small"
            >
              <Text variant="small" tone="muted">
                {t("usageViews.agent.equivalent", { amount: equivalentAmount })}
              </Text>
            </InfoHint>
          ) : null}
          <UsageDays
            days={columns}
            label={t("usageViews.agent.daysLabel", { month })}
            marks={[1, 8, 15, 22, daysInMonth]}
          />
          <View style={styles.legend}>
            {used.map((s) => (
              <View key={s.key} style={styles.legendItem}>
                <Swatch color={tones.get(s.key) ?? "#888888"} />
                <Text variant="small" tone="muted">
                  {usageSourceName(t, s)}
                </Text>
              </View>
            ))}
          </View>
        </>
      )}
    </UsageCard>
  );
});

const Now = memo(function Now({ data, agentId, name }: { data: AgentPlanUsage; agentId: string; name: string }) {
  const { t, i18n } = useTranslation();
  const dir = useDirectory();
  const g = agentGrammar(name);
  const current = data.current;
  if (!current) return null;
  // Who else thinks with it now; one that used it earlier this month only counts in the windows' parts.
  const others = current.agents
    .filter((a) => a.now && a.agentId !== agentId)
    .map((a) => dir.agentById.get(a.agentId)?.name ?? a.name);
  return (
    <UsageCard
      icon="clock"
      title={t("usageViews.agent.now")}
      footer={t("usageViews.agent.estimateShort")}
      footerHint={{
        name: t("common.about", { label: t("usageViews.agent.now") }),
        text: t("usageViews.agent.estimate", { ...g, brand: brandOf(current) }),
      }}
    >
      <AccountHead
        account={current}
        extra={others.length ? t("usageViews.agent.sharedWith", { names: joinNames(others, t) }) : null}
      />
      {current.usage ? (
        <PlanMeter
          usage={partedUsage(
            current.usage,
            (parts) => {
              const mine = parts.find((p) => p.agentId === agentId);
              return mine
                ? t("usageViews.agent.part", { ...g, percent: formatPercent(i18n.language, mine.percent) })
                : undefined;
            },
            agentId,
          )}
        />
      ) : (
        <Text variant="small" tone="muted">
          {noWindowsText(t, current)}
        </Text>
      )}
      <PlanModels usage={current.usage} provider={current.provider} />
    </UsageCard>
  );
});

/** The month by account (at phone width the web drops the bars: the name, then the tokens and what they're worth). */
const BySource = memo(function BySource({
  data,
  name,
  onApi,
  apiTone,
}: {
  data: AgentPlanUsage;
  name: string;
  onApi: boolean;
  apiTone: string;
}) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const c = useColors();
  const g = useMemo(() => agentGrammar(name), [name]);
  const rows = useMemo(
    () =>
      data.sources.map((s) => ({
        s,
        when:
          s.type === "plan" && !s.now && s.lastDay
            ? t("usageViews.agent.until", { date: formatShortDate(lang, `${s.lastDay}T12:00:00`) })
            : s.now
              ? t("usageViews.agent.nowTag")
              : null,
        money:
          s.type === "api"
            ? s.costUsd !== undefined
              ? t("usageViews.paid", { amount: formatUsd(lang, s.costUsd) })
              : s.budgetPercent !== undefined
                ? t("usageViews.budgetShare", { percent: formatPercent(lang, s.budgetPercent) })
                : null
            : typeof s.equivalentUsd === "number"
              ? t("usageViews.equivalent", { amount: formatUsd(lang, s.equivalentUsd) })
              : t("usageViews.agent.ofMonth", { percent: formatPercent(lang, s.share) }),
        tokensText: formatTokensShort(t, lang, s.tokens),
      })),
    [data.sources, lang, t],
  );
  return (
    <UsageCard icon="drive" title={t("usageViews.agent.byAccount")}>
      <View>
        {rows.map(({ s, when, money, tokensText }, i) => (
          <View
            key={s.key}
            style={[styles.source, i > 0 && { borderTopColor: c.line, borderTopWidth: StyleSheet.hairlineWidth }]}
          >
            <View>
              {s.account ? (
                <AccountHead account={s.account} extra={when} />
              ) : (
                <View style={styles.acct}>
                  {s.type === "api" ? (
                    <View style={[styles.key, { borderColor: c.line }]}>
                      <Icon name="lock" size={16} color={apiTone} />
                    </View>
                  ) : (
                    <ProviderLogo id={s.kind ?? "claude_code"} size="sm" off />
                  )}
                  <View style={styles.grow}>
                    <Text variant="callout" tone="ink" style={styles.bold}>
                      {usageSourceName(t, s)}
                    </Text>
                    <Text variant="small" tone="muted" numberOfLines={2}>
                      {s.type === "api"
                        ? t(onApi ? "usageViews.agent.apiMain" : "usageViews.agent.apiFallback", g)
                        : s.removed
                          ? t("usageViews.agent.removedSub")
                          : t("usageViews.agent.oldSub")}
                    </Text>
                  </View>
                </View>
              )}
            </View>
            <View style={styles.n}>
              <Text variant="callout" tone="ink" style={[styles.bold, styles.tabular]}>
                {tokensText}
              </Text>
              {money && s.type !== "api" && typeof s.equivalentUsd === "number" ? (
                <InfoHint
                  name={t("common.about", { label: t("usageViews.apiPrice") })}
                  text={t("usageViews.apiPriceHint")}
                  variant="small"
                >
                  <Text variant="small" tone="muted" style={styles.tabular}>
                    {money}
                  </Text>
                </InfoHint>
              ) : money ? (
                <Text variant="small" tone="muted" style={styles.tabular}>
                  {money}
                </Text>
              ) : null}
            </View>
          </View>
        ))}
      </View>
    </UsageCard>
  );
});

const styles = StyleSheet.create({
  screen: { flex: 1 },
  in: { paddingHorizontal: 16, paddingTop: 8, gap: 14 },
  // The page's own gap, for the cards that fade in together.
  stack: { gap: 14 },
  grow: { flex: 1, minWidth: 0 },
  bold: { fontWeight: "600" },
  tabular: { fontVariant: ["tabular-nums"] },
  sentence: { fontWeight: "500", lineHeight: 26 },
  legend: { flexDirection: "row", flexWrap: "wrap", rowGap: 4, columnGap: 14 },
  legendItem: { flexDirection: "row", alignItems: "center", gap: 6 },
  // The figures under the account, as wide as the row: beside it, a narrow column squeezed them and the name.
  source: { gap: 6, paddingVertical: 12 },
  acct: { flexDirection: "row", alignItems: "flex-start", gap: 12 },
  key: {
    width: 30,
    height: 30,
    borderRadius: 10,
    borderBottomLeftRadius: 4,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  n: { alignItems: "flex-start" },
});
