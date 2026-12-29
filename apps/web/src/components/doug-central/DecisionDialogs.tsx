import { ApiError, useDecideDougCentral, useDelegateDougCentral } from "@dougbot/client";
import { delegateItems, sendOutcome } from "@dougbot/client/lib/doug-central";
import { delegateGroups, dougCentralClientId } from "@dougbot/client/lib/doug-central-view";
import { errorText } from "@dougbot/client/lib/errors";
import { Button, Dialog, DialogBody, DialogFooter, DougTileLogo, Field, Icon, Textarea } from "@dougbot/ui";
import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/lib/toast";
import type { CentralDecision, CentralWorkspace } from "./model";

/** Which sheet is open over the triage, and for which decisions. */
export type DecisionSheet =
  | { kind: "approve" | "adjust" | "refuse"; decision: CentralDecision }
  | { kind: "delegate"; decisions: CentralDecision[] };

/**
 * The sheets that act on a decision (docs/adr/doug-0212-doug-central.md §4): approving something sensitive asks once
 * more, an adjustment takes the person's words, a refusal may say why, and delegating says plainly that it approves
 * nothing sensitive. Each act goes to the decision's own workspace with the person's permissions there.
 */
export function DecisionDialogs({
  sheet,
  workspaces,
  onClose,
  onDone,
}: {
  sheet: DecisionSheet | null;
  workspaces: CentralWorkspace[];
  onClose: () => void;
  onDone: () => void;
}) {
  if (!sheet) return null;
  if (sheet.kind === "delegate")
    return <DelegateSheet decisions={sheet.decisions} workspaces={workspaces} onClose={onClose} onDone={onDone} />;
  return <DecideSheet sheet={sheet} workspaces={workspaces} onClose={onClose} onDone={onDone} />;
}

function indexWorkspacesByOrg(workspaces: readonly CentralWorkspace[]): Map<string, CentralWorkspace> {
  const map = new Map<string, CentralWorkspace>();
  for (const w of workspaces) if (!map.has(w.orgId)) map.set(w.orgId, w);
  return map;
}

