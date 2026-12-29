import type { AiAccounts, BrainEffort } from "@dougbot/client";
import { keys, useAiAccounts, useApi } from "@dougbot/client";
import { accountLogin, accountTitle, standInLevels, standInLevelText } from "@dougbot/client/lib/ai-accounts";
import { errorText } from "@dougbot/client/lib/errors";
import { brandOf } from "@dougbot/client/lib/plan-usage";
import { STAND_IN_ORDER_MAX } from "@dougbot/client/lib/plans";
import { planState, usageForModel } from "@dougbot/ui/plan-state";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useOrg } from "@/providers/org";
import { GroupedList, GroupedRow, IconButton, ProviderLogo, Text, useToast } from "@/ui";
import { useColors } from "../shared/hooks";
import { pickOne } from "../shared/PickerSheet";
import { errorHaptic, PushedHeader, successHaptic } from "../shared/parts";
import { RetryLine } from "../shared/TeamSkyEmpty";

type Account = AiAccounts["accounts"][number];

/**
 * Contas reserva (ADR doug-0003, addendum 2026-12-03), the web's card: the person's accounts that stand in, in order,
 * moved with ▲ ▼ and taken off with ×. The row under each picks how hard it thinks while it stands in. Each change saves at once.
 */
export function BackupAccountsScreen() {
  const { t } = useTranslation();
  const { orgId } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const c = useColors();
  const insets = useSafeAreaInsets();
  const ai = useAiAccounts(orgId);
  useEffect(() => {
    void api.machines.refreshAccountUsage(orgId).catch(() => undefined);
  }, [api, orgId]);
  const [busy, setBusy] = useState(false);
  const { order, rest } = useMemo(() => {
    const nextOrder: Account[] = [];
    const nextRest: Account[] = [];
    for (const a of ai.data?.accounts ?? []) {
      if (!a.mine) continue;
      if (typeof a.useOrder === "number") {
        nextOrder.push(a);
      } else if (a.status === "active" && (a.accountRole ?? "queue") === "queue") {
        nextRest.push(a);
      }
    }
    nextOrder.sort((a, b) => (a.useOrder ?? 0) - (b.useOrder ?? 0));
    return { order: nextOrder, rest: nextRest };
  }, [ai.data?.accounts]);
  const full = order.length >= STAND_IN_ORDER_MAX;

  const save = async (next: Account[], efforts?: Record<string, BrainEffort | null>) => {
    if (busy) return;
    setBusy(true);
    try {
      await api.machines.setStandInOrder(
        orgId,
        next.map((a) => a.id),
        efforts,
      );
      successHaptic();
      toast({ title: t("usageViews.standIn.saved"), icon: "check" });
      await qc.invalidateQueries({ queryKey: keys.aiAccounts(orgId) });
    } catch (error) {
      errorHaptic();
      toast({ title: errorText(t, error), icon: "x" });
    } finally {
      setBusy(false);
    }
  };
  const move = (i: number, by: -1 | 1) => {
    const next = [...order];
    const [row] = next.splice(i, 1);
    if (!row) return;
    next.splice(i + by, 0, row);
    void save(next);
  };
  const line = useCallback(
    (a: Account) =>
      [
        accountLogin(t, a) ?? brandOf(a),
        a.computer,
        a.usage ? `${planState(usageForModel(a.usage, a.kind, a.standInModel)).used}%` : null,
        a.status === "signed_out" ? t("aiCockpit.signInNeeded") : null,
        a.kind === "antigravity" ? t("aiCockpit.antigravityQuota") : null,
      ]
        .filter(Boolean)
        .join(" · "),
    [t],
  );
  const orderLines = useMemo(() => order.map((a) => line(a)), [order, line]);
  const add = async () => {
    const picked = await pickOne({
      title: t("usageViews.standIn.add"),
      options: rest.map((a) => ({ key: a.id, label: accountTitle(a), sub: line(a), subLines: 3 })),
    });
    const account = rest.find((a) => a.id === picked);
    if (account) void save([...order, account]);
  };
  const pickLevel = async (a: Account) => {
    const now = a.standInEffort ?? "auto";
    const levels = ["auto", ...standInLevels(a)] as const;
    const picked = await pickOne({
      title: a.label,
      note: t("usageViews.standIn.levelAbout"),
      value: now,
      options: levels.map((v) => ({ key: v, label: standInLevelText(t, v === "auto" ? null : v) })),
    });
    const level = levels.find((v) => v === picked);
    if (level && level !== now) void save(order, { [a.id]: level === "auto" ? null : level });
  };

  return (
    <View style={[styles.screen, { backgroundColor: c.grouped }]}>
      <PushedHeader
        title={t("usageViews.standIn.title")}
        solid={false}
        grouped
        {...(rest.length > 0 && !full
          ? {
              right: (
                <IconButton
                  icon="plus"
                  label={t("usageViews.standIn.add")}
                  disabled={busy}
                  onPress={() => void add()}
                />
              ),
            }
          : {})}
      />
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={[styles.in, { paddingBottom: insets.bottom + 24 }]}
      >
        {ai.isLoading ? <ActivityIndicator color={c.muted} /> : null}
        {full && rest.length > 0 ? (
          <Text variant="small" tone="muted">
            {t("aiCockpit.queueFull")}
          </Text>
        ) : null}
        {ai.isError ? <RetryLine onRetry={() => void ai.refetch()} /> : null}
        {ai.isSuccess && order.length === 0 ? (
          <Text variant="small" tone="muted">
            {t("usageViews.standIn.empty")}
          </Text>
        ) : null}
        {order.length > 0 ? (
          <GroupedList>
            {order.flatMap((a, i) => [
              <GroupedRow
                key={a.id}
                media
                leading={<ProviderLogo id={a.provider ?? a.kind} size="sm" />}
                label={`${i + 1}. ${accountTitle(a)}`}
                labelLines={2}
                sub={orderLines[i] ?? ""}
                subLines={3}
                disabled={busy}
                remove={{
                  label: t("usageViews.standIn.remove", { label: a.label }),
                  onPress: () => void save(order.filter((o) => o.id !== a.id)),
                }}
                buttons={[
                  {
                    icon: "up",
                    label: t("usageViews.standIn.up", { label: a.label }),
                    disabled: busy || i === 0,
                    onPress: () => move(i, -1),
                  },
                  {
                    icon: "down",
                    label: t("usageViews.standIn.down", { label: a.label }),
                    disabled: busy || i === order.length - 1,
                    onPress: () => move(i, 1),
                  },
                ]}
              />,
              ...(standInLevels(a).length > 0
                ? [
                    <GroupedRow
                      key={`${a.id}:level`}
                      label={standInLevelText(t, a.standInEffort)}
                      menu
                      disabled={busy}
                      onPress={() => void pickLevel(a)}
                    />,
                  ]
                : []),
            ])}
          </GroupedList>
        ) : null}
        <Text variant="small" tone="muted">
          {t("usageViews.standIn.about")}
        </Text>
        {order.length > 0 ? (
          <Text variant="small" tone="muted">
            {t("usageViews.standIn.last")}
          </Text>
        ) : null}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  in: { paddingHorizontal: 16, paddingTop: 8, gap: 12 },
});
