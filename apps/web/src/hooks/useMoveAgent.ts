import type { AgentGroup } from "@dougbot/client";
import { useAgentGroupAction } from "@dougbot/client";
import { groupOf } from "@dougbot/client/lib/agent-groups";
import { errorText } from "@dougbot/client/lib/errors";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { useToast } from "@/lib/toast";

/**
 * Moves an agent into a group (`null`: out of any), at `index` among its agents, and says so in a toast with Desfazer,
 * which puts it back where it was.
 */
export function useMoveAgent(groups: AgentGroup[]) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const dir = useDirectory(org.id);
  const action = useAgentGroupAction(org.id);
  return (agentId: string, groupId: string | null, index?: number) => {
    const from = groupOf(groups, agentId);
    const at = from?.agentIds.indexOf(agentId);
    const name = dir.agentById.get(agentId)?.name ?? "";
    const to = groups.find((g) => g.id === groupId);
    action.mutate(
      { type: "move", agentId, groupId, index },
      {
        onError: (e) => toast.show(errorText(t, e), "error"),
        onSuccess: (_groups, _action, result) => {
          if ((from?.id ?? null) === groupId) return;
          const pinAt = result && result.pinnedAt >= 0 ? result.pinnedAt : undefined;
          toast.show(
            to
              ? t("agentGroups.moved", { name, group: to.name })
              : t("agentGroups.movedOut", { name, group: from?.name ?? "" }),
            "info",
            {
              label: t("agentGroups.undo"),
              run: () => action.mutate({ type: "move", agentId, groupId: from?.id ?? null, index: at, pinAt }),
            },
          );
        },
      },
    );
  };
}
