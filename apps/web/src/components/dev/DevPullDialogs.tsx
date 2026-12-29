import {
  type DevCheck,
  type DevMergeMethod,
  type DevPullRequest,
  type Mission,
  useDevActions,
  useDevCheckLog,
} from "@dougbot/client";
import { askedChanges } from "@dougbot/client/dev";
import { errorText } from "@dougbot/client/lib/errors";
import { Button, Dialog, DialogBody, DialogFooter, Icon, Segmented } from "@dougbot/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { copyText } from "@/lib/context-menu";
import { useToast } from "@/lib/toast";
import { Ghosts, Said } from "./dev-pull-shared";

export function DevDiscardDialog({
  mission: m,
  files,
  onClose,
}: {
  mission: Mission;
  files: string[];
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const { discard } = useDevActions(org.id, m.id);
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={t("devArea.discardTitle", { count: files.length })}
      description={t("devArea.discardText", { count: files.length })}
      closeLabel={t("common.close")}
    >
      <DialogBody>
        <ul className="dev-paths">
          {files.map((f) => (
            <li key={f}>
              <code>{f}</code>
            </li>
          ))}
        </ul>
      </DialogBody>
      <DialogFooter>
        <Button onClick={onClose}>{t("devArea.cancel")}</Button>
        <Button
          variant="danger"
          loading={discard.isPending}
          onClick={() =>
            discard.mutate(files, {
              onSuccess: () => {
                toast.show(t("devArea.discarded"));
                onClose();
              },
              onError: (e) => toast.show(errorText(t, e), "error"),
            })
          }
        >
          {t("devArea.discard")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

export function DevMergeDialog({
  mission: m,
  pull,
  onClose,
}: {
  mission: Mission;
  pull: DevPullRequest;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const { merge } = useDevActions(org.id, m.id);
  // The tip the person saw as it opened: a commit that lands meanwhile is refused by the server, never merged unseen.
  const [seen] = useState({ number: pull.number, headSha: pull.headSha });
  const [method, setMethod] = useState<DevMergeMethod>(pull.methods[0] ?? "merge");
  const asked = askedChanges(pull.reviews);
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={t("devArea.mergeTitle", { number: pull.number, branch: pull.baseBranch })}
      description={t("devArea.mergeText", { count: pull.files, branch: pull.baseBranch })}
      closeLabel={t("common.close")}
    >
      {(pull.methods.length > 1 || asked.length > 0) && (
        <DialogBody>
          {asked.length > 0 && (
            <p className="dev-pull__said is-asked ac-iconline">
              <Icon name="alert" size={14} />
              <span>{t("devArea.stillAsked", { names: asked.join(", ") })}</span>
            </p>
          )}
          {pull.methods.length > 1 && (
            <Segmented
              block
              label={t("devArea.method")}
              value={method}
              onValueChange={setMethod}
              options={pull.methods.map((v) => ({ value: v, label: t(`devArea.methods.${v}`) }))}
            />
          )}
        </DialogBody>
      )}
      <DialogFooter>
        <Button onClick={onClose}>{t("devArea.cancel")}</Button>
        <Button
          variant="primary"
          loading={merge.isPending}
          onClick={() =>
            merge.mutate(
              { ...seen, method },
              {
                onSuccess: () => {
                  toast.show(t("devArea.merged", { number: seen.number }));
                  onClose();
                },
                onError: (e) => {
                  toast.show(errorText(t, e), "error");
                  onClose();
                },
              },
            )
          }
        >
          {t("devArea.merge", { number: pull.number })}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/** A log ends where the check failed: it opens there, its first lines are the runner setting up. */
const toFailure = (el: HTMLPreElement | null) => {
  if (el) el.scrollTop = el.scrollHeight;
};

export function DevCheckLogDialog({
  mission: m,
  agent,
  check,
  reruns,
  onClose,
}: {
  mission: Mission;
  agent: string;
  check: DevCheck;
  reruns: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const log = useDevCheckLog(org.id, m.id, check.id);
  const { fix, rerun } = useDevActions(org.id, m.id);
  const broken = m.canAct && check.status === "failed";
  const then = (words: string) => ({
    onSuccess: () => {
      toast.show(words);
      onClose();
    },
    onError: (e: unknown) => toast.show(errorText(t, e), "error"),
  });
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      width={760}
      title={t("devArea.logTitle", { name: check.name })}
      closeLabel={t("common.close")}
    >
      <DialogBody>
        {log.isPending ? (
          <Ghosts />
        ) : log.isError ? (
          <Said icon="alert" action={<Button onClick={() => void log.refetch()}>{t("devArea.retry")}</Button>}>
            {errorText(t, log.error)}
          </Said>
        ) : (
          // biome-ignore lint/a11y/noNoninteractiveTabindex: a long log scrolls with the keys
          <pre className="dev-log" tabIndex={0} ref={toFailure}>
            {log.data.log}
          </pre>
        )}
      </DialogBody>
      <DialogFooter>
        {check.url && (
          <Button icon="external" asChild>
            <a href={check.url} target="_blank" rel="noreferrer">
              {t("devArea.onGithub")}
            </a>
          </Button>
        )}
        {log.data && (
          <Button icon="copy" onClick={() => void copyText(log.data.log, () => toast.show(t("common.copied")))}>
            {t("common.copy")}
          </Button>
        )}
        {broken && reruns && (
          <Button
            icon="refresh"
            loading={rerun.isPending}
            onClick={() => rerun.mutate(check.id, then(t("devArea.rerunning")))}
          >
            {t("devArea.rerun")}
          </Button>
        )}
        {broken && (
          <Button
            variant="primary"
            loading={fix.isPending}
            onClick={() => fix.mutate(check.id, then(t("devArea.asked", { name: agent })))}
          >
            {t("devArea.fix", { name: agent })}
          </Button>
        )}
      </DialogFooter>
    </Dialog>
  );
}
