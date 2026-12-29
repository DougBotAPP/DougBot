import { type DeletionProofInput, useAccountDeletionPlan, useApi, useAuthConfig, useMe } from "@dougbot/client";
import {
  type AccountDeletionLine,
  accountDeletionLines,
  deletableWorkspaces,
  deletionDueFrom,
  workspaceLabel,
  workspaceNotes,
} from "@dougbot/client/lib/deletion";
import { errorCode, errorText } from "@dougbot/client/lib/errors";
import { formatShortDate } from "@dougbot/client/lib/format";
import { settingUp } from "@dougbot/client/lib/guards";
import { Alert, Button, Dialog, DialogBody, DialogFooter, Icon, type IconName, Locked } from "@dougbot/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { DeletionLine, DeletionProofField, ProofButton, useDeletionProof } from "@/components/DeleteWorkspace";
import { ErrorState, LoadingLine } from "@/components/Loading";
import { useToast } from "@/lib/toast";
import "./deletion.css";

const LINE_ICON: Record<AccountDeletionLine["kind"], IconName> = {
  when: "clock",
  closes: "trash",
  leaves: "arrowRight",
  computers: "computer",
  staysBehind: "key",
  plan: "coin",
  messages: "message",
  serverOwner: "settings",
};

/** The link that deletes one workspace, not the account: its Geral, or its onboarding while it's still being set up. */
function DeleteOrgLink({ orgId, name, setup }: { orgId: string; name: string; setup: boolean }) {
  const { t } = useTranslation();
  const label = t("deleteAccount.deleteOrg", { name });
  return setup ? (
    <Link className="ac-link" to="/onboarding" search={{ delete: 1 }}>
      {label}
    </Link>
  ) : (
    <Link
      className="ac-link"
      to="/org/$orgId/settings/$section"
      params={{ orgId, section: "general" }}
      search={{ delete: 1 }}
    >
      {label}
    </Link>
  );
}

export function DeleteAccountDialogContent({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const api = useApi();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const config = useAuthConfig().data;
  const me = useMe().data;
  const plan = useAccountDeletionPlan(open);
  const del = useMutation({
    mutationFn: (proof: DeletionProofInput) => api.account.delete(proof),
    meta: { silent: true },
    onSuccess: async () => {
      qc.clear();
      await navigate({ to: "/login" });
      toast.show(t("deleteAccount.deleted", { date: formatShortDate(i18n.language, deletionDueFrom()) }));
    },
    // A workspace that came to need me since the preflight: it shows as a blocker.
    onError: (error) => {
      if (errorCode(error) === "sole_owner") void plan.refetch();
    },
  });
  const proof = useDeletionProof(open, null, del.error);
  const pending = del.isPending || proof.thisMac.pending;
  const { reset } = del;
  useEffect(() => {
    if (open) reset();
  }, [open, reset]);
  const data = plan.data;
  const blockers = data?.soleOwner ?? [];
  const notes = workspaceNotes(t, i18n.language, me?.organizations ?? []);
  const named = (o: { id: string; name: string }) => workspaceLabel(o.name, notes.get(o.id));
  const lines = data
    ? accountDeletionLines(t, i18n.language, data, {
        cloud: config?.workspaceComputer === true,
        billing: Boolean(config?.billingUrl),
        notes,
      })
    : [];
  const ready = data !== undefined && blockers.length === 0;
  const inSetup = (orgId: string) => me?.organizations.some((o) => o.id === orgId && settingUp(o)) === true;
  const own = deletableWorkspaces(me?.organizations ?? []);

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && !pending && onClose()}
      title={t("deleteAccount.title")}
      description={t("deleteAccount.intro")}
      closeLabel={t("common.close")}
      width={520}
    >
      <form
        style={{ display: "contents" }}
        onSubmit={(e) => {
          e.preventDefault();
          if (ready && proof.ready && !del.isPending) del.mutate(proof.input);
        }}
      >
        <Locked when={pending}>
          <DialogBody>
            {plan.isError ? (
              <ErrorState error={plan.error} onRetry={() => void plan.refetch()} />
            ) : !data ? (
              <LoadingLine width={320} />
            ) : blockers.length > 0 ? (
              <>
                <h3 className="ac-card__title">{t("deleteAccount.blockers")}</h3>
                <ul className="deletion-blockers">
                  {blockers.map((o) =>
                    inSetup(o.id) ? (
                      <DeletionLine key={o.id} icon="stageTodo">
                        {t("deleteAccount.soleOwnerSettingUp", { name: named(o) })}
                        <span className="deletion-acts">
                          <Link className="ac-link" to="/onboarding">
                            {t("deleteAccount.finishSetup")}
                          </Link>
                          <DeleteOrgLink orgId={o.id} name={named(o)} setup />
                        </span>
                      </DeletionLine>
                    ) : (
                      <DeletionLine key={o.id} icon="stageTodo">
                        {t("deleteAccount.soleOwner", { name: named(o) })}
                        <span className="deletion-acts">
                          <Link
                            className="ac-link"
                            to="/org/$orgId/settings/$section"
                            params={{ orgId: o.id, section: "members" }}
                          >
                            {t("deleteAccount.openPeople")}
                          </Link>
                          <DeleteOrgLink orgId={o.id} name={named(o)} setup={false} />
                        </span>
                      </DeletionLine>
                    ),
                  )}
                </ul>
              </>
            ) : (
              <>
                <ul className="deletion-lines">
                  {lines.map((line) => (
                    <DeletionLine key={`${line.kind}:${line.text}`} icon={LINE_ICON[line.kind]}>
                      {line.text}
                      {line.links && (
                        <span className="deletion-acts">
                          {line.links.map((l) => (
                            <Link
                              key={l.label}
                              className="ac-link"
                              to="/org/$orgId/settings/$section"
                              params={{ orgId: l.orgId, section: l.section }}
                            >
                              {l.label}
                            </Link>
                          ))}
                        </span>
                      )}
                    </DeletionLine>
                  ))}
                </ul>
                {own.length > 0 && (
                  <div className="ac-iconline deletion-note">
                    <Icon name="info" size={16} />
                    <span>
                      {t("deleteAccount.oneWorkspace")}
                      <span className="deletion-acts">
                        {own.map((o) => (
                          <DeleteOrgLink key={o.id} orgId={o.id} name={named(o)} setup={settingUp(o)} />
                        ))}
                      </span>
                    </span>
                  </div>
                )}
                <DeletionProofField proof={proof} />
                {proof.alert && errorCode(del.error) !== "sole_owner" && <Alert>{errorText(t, del.error)}</Alert>}
              </>
            )}
          </DialogBody>
        </Locked>
        <DialogFooter>
          <Button type="button" onClick={onClose} disabled={pending}>
            {blockers.length > 0 ? t("common.close") : t("common.cancel")}
          </Button>
          {ready && (
            <ProofButton proof={proof} enabled busy={del.isPending}>
              {t("deleteAccount.submit")}
            </ProofButton>
          )}
        </DialogFooter>
      </form>
    </Dialog>
  );
}
