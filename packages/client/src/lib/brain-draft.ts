import type { AgentBrain, AgentBrainInput, RoutineBrainInput } from "../api/types";

/*
 * An AI picked in a form before anything is saved: a routine's own (docs/adr/doug-0085-routine-brain.md) and who
 * programs a mission (docs/adr/doug-0217-dev-area.md). The picker reads the view with the draft in it, and each pick
 * goes back into the draft whole.
 */

/** `base` (what would think with nothing picked) with the draft in it, and the API model the picker marks. */
export function draftedBrain<V extends AgentBrain>(
  base: V,
  baseApiModel: string,
  draft: RoutineBrainInput | null | undefined,
): { view: V; apiModel: string } {
  if (!draft) return { view: base, apiModel: baseApiModel };
  const pick = draft.brain;
  const brain = pick?.brain ?? (draft.model !== undefined ? "model" : base.brain);
  const same = brain === base.brain;
  const plan = brain !== "model";
  const model = !plan ? null : pick?.model !== undefined ? pick.model : same ? base.model : null;
  return {
    view: {
      ...base,
      brain,
      model,
      effectiveModel: !plan
        ? null
        : (model ?? (same ? base.effectiveModel : (base.options.find((o) => o.kind === brain)?.defaultModel ?? null))),
      account: !plan ? null : pick?.account !== undefined ? pick.account : same ? base.account : null,
      effort: pick?.effort !== undefined ? pick.effort : same ? base.effort : null,
    },
    apiModel: draft.model ?? baseApiModel,
  };
}

/** The draft after a pick in the picker (`BrainTarget.apply`): what it didn't say stays as `view` has it. */
export function pickedInto(
  view: AgentBrain,
  draft: RoutineBrainInput | null | undefined,
  pick: AgentBrainInput | null,
  model: string | undefined,
): RoutineBrainInput {
  const brain = pick?.brain ?? (model !== undefined ? "model" : view.brain);
  // Another AI starts on its own account, model and effort, never on the last one's.
  const same = brain === view.brain;
  return {
    brain: {
      brain,
      model: pick?.model !== undefined ? pick.model : same ? view.model : null,
      account: pick?.account !== undefined ? pick.account : same ? view.account : null,
      effort: pick?.effort !== undefined ? pick.effort : same ? view.effort : null,
    },
    ...(model !== undefined
      ? { model }
      : draft?.model !== undefined && brain === "model"
        ? { model: draft.model }
        : {}),
  };
}
