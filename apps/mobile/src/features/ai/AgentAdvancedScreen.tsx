import type { AgentBrain, AgentBrainInput, BrainSpeed } from "@dougbot/client";
import { keys, useAgentBrain, useApi, useModels } from "@dougbot/client";
import { fallbackSummary } from "@dougbot/client/lib/agent-fallback";
import {
  type Advanced,
  advancedSummary,
  effortOf,
  isAdvancedDefault,
  modelSetsEffort,
  SPEEDS,
  viewSpeedFits,
} from "@dougbot/client/lib/brain-advanced";
import {
  autoContextLine,
  type ContextLimit,
  contextChoices,
  contextSize,
  isContextLimit,
} from "@dougbot/client/lib/context-limits";
import { isAuto } from "@dougbot/client/lib/providers";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useOrg } from "@/providers/org";
import { GroupedHeader, GroupedList, GroupedRow, useToast } from "@/ui";
import { router } from "@/ui/navigation";
import { useColors, useDirectory } from "../shared/hooks";
import { agentLook } from "../shared/logic";
import { PushedHeader } from "../shared/parts";
import { RetryLine } from "../shared/TeamSkyEmpty";
import { openAgentFallback } from "./AgentFallbackScreen";
import { EffortRamp, useBrainChoice, useEffortChoice } from "./EffortRamp";
import { accountKindOf, advancedResetInput, agentChain } from "./logic";

/*
 * An agent's "Configuração avançada" on the phone (ADR 0086), the web's dialog over "Quem pensa" as a screen of its
 * own, opened from "Pensa com" by its owner or an admin: how it thinks (effort on its computer, a ramp with a fixed
 * model and a row that says "Automático" picks it otherwise; Velocidade where it applies; the context window, any
 * brain) and "Só esta conta" where its account could move on at a limit. Each choice saves at once, like the rest of
 * "Pensa com"; "Voltar ao padrão" puts them all back.
 */

/** Opens an agent's advanced settings. */
export const openAgentAdvanced = (agentId: string) => router.push(`/agent-advanced/${agentId}` as never);

/** What the agent's view says for the advanced settings (a limit past its model's window reads as none). */
export const advancedOf = (view: AgentBrain, options?: readonly ContextLimit[]): Advanced => {
  const tokens = isContextLimit(view.contextTokens) ? view.contextTokens : null;
  return {
    effort: effortOf(view.brain, view.effort),
    speed: viewSpeedFits(view) ? view.speed : "standard",
    contextTokens: tokens !== null && (!options || options.includes(tokens)) ? tokens : null,
  };
};

