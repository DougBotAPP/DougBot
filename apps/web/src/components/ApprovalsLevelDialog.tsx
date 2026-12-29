import {
  type Agent,
  type Approval,
  type ApprovalsLevel,
  useAgents,
  useChangeWhenAsks,
  useSettings,
  useSetWorkspaceApprovalsLevel,
  useUndoWhenAsks,
} from "@dougbot/client";
import { approvalsLevelOf, changesWhenAsks, ownApprovalsCount } from "@dougbot/client/lib/approvals-level";
import { can } from "@dougbot/client/lib/permissions";
import { Button, Checkbox, cx, InfoHint } from "@dougbot/ui";
import { lazy, Suspense, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";
import type { ApprovalsLevelDialogProps } from "./ApprovalsLevelDialogBody";

const LazyApprovalsLevelDialogBody = lazy(() =>
  import("./ApprovalsLevelDialogBody").then((m) => ({ default: m.ApprovalsLevelDialogBody })),
);

/**
 * The three approvals levels in a dialog (ADR 0173): renders nothing while closed so chat approvals and settings rows
 * never mount closed Radix Dialog subtrees until opened.
 */
export function ApprovalsLevelDialog(props: ApprovalsLevelDialogProps) {
  if (!props.open) return null;
  return (
    <Suspense fallback={null}>
      <LazyApprovalsLevelDialogBody {...props} />
    </Suspense>
  );
}

/**
 * "Mudar quando perguntar" under a waiting approval, for who decides it and may set its agent's level: the agent's
 * three choices open in place. Choosing approves nothing. Who may set the workspace's level also gets "Para todos os
 * agentes do workspace", which sets it and clears every agent's own choice. A toast says the new choice, with Desfazer.
 */
export function WhenAsksLink({
  approval,
  agent,
  className,
}: {
  approval: Approval;
  agent: Agent | undefined;
  className?: string;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const change = useChangeWhenAsks(org.id);
  const undo = useUndoWhenAsks(org.id);
  const [open, setOpen] = useState(false);
  const [everyAgent, setEveryAgent] = useState(false);
  const boxId = useId();
  if (!agent || !changesWhenAsks(agent, approval)) return null;
  const choose = (level: ApprovalsLevel, neverAskReason?: string) => {
    const all = everyAgent;
    change.mutate(
      { agentId: agent.id, level, everyAgent: all, ...(neverAskReason ? { neverAskReason } : {}) },
      {
        onSuccess: (before) => {
          setOpen(false);
          const words = t(`approvalsLevel.${level}.title`);
          toast.show(
            all
              ? t("approvalsLevel.nowEveryAgent", { level: words })
              : t("approvalsLevel.now", { name: agent.name, level: words }),
            "info",
            { label: t("approvalsLevel.undo"), run: () => undo.mutate({ before, everyAgent: all }) },
          );
        },
      },
    );
  };
  const saving = change.isPending || undo.isPending;
  return (
    <>
      <Button
        variant="link"
        className={cx("when-asks", className)}
        disabled={saving}
        onClick={() => {
          setEveryAgent(false);
          setOpen(true);
        }}
      >
        {t("approvalsLevel.change")}
      </Button>
      {open && (
        <ApprovalsLevelDialog
          open
          onOpenChange={setOpen}
          description={t("approvalsLevel.lead", { name: agent.name })}
          // For every agent, the agent's own level is no answer: each choice, its level too, sets the workspace's.
          value={
            (change.isPending ? change.variables?.level : undefined) ?? (everyAgent ? null : approvalsLevelOf(agent))
          }
          saving={saving}
          onChoose={choose}
          askReason={everyAgent || !agent.neverAskReasonSet}
        >
          {/* The workspace's level reaches private agents too: owners and administrators only (ADR 0085 addendum of
              2026-11-17, the server's `setWorkspaceApprovalsLevel`). */}
          {can(org, "administrator") && (
            <label htmlFor={boxId} className="scope-row">
              <Checkbox id={boxId} checked={everyAgent} onCheckedChange={setEveryAgent} disabled={saving} />
              <span className="scope-row__text">{t("approvalsLevel.everyAgent")}</span>
            </label>
          )}
        </ApprovalsLevelDialog>
      )}
    </>
  );
}

function OwnAgentsNote({ orgId }: { orgId: string }) {
  const { t } = useTranslation();
  const agents = useAgents(orgId).data ?? [];
  const own = ownApprovalsCount(agents);
  if (own <= 0) return null;
  return <p className="small muted">{t("approvalsLevel.ownAgents", { count: own })}</p>;
}

/**
 * Settings → Aprovações (ADR 0173 addendum 2026-11-15), for who may set every agent's level, private ones included
 * (owners and administrators, ADR 0085 addendum of 2026-11-17): the workspace's level, which every agent without its
 * own choice follows. The dialog says how many agents keep their own.
 */
export function WorkspaceApprovalsRow() {
  const { org } = useOrg();
  if (!can(org, "administrator")) return null;
  return <WorkspaceApprovalsRowInner orgId={org.id} />;
}

function WorkspaceApprovalsRowInner({ orgId }: { orgId: string }) {
  const { t } = useTranslation();
  const settings = useSettings(orgId);
  const set = useSetWorkspaceApprovalsLevel(orgId);
  const [open, setOpen] = useState(false);
  const title = t("approvalsLevel.title");
  const level = (set.isPending ? set.variables?.level : undefined) ?? settings.data?.approvalsLevel ?? "risky";
  return (
    <div className="settings-row ac-actrow" data-setting="approvals-level">
      <div className="settings-row__text ac-actrow__text">
        <span className="ac-hintline">
          <span className="settings-row__label">{title}</span>
          <InfoHint name={t("common.about", { label: title })}>{t("approvalsLevel.workspaceHelp")}</InfoHint>
        </span>
      </div>
      <div className="settings-row__control">
        <span className="settings-row__value">{t(`approvalsLevel.${level}.title`)}</span>
        <Button size="sm" type="button" disabled={!settings.data} onClick={() => setOpen(true)}>
          {t("approvalsLevel.edit")}
        </Button>
      </div>
      {open && (
        <ApprovalsLevelDialog
          open
          onOpenChange={setOpen}
          description={t("approvalsLevel.workspaceLead")}
          value={level}
          saving={set.isPending}
          onChoose={(next, neverAskReason) =>
            set.mutate(
              { level: next, ...(neverAskReason ? { neverAskReason } : {}) },
              { onSuccess: () => setOpen(false) },
            )
          }
          askReason
        >
          <OwnAgentsNote orgId={orgId} />
        </ApprovalsLevelDialog>
      )}
    </div>
  );
}
