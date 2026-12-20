import { MODEL_TIERS, type ModelTier } from "@dougbot/providers";
import { AUTO_EFFORTS, type AutoEffort, brainModelForTier, EFFORT_CRITERIA, TIER_CRITERIA } from "../auto-model";
import { ForbiddenError } from "../errors";
import { type Judge, type JudgeQuestion, judgeNameFor } from "../judge";
import { type CrewSetting, crewModels } from "./crew";

export function canUseCrewJev(judge: Judge | undefined, orgId: string): judge is Judge {
  return !!judge && judgeNameFor(judge, orgId) === "jev";
}

export function validRouting(s: CrewSetting) {
  return (
    s.jev === undefined ||
    (s.jev === "model" && s.model === undefined) ||
    (s.jev === "effort" && s.effort === undefined) ||
    (s.jev === "both" && s.model === undefined && s.effort === undefined)
  );
}

// Only the dimensions explicitly selected by the owner go to Jev. Neither
// the question nor the individual instructions leave the Codex session.
export async function crewRoute(
  judge: Judge | undefined,
  orgId: string,
  agentId: string,
  leader: string,
  setting: CrewSetting,
  size: number,
) {
  if (!validRouting(setting) || (setting.model && !crewModels().includes(setting.model))) throw new ForbiddenError();
  const coding = setting.delivery === "code";
  const fallback: AutoEffort = coding || setting.specialty === "risks" ? "high" : "medium";
  const local = {
    model: setting.model ?? leader,
    effort: setting.effort ?? fallback,
    routing: setting.model && setting.effort ? "manual" : "local",
  };
  if (!setting.jev || !canUseCrewJev(judge, orgId)) return local;

  const questions: Record<string, JudgeQuestion> = {};
  if (setting.jev !== "effort")
    questions.tier = {
      type: "choice",
      instructions: "Pick the model tier for this engineering specialist's assignment.",
      criteria: TIER_CRITERIA,
    };
  if (setting.jev !== "model")
    questions.effort = {
      type: "choice",
      instructions: "Pick the reasoning effort for this engineering specialist's assignment.",
      criteria: EFFORT_CRITERIA,
    };
  const timeoutMs = 2500;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answers = await Promise.race([
      judge.ask({
        orgId,
        agentId,
        kind: "auto_model",
        calibrated: true,
        timeoutMs,
        questions,
        state: {
          specialty: setting.specialty,
          delivery: setting.delivery ?? "advice",
          size: size > 1500 ? "long" : "short",
        },
      }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
    if (!answers) return local;
    const tier = questions.tier && (answers.tier?.choice as ModelTier | undefined);
    const effort = questions.effort && (answers.effort?.choice as AutoEffort | undefined);
    const suggested = tier && MODEL_TIERS.includes(tier) ? brainModelForTier("codex", tier) : undefined;
    const useModel = suggested && crewModels().includes(suggested);
    const useEffort = effort && AUTO_EFFORTS.includes(effort);
    return {
      model: useModel ? suggested : local.model,
      effort: useEffort ? effort : local.effort,
      routing: useModel || useEffort ? "jev" : "local",
    };
  } catch {
    return local;
  } finally {
    clearTimeout(timer);
  }
}