export function AgentAdvancedScreen({ agentId }: { agentId: string }) {
  const { t, i18n } = useTranslation();
  const { orgId } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const c = useColors();
  const insets = useSafeAreaInsets();
  const dir = useDirectory();
  const agent = dir.agentById.get(agentId);
  const brain = useAgentBrain(orgId, agentId);
  const models = useModels();
  const [busy, setBusy] = useState(false);
  const view = brain.data;
  const kind = accountKindOf(view?.brain);
  const autoModel = view?.brain === "model" ? isAuto(agent?.model) : isAuto(view?.effectiveModel);
  // The sizes under the window of the model it thinks with ("Automático": any of its line).
  const options = !view
    ? []
    : view.brain === "model"
      ? contextChoices(autoModel ? undefined : models.data?.models.find((m) => m.id === agent?.model))
      : contextChoices(
          autoModel
            ? undefined
            : view.options.find((o) => o.kind === view.brain)?.models.find((m) => m.value === view.effectiveModel),
        );
  // "Só esta conta" where its account could move on, or where it is on: a right hand's own plan never moves.
  const pinShown =
    view !== undefined &&
    !view.scope &&
    (agentChain(view, agentId, agent?.ownerUserId).moves || view.accountPinned === true);
  const advancedNow = (v: AgentBrain) => ({
    ...advancedOf(v, options),
    ...(pinShown ? { accountPinned: v.accountPinned === true } : {}),
  });
  const now = view ? advancedNow(view) : null;
  const may = !busy && view?.canEdit === true;
  const effort = useEffortChoice(agentId, now?.effort);
  const speed = useBrainChoice<BrainSpeed>(agentId, now?.speed ?? "standard", (value) => ({ speed: value }));

  /** Saves at once and says what the row on "Pensa com" will say now (or `done`). */
  const save = async (input: AgentBrainInput, done?: string) => {
    setBusy(true);
    try {
      const next = await api.agents.setBrain(orgId, agentId, input);
      qc.setQueryData(keys.agentBrain(orgId, agentId), next);
      const line = advancedSummary(t, i18n.language, {
        kind: next.brain,
        autoModel,
        now: advancedNow(next),
      });
      toast({ title: done ?? line, icon: "check" });
    } catch {
      toast({ title: t("agentPage.work.failed"), icon: "x" });
    } finally {
      for (const key of [keys.agentBrain(orgId, agentId), keys.agents(orgId)])
        void qc.invalidateQueries({ queryKey: key });
      setBusy(false);
    }
  };
  const putBack = () => {
    if (!view || !now) return;
    void save(advancedResetInput(view, now, autoModel));
  };

  return (
    <View style={[styles.screen, { backgroundColor: c.grouped }]}>
      <PushedHeader title={t("agentPage.work.brain.advanced.title")} solid={false} grouped />
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={[styles.in, { paddingBottom: insets.bottom + 24 }]}
      >
        {brain.isPending ? (
          <ActivityIndicator color={c.muted} style={styles.loading} />
        ) : !view || !now ? (
          <RetryLine onRetry={() => void brain.refetch()} />
        ) : (
          <>
            {(kind || view.brain === "model") && !modelSetsEffort(view.brain, view.effectiveModel) ? (
              <View style={styles.gap}>
                <GroupedList>
                  {autoModel ? (
                    // "Automático" picks the effort too: the row says so and, on a plan, leads to a model, which
                    // brings the ramp (a key's model is chosen on its AI's screen).
                    <GroupedRow
                      label={t("agentPage.work.brain.effort")}
                      sub={t("agentPage.work.brain.effortText.auto")}
                      chevron={kind !== null}
                      onPress={kind ? () => router.push(`/agent-model/${agentId}` as never) : undefined}
                    />
                  ) : (
                    <View style={styles.ramp}>
                      <EffortRamp
                        value={effort.value}
                        onChange={effort.change}
                        color={agentLook(agent).color}
                        kind={view.brain}
                        disabled={!view.canEdit}
                      />
                    </View>
                  )}
                </GroupedList>
              </View>
            ) : null}
            {viewSpeedFits(view) ? (
              <>
                <GroupedHeader
                  hint={{
                    name: t("common.about", { label: t("agentPage.work.brain.speed") }),
                    text: t("agentPage.work.brain.speedText"),
                  }}
                >
                  {t("agentPage.work.brain.speed")}
                </GroupedHeader>
                <GroupedList>
                  {SPEEDS.map((s) => (
                    <GroupedRow
                      key={s}
                      label={t(`agentPage.work.brain.speeds.${s}`)}
                      checked={speed.value === s}
                      disabled={!view.canEdit}
                      onPress={() => s !== speed.value && speed.change(s)}
                    />
                  ))}
                </GroupedList>
              </>
            ) : null}
            <GroupedHeader>{t("agentPage.work.brain.context")}</GroupedHeader>
            <GroupedList>
              <GroupedRow
                label={t("brain.auto.label")}
                sub={autoContextLine(t, view.brain)}
                subLines={2}
                checked={now.contextTokens === null}
                disabled={!may}
                onPress={() => now.contextTokens !== null && void save({ contextTokens: null })}
              />
              {options.map((n) => (
                <GroupedRow
                  key={n}
                  label={contextSize(n)}
                  sub={t(`agentPage.work.brain.contextText.${n}`)}
                  subLines={2}
                  checked={now.contextTokens === n}
                  disabled={!may}
                  onPress={() => n !== now.contextTokens && void save({ contextTokens: n })}
                />
              ))}
            </GroupedList>
            {now?.accountPinned !== undefined ? (
              <View style={styles.gap}>
                <GroupedList>
                  <GroupedRow
                    label={t("agentPage.work.brain.pinned")}
                    hint={{
                      name: t("common.about", { label: t("agentPage.work.brain.pinned") }),
                      text: t("agentPage.work.brain.pinnedHint"),
                    }}
                    toggle={now.accountPinned}
                    disabled={!may}
                    onPress={() => void save({ accountPinned: !now.accountPinned })}
                  />
                </GroupedList>
              </View>
            ) : null}
            {!view.scope ? (
              <View style={styles.gap}>
                <GroupedList>
                  <GroupedRow
                    label={t("agentFallback.title")}
                    value={fallbackSummary(
                      t,
                      view.fallbackMode ?? (view.accountPinned ? "pinned" : "inherit"),
                      view.fallbacks?.length ?? 0,
                    )}
                    chevron
                    onPress={() => openAgentFallback(agentId)}
                  />
                </GroupedList>
              </View>
            ) : null}
            <View style={styles.gap}>
              <GroupedList>
                <GroupedRow
                  label={t("agentPage.work.brain.advanced.defaults")}
                  disabled={!may || isAdvancedDefault(view.brain, now)}
                  onPress={putBack}
                />
              </GroupedList>
            </View>
          </>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  in: { paddingHorizontal: 16, paddingTop: 8 },
  loading: { marginTop: 16 },
  // A list without a header keeps a header's room above it.
  gap: { marginTop: 20 },
  // On the rows' 14 pt edge.
  ramp: { paddingHorizontal: 14, paddingVertical: 12 },
});