function DecideSheet({
  sheet,
  workspaces,
  onClose,
  onDone,
}: {
  sheet: { kind: "approve" | "adjust" | "refuse"; decision: CentralDecision };
  workspaces: CentralWorkspace[];
  onClose: () => void;
  onDone: () => void;
}) {
  const { t, i18n } = useTranslation();
  const decide = useDecideDougCentral();
  const toast = useToast();
  const [reason, setReason] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  const d = sheet.decision;
  const workspaceByOrg = useMemo(() => indexWorkspacesByOrg(workspaces), [workspaces]);
  const w = workspaceByOrg.get(d.orgId);
  const needsWords = sheet.kind === "adjust";
  const ready = !needsWords || reason.trim().length > 0;
  const submit = () => {
    if (!ready || decide.isPending) return;
    decide.mutate(
      {
        orgId: d.orgId,
        kind: d.kind,
        targetId: d.targetId,
        decision: sheet.kind,
        ...(reason.trim() ? { reason: reason.trim() } : {}),
      },
      {
        onSuccess: () => {
          toast.show(t(`dougCentral.triage.done.${sheet.kind}`), "success");
          onDone();
        },
        onError: (error) => toast.show(errorText(t, error, i18n.language), "error"),
      },
    );
    onClose();
  };
  const title =
    sheet.kind === "approve"
      ? t("dougCentral.confirm.approveTitle")
      : sheet.kind === "adjust"
        ? t("dougCentral.confirm.adjustTitle")
        : t("dougCentral.confirm.refuseTitle");
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={title}
      closeLabel={t("common.close")}
      width={460}
      initialFocus={sheet.kind === "approve" ? undefined : field}
      unsaved={reason.trim().length > 0}
      className="dgc-sheet"
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <DialogBody>
          <SheetSubject decision={d} workspace={w} />
          {sheet.kind === "approve" && (
            <ul className="dgc-sheet__notes">
              <li className="ac-iconline">
                <Icon name="shield" size={16} />
                <span>{t("dougCentral.confirm.approveBody", { workspace: w?.name ?? "" })}</span>
              </li>
              {d.review && (
                <li className="ac-iconline">
                  <Icon name="eye" size={16} />
                  <span>{t("dougCentral.confirm.approveReview")}</span>
                </li>
              )}
            </ul>
          )}
          {sheet.kind !== "approve" && (
            <Field
              label={needsWords ? t("dougCentral.confirm.adjustLabel") : t("dougCentral.confirm.refuseLabel")}
              id="dgc-decide-reason"
            >
              <Textarea
                ref={field}
                rows={3}
                value={reason}
                placeholder={needsWords ? t("dougCentral.confirm.adjustPlaceholder") : undefined}
                onChange={(e) => setReason(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    submit();
                  }
                }}
              />
            </Field>
          )}
        </DialogBody>
        <DialogFooter>
          <Button type="button" onClick={onClose}>
            {t("dougCentral.confirm.cancel")}
          </Button>
          <Button
            type="submit"
            variant={sheet.kind === "refuse" ? "danger" : "primary"}
            icon={sheet.kind === "approve" ? "check" : sheet.kind === "adjust" ? "send" : undefined}
            disabled={!ready}
          >
            {sheet.kind === "approve"
              ? t("dougCentral.confirm.approveConfirm")
              : sheet.kind === "adjust"
                ? t("dougCentral.confirm.adjustSend")
                : t("dougCentral.confirm.refuseConfirm")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

/** The decision the sheet is about, as the triage shows it: its Doug, its workspace and its title. */
function SheetSubject({ decision, workspace }: { decision: CentralDecision; workspace?: CentralWorkspace }) {
  const { t } = useTranslation();
  return (
    <div className="dgc-sheet__subject">
      {workspace && <DougTileLogo color={workspace.color} size={24} />}
      <span>
        <b>{decision.title}</b>
        <small className="dgc-ws">
          {[workspace?.name, t(`dougCentral.triage.kinds.${decision.kind}`)].filter(Boolean).join(" · ")}
        </small>
      </span>
    </div>
  );
}

/**
 * Delegating one decision or a batch: each workspace's Doug gets one message naming only its own decisions and the
 * person's words. The sheet lists how many go to each Doug before anything goes, and says delegating is no yes.
 */
function DelegateSheet({
  decisions,
  workspaces,
  onClose,
  onDone,
}: {
  decisions: CentralDecision[];
  workspaces: CentralWorkspace[];
  onClose: () => void;
  onDone: () => void;
}) {
  const { t, i18n } = useTranslation();
  const delegate = useDelegateDougCentral();
  const toast = useToast();
  const [words, setWords] = useState("");
  const [clientId] = useState(dougCentralClientId);
  const workspaceByOrg = useMemo(() => indexWorkspacesByOrg(workspaces), [workspaces]);
  const groups = useMemo(() => delegateGroups(decisions, workspaces), [decisions, workspaces]);
  const items = useMemo(() => delegateItems(decisions), [decisions]);
  const submit = () => {
    if (items.length === 0 || delegate.isPending) return;
    delegate.mutate(
      { items, clientId, ...(words.trim() ? { instruction: words.trim() } : {}) },
      {
        onSuccess: (results) => {
          const { sent, failed } = sendOutcome(results);
          if (sent.length > 0) toast.show(t("dougCentral.triage.done.delegate"), "success");
          for (const f of failed) {
            const name = workspaceByOrg.get(f.orgId)?.name ?? "";
            toast.show(`${name}: ${codeText(t, f.code, i18n.language)}`, "error");
          }
          onDone();
          onClose();
        },
        onError: (error) => toast.show(errorText(t, error, i18n.language), "error"),
      },
    );
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t("dougCentral.confirm.delegateTitle")}
      closeLabel={t("common.close")}
      width={460}
      unsaved={words.trim().length > 0}
      className="dgc-sheet"
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <DialogBody>
          {decisions.length === 1 && decisions[0] ? (
            <SheetSubject decision={decisions[0]} workspace={workspaceByOrg.get(decisions[0].orgId)} />
          ) : (
            <ul className="dgc-sheet__groups">
              {groups.map((g) => (
                <li key={g.orgId}>
                  {g.color && <DougTileLogo color={g.color} size={20} />}
                  <span className="dgc-sheet__group-name">{g.name}</span>
                  <span className="dgc-sheet__group-count">
                    {t("dougCentral.confirm.delegateEach", { count: g.count })}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <Field label={t("dougCentral.confirm.delegateLabel")} id="dgc-delegate-words">
            <Textarea
              rows={3}
              value={words}
              placeholder={t("dougCentral.confirm.delegatePlaceholder")}
              onChange={(e) => setWords(e.target.value)}
            />
          </Field>
          <p className="dgc-notice" role="note">
            <Icon name="lock" size={16} />
            <span>{t("dougCentral.confirm.delegateNote")}</span>
          </p>
        </DialogBody>
        <DialogFooter>
          <Button type="button" onClick={onClose}>
            {t("dougCentral.confirm.cancel")}
          </Button>
          <Button
            type="submit"
            variant="primary"
            icon="doug"
            loading={delegate.isPending}
            disabled={items.length === 0 || delegate.isPending}
          >
            {t("dougCentral.confirm.delegateSend")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

/** A per-workspace refusal's words, from its code (`doug_central.*`, `org.deleting`…). */
export function codeText(t: Parameters<typeof errorText>[0], code: string, locale: string): string {
  return errorText(t, new ApiError(400, code, ""), locale);
}
