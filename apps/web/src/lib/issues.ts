import type { Issue, IssueColumn, IssueStatus } from "@dougbot/client";
import { columnTitle, taskAgentId } from "@dougbot/client/lib/issues";
import { stepPhrase } from "@dougbot/client/lib/work";
import { useTranslation } from "react-i18next";
import { useActors } from "@/components/actors";
import { lookOf } from "@/lib/look";

export * from "@dougbot/client/lib/issues";

/** The color for the pixel pieces: the working agent's, else the first agent's (people and nobody: neutral). */
export function useAssigneeColor() {
  const { dir } = useActors();
  return (i: Pick<Issue, "assignees" | "work">) => {
    const agentId = taskAgentId(i);
    return agentId ? (lookOf(dir.agentById.get(agentId))?.color ?? "sky") : null;
  };
}

/** The step an agent is on, in the person's words ("Atualizou uma tarefa · #131", "Rodou: Rerun the tests"). */
export function useStepText() {
  const { t, i18n } = useTranslation();
  return (step: Parameters<typeof stepPhrase>[1] | undefined) => (step ? stepPhrase(t, step, i18n.language) : "");
}

/** A stage's name in the person's language ("Canceladas" for the canceled stage, as a column holds many). */
export function useStageName() {
  const { t } = useTranslation();
  return (stage: IssueStatus) => (stage === "canceled" ? t("issues.canceledColumn") : t(`issues.status.${stage}`));
}

/** A column's title: its own name, or its stage's. */
export function useColumnTitle() {
  const stageName = useStageName();
  return (col: Pick<IssueColumn, "name" | "stage">) => columnTitle(col, stageName);
}
