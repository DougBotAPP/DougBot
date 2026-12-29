import type { QueryClient } from "@tanstack/react-query";
import type { ApiClient } from "../api/client";
import { keys } from "../api/keys";
import type { Agent, AgentBrain } from "../api/types";
import type { IntentOption } from "./ai-panel";
import { modelPickerSave, modelPickerUndo } from "./brain-picker";
import { isRightHand } from "./right-hand-id";

/** The change and its undo use the same workspace, scope and refresh even if the sheet has closed. */
export async function changeAi(
  api: ApiClient,
  qc: QueryClient,
  orgId: string,
  agent: Pick<Agent, "id" | "model" | "builtin">,
  view: Pick<AgentBrain, "brain" | "account" | "model" | "effort" | "options">,
  chosen: Pick<IntentOption, "tile" | "account" | "model">,
) {
  const { id, model: apiModel } = agent;
  const { brain, account, model, effort } = view;
  const save = modelPickerSave(view, chosen.tile, chosen.account, chosen.model.value);
  const undo = modelPickerUndo({ brain, account, model, effort, apiModel }, save);
  const workspace = isRightHand(agent);
  async function apply(input: typeof save) {
    try {
      if (input.brain)
        await api.agents.setBrain(orgId, id, workspace ? { ...input.brain, scope: "workspace" } : input.brain);
      if (input.model !== undefined) await api.agents.update(orgId, id, { model: input.model });
    } finally {
      for (const queryKey of [
        keys.agentBrain(orgId, id),
        keys.agents(orgId),
        keys.aiStatus(orgId),
        keys.aiAccounts(orgId),
      ])
        void qc.invalidateQueries({ queryKey });
    }
  }
  await apply(save);
  return () => apply(undo);
}
