import type { TFunction } from "i18next";
import { useMemo } from "react";
import { useAiAccounts, useMachines } from "../api/feature-queries";
import { useAgentDetail, useCredentials, useModels, usePlatformKey } from "../api/queries";
import type { AgentBrain, AgentFallbackSlot } from "../api/types";
import { buildFallbackCandidates, fallbackPlanDisplay } from "./agent-fallback";
import { mayConnectPlans } from "./ai-accounts";
import { apiProviderOf, isAuto, providerLabel } from "./providers";

export const fallbackModeOf = (view?: Pick<AgentBrain, "fallbackMode" | "accountPinned">) =>
  view?.fallbackMode ?? (view?.accountPinned ? "pinned" : "inherit");

const empty: never[] = [];

/** Both editors show the same primary and alternatives. The web can have unsaved slots and a local computer name. */
export function useFallbackChoices(
  t: TFunction,
  {
    orgId,
    agentId,
    view,
    model,
    readKeys,
    enabled = true,
    slots = view?.fallbacks ?? empty,
    machineLabel = view?.computer?.name,
  }: {
    orgId: string;
    agentId: string;
    view: AgentBrain | undefined;
    model: string | undefined;
    readKeys: boolean;
    enabled?: boolean;
    slots?: AgentFallbackSlot[];
    machineLabel?: string | null;
  },
) {
  const credentialId = useAgentDetail(orgId, agentId).data?.credentialId ?? null;
  const models = useModels().data?.models ?? empty;
  const credentials = useCredentials(orgId, enabled && readKeys).data ?? empty;
  const platformKey = usePlatformKey(orgId).data === true;
  const machinesMeta = useMachines(orgId, enabled).data ?? empty;
  const aiAccounts = useAiAccounts(orgId, enabled && !!view && mayConnectPlans(view)).data?.accounts ?? empty;
  const candidates = useMemo(
    () =>
      view
        ? buildFallbackCandidates(t, {
            view,
            agent: { ...(model !== undefined ? { model } : {}), credentialId },
            models,
            credentials,
            platformKey,
            machinesMeta,
            aiAccounts,
            currentSlots: slots,
          })
        : { apis: [], plans: [], accounts: undefined },
    [t, view, model, credentialId, models, credentials, platformKey, machinesMeta, aiAccounts, slots],
  );
  const primaryDisplay = useMemo(() => {
    if (!view || model === undefined) return null;
    if (view.brain === "model") {
      const key = credentialId
        ? (credentials.find((c) => c.id === credentialId) ?? view.keys?.find((k) => k.id === credentialId))
        : undefined;
      const mark = key?.provider ?? apiProviderOf(model, models) ?? "anthropic";
      const label = isAuto(model) ? t("agentFallback.autoLabel") : (models.find((m) => m.id === model)?.label ?? model);
      return {
        mark,
        title: providerLabel(mark),
        subtitle: [key?.label ?? t("agentFallback.defaultKey"), label].filter(Boolean).join(" · "),
      };
    }
    const choices = view.options.find((o) => o.kind === view.brain)?.models;
    const label = view.effectiveModel
      ? (choices?.find((m) => m.value === view.effectiveModel)?.label ?? view.effectiveModel)
      : t("agentFallback.autoLabel");
    return {
      ...fallbackPlanDisplay(t, view.brain, view.account, candidates.accounts),
      subtitle: [machineLabel, label].filter(Boolean).join(" · "),
    };
  }, [view, model, credentials, credentialId, models, t, machineLabel, candidates.accounts]);
  return { candidates, primaryDisplay, models, aiAccounts, slots };
}
