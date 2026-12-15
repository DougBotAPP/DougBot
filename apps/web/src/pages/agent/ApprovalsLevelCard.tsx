import { type Agent, useUpdateAgent } from "@dougbot/client";
import { approvalsLevelOf, followsWorkspace, shownApprovalsLevel } from "@dougbot/client/lib/approvals-level";
import { managesAgent } from "@dougbot/client/lib/audience";
import { Card } from "@dougbot/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ApprovalsLevelDialog } from "@/components/ApprovalsLevelDialog";
import { PrefRow } from "@/components/NoticePrefs";
import { useOrg } from "@/components/org-context";
import { useAgentEdit } from "./context";

/**
 * Ferramentas e acesso → Aprovações (ADR 0173): how much the agent asks before acting, as one line with the choice
 * in sight under its name, "Segue o workspace" while it has no choice of its own. Whoever manages the agent
 * (`managesAgent`) opens the three choices from it. A choice saves at once, outside the page's save bar, and closes the dialog. Anyone else
 * reads the line.
 */
export function ApprovalsLevelCard() {
  const { t } = useTranslation();
  const { agent } = useAgentEdit();
  const [open, setOpen] = useState(false);
  const title = t("approvalsLevel.title");
  return (
    <Card as="section" aria-label={title}>
      <div className="settings-rows">
        <PrefRow
          id="agent-approvals-level"
          icon="shield"
          label={title}
          status={
            followsWorkspace(agent) ? t("approvalsLevel.follows") : t(`approvalsLevel.${approvalsLevelOf(agent)}.title`)
          }
          onOpen={managesAgent(agent) ? () => setOpen(true) : undefined}
        />
      </div>
      {open && <AgentApprovalEditor agent={agent} onClose={() => setOpen(false)} />}
    </Card>
  );
}

export function AgentApprovalEditor({ agent, onClose }: { agent: Agent; onClose: () => void }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const update = useUpdateAgent(org.id, agent.id);
  const level = shownApprovalsLevel(agent, update);
  if (!managesAgent(agent)) return null;
  return (
    <ApprovalsLevelDialog
      open
      onOpenChange={(next) => !next && onClose()}
      description={t("approvalsLevel.lead", { name: agent.name })}
      value={level}
      saving={update.isPending}
      onChoose={(next, neverAskReason) =>
        update.mutate({ approvalsLevel: next, ...(neverAskReason ? { neverAskReason } : {}) }, { onSuccess: onClose })
      }
      askReason={!agent.neverAskReasonSet}
    />
  );
}
