import type { AiAccounts } from "@dougbot/client";
import { useAccountAssignment } from "@dougbot/client/lib/account-assignment";
import { accountLogin, accountTitle } from "@dougbot/client/lib/ai-accounts";
import { errorText } from "@dougbot/client/lib/errors";
import { namesText } from "@dougbot/client/lib/format";
import { shownName } from "@dougbot/client/lib/shown-name";
import {
  Button,
  Checkbox,
  Dialog,
  DialogBody,
  DialogFooter,
  ProviderLogo,
  Radio,
  RadioGroup,
  SearchField,
  SettingNote,
  Spinner,
} from "@dougbot/ui";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";
import "./account-assignment.css";

export function AccountAssignmentDialog({
  account: login,
  justConnected,
  onClose,
}: {
  account: AiAccounts["accounts"][number];
  justConnected: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const group = useId();
  const assignment = useAccountAssignment(org.id, login, (count) => {
    toast.show(t("aiCockpit.assignment.assigned", { count }));
    onClose();
  });
  const { account, canPick, many, ids, saving, limit, loading, unavailable } = assignment;
  const title = t(many ? "aiCockpit.assignment.assignMany" : "aiCockpit.assignment.assignOne");
  const bulkAction = assignment.showAll && (
    <Button size="sm" variant="ghost" disabled={saving} onClick={assignment.toggleAll}>
      {assignment.filteredCount
        ? t("drive.selectAll", { count: assignment.filteredCount })
        : t(assignment.clear ? "aiCockpit.assignment.clearAgents" : "aiCockpit.assignment.pickAll")}
    </Button>
  );
  const compact = !assignment.searchable && !assignment.reviewing;
  const rows = assignment.visible.map((agent) => {
    const id = `${group}-${agent.agentId}`;
    const checked = ids.includes(agent.agentId);
    const disabled = saving || (!checked && many && ids.length === limit);
    return (
      <label key={agent.agentId} className="account-agent" htmlFor={id} data-selected={checked}>
        <AgentAvatar agentId={agent.agentId} name={agent.name} size="sm" />
        <span className="account-agent__name">
          <strong>{shownName(agent.name)}</strong>
          <span className="small muted">{[`@${agent.handle}`, agent.role].filter(Boolean).join(" · ")}</span>
        </span>
        {many ? (
          <Checkbox
            id={id}
            checked={checked}
            disabled={disabled}
            onCheckedChange={() => assignment.toggle(agent.agentId)}
          />
        ) : (
          <Radio id={id} value={agent.agentId} disabled={disabled} />
        )}
      </label>
    );
  });
  return (
    <Dialog
      open
      width={500}
      title={t(justConnected ? "aiCockpit.assignment.connected" : "aiCockpit.assignment.assignAccount")}
      closeLabel={t("common.close")}
      onOpenChange={(open) => !open && !saving && onClose()}
    >
      <DialogBody>
        <div className="account-summary">
          <ProviderLogo id={account.provider ?? account.kind} size="sm" />
          <div className="account-agent__name">
            <strong>{accountTitle(account)}</strong>
            <span className="small muted">
              {[accountLogin(t, account), account.computer].filter(Boolean).join(" · ")}
            </span>
          </div>
        </div>
        {loading ? (
          <Spinner />
        ) : unavailable ? (
          <SettingNote icon="alert" live action={<Button onClick={assignment.retry}>{t("common.retry")}</Button>}>
            {t("aiCockpit.assignment.cannotAssign")}
          </SettingNote>
        ) : !canPick ? (
          <SettingNote icon="info" live>
            {t("aiCockpit.assignment.noAgentsHere")}
          </SettingNote>
        ) : (
          <>
            <div className="account-question">
              <strong id={group}>{title}</strong>
              {compact && bulkAction}
            </div>
            {assignment.searchable && !assignment.reviewing && (
              <SearchField
                size="sm"
                aria-label={t("aiCockpit.assignment.searchAgents")}
                placeholder={t("aiCockpit.assignment.searchAgents")}
                value={assignment.search}
                onChange={(event) => assignment.setSearch(event.target.value)}
                clearLabel={t("filters.clearSearch")}
                onClear={() => assignment.setSearch("")}
              />
            )}
            {!compact && (assignment.canReview || assignment.showAll) && (
              <div className="account-question">
                {assignment.canReview && (
                  <Button size="sm" disabled={saving} onClick={assignment.toggleReview}>
                    {assignment.reviewing ? t("common.back") : t("drive.selected", { count: ids.length })}
                  </Button>
                )}
                {bulkAction}
              </div>
            )}
            {!rows.length ? (
              <p className="small muted" role="status">
                {t("aiCockpit.assignment.noMatches")}
              </p>
            ) : many ? (
              <fieldset className="account-agents" aria-labelledby={group}>
                {rows}
              </fieldset>
            ) : (
              <RadioGroup
                className="account-agents"
                aria-labelledby={group}
                value={ids[0] ?? ""}
                onValueChange={assignment.toggle}
              >
                {rows}
              </RadioGroup>
            )}
            {many && ids.length === limit && (
              <SettingNote icon="info" live>
                {t("aiCockpit.assignment.assignLimit", { count: limit })}
              </SettingNote>
            )}
          </>
        )}
      </DialogBody>
      <DialogFooter
        bar={canPick && assignment.searchable}
        note={
          assignment.error ? (
            <SettingNote icon="alert" danger live>
              {errorText(t, assignment.error)}
            </SettingNote>
          ) : assignment.failed.length > 0 ? (
            <SettingNote icon="alert" danger live>
              {assignment.saved > 0 && `${t("aiCockpit.assignment.assigned", { count: assignment.saved })} `}
              {t("aiCockpit.assignment.assignFailed", { names: namesText(t, assignment.failed.map(shownName)) })}
            </SettingNote>
          ) : canPick ? (
            <span className="account-impact small muted" aria-live="polite">
              {t(ids.length ? "aiCockpit.assignment.replaceChat" : "aiCockpit.assignment.assignLater")}
              {assignment.narrowsAudience && ` ${t("aiCockpit.assignment.privatePlan")}`}
            </span>
          ) : undefined
        }
      >
        <Button disabled={saving} onClick={onClose} variant={canPick ? "default" : "primary"}>
          {t(canPick ? "aiCockpit.assignment.notNow" : "common.close")}
        </Button>
        {canPick && (
          <Button variant="primary" disabled={saving || !ids.length} loading={saving} onClick={assignment.submit}>
            {ids.length
              ? t("aiCockpit.assignment.assignCount", { count: ids.length })
              : t("aiCockpit.assignment.assign")}
          </Button>
        )}
      </DialogFooter>
    </Dialog>
  );
}
