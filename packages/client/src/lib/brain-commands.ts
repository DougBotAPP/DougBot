import type { QueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import type { ApiClient } from "../api/client";
import { keys } from "../api/keys";
import type { AgentBrainInput, BrainEffortSetting, RondaSchedule } from "../api/types";
import { viewSpeedFits } from "./brain-advanced";
import { CONTEXT_LIMITS, contextSize } from "./context-limits";

type Target = { api: ApiClient; qc: QueryClient; t: TFunction; orgId: string; agentId: string; channelId?: string };
const efforts: readonly BrainEffortSetting[] = ["low", "medium", "high", "xhigh", "max", "auto"];

function compactPatch(arg: string): AgentBrainInput | null {
  if (arg === "on" || arg === "off") return { autoCompact: arg === "on" };
  if (arg === "auto" || arg === "default") return { autoCompact: true, contextTokens: null };
  const contextTokens = CONTEXT_LIMITS.find((size) => String(size) === arg || contextSize(size).toLowerCase() === arg);
  return contextTokens ? { autoCompact: true, contextTokens } : null;
}

/** Null asks the caller to open its own settings UI. Only successful writes refresh the affected views. */
export async function brainCommand(
  { api, qc, t, orgId, agentId, channelId }: Target,
  command: "autocompact" | "effort" | "fast" | "model",
  value: string,
): Promise<string | null> {
  const arg = value.toLowerCase();
  const set = (patch: AgentBrainInput) => api.agents.setBrain(orgId, agentId, patch);
  let title: string;
  switch (command) {
    case "autocompact": {
      const patch = compactPatch(arg);
      if (!patch) return null;
      await set(patch);
      title = t(patch.autoCompact ? "composer.slash.toast.autoCompactOn" : "composer.slash.toast.autoCompactOff");
      break;
    }
    case "effort": {
      const effort = efforts.find((level) => level === arg);
      if (!effort) return null;
      await set({ effort });
      title = t("composer.slash.toast.effortUpdated", { effort });
      break;
    }
    case "model": {
      if (!value) return null;
      const brain = await api.agents.brain(orgId, agentId);
      if (brain.brain === "model") await api.agents.update(orgId, agentId, { model: value });
      else await set({ model: value });
      title = t("composer.slash.toast.modelUpdated", { model: value });
      break;
    }
    case "fast": {
      const brain = await api.agents.brain(orgId, agentId);
      const fast = brain.speed === "fast";
      const label = (on: boolean) => t(on ? "composer.slash.toast.fastOn" : "composer.slash.toast.fastOff");
      if (arg === "status") return label(fast);
      const on = arg === "on" || (arg !== "off" && !fast);
      await set({ speed: on ? "fast" : "standard" });
      title = on && !viewSpeedFits(brain) ? t("composer.slash.toast.fastSavedNotApplied") : label(on);
      break;
    }
  }
  void qc.invalidateQueries({ queryKey: keys.agentBrain(orgId, agentId) });
  if (channelId) {
    void qc.invalidateQueries({ queryKey: keys.agents(orgId) });
    void qc.invalidateQueries({ queryKey: ["org", orgId, "channel", channelId, "context-status"] });
  }
  return title;
}

export function reloadSkills(api: ApiClient, qc: QueryClient, orgId: string, agentId?: string | null) {
  void qc.invalidateQueries({ queryKey: keys.skills(orgId) });
  if (agentId) void qc.invalidateQueries({ queryKey: keys.agentSkills(orgId, agentId) });
  void api.skills.computer?.(orgId).catch(() => null);
}

export const watchSchedule = (arg: string) =>
  /^ronda\s+(off|daily|three_daily|hourly)$/i.exec(arg)?.[1]?.toLowerCase() as RondaSchedule | undefined;
