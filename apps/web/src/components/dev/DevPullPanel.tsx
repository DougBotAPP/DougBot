import {
  type DevChanges,
  type DevCheck,
  type DevFile,
  type DevMergeMethod,
  type DevPull,
  type DevPullRequest,
  type Mission,
  useDevActions,
  useDevCheckLog,
} from "@dougbot/client";
import { type DevStep, devStep, splitPath } from "@dougbot/client/dev";
import { errorText } from "@dougbot/client/lib/errors";
import {
  Button,
  Chip,
  cx,
  Dialog,
  DialogBody,
  DialogFooter,
  Icon,
  type IconName,
  Segmented,
  Skeleton,
  Spinner,
  Textarea,
} from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { GitHubMark } from "@/components/GitHubMark";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";
import { PlusMinus } from "./DevDiff";

type Tab = "changes" | "checks" | "review";
type Asking = { kind: "discard"; files: string[] } | { kind: "merge" } | { kind: "log"; check: DevCheck };

/**
 * The branch, from the folder to main (docs/adr/doug-0217-dev-area.md): what changed, GitHub's checks and reviews, and
 * at the foot the one thing to do next (`devStep`).
 */
export function DevPullPanel({
  mission: m,
  agent,
  folder,
  gh,
  error,
  onRetry,
  onFile,
  onTell,
}: {
  mission: Mission;
  agent: string;
  folder: DevChanges | undefined;
  gh: DevPull | undefined;
  error: unknown;
  onRetry: () => void;
  onFile: (path: string) => void;
  onTell: (body: string) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<Tab>("changes");
  const [asking, setAsking] = useState<Asking | null>(null);
  const pull = gh?.pull ?? null;
  const branch = folder?.changes?.branch ?? gh?.branch ?? m.branch;
  const base = pull?.baseBranch ?? gh?.baseBranch ?? m.baseBranch;
  const failing = gh?.checks.filter((c) => c.status === "failed").length ?? 0;
  const talks = (pull?.reviews.length ?? 0) + (pull?.comments.length ?? 0);
  const close = () => setAsking(null);
  return (
    <>
      <header className="dev-pull__head">
        <div className="dev-pull__title">
          <GitHubMark size={18} />
          {pull ? (
            <>
              <h2>
                <a href={pull.url} target="_blank" rel="noreferrer">
                  PR #{pull.number}
                </a>
              </h2>
              <Chip tone={pull.state === "open" && !pull.draft ? "done" : "neutral"}>
                {t(
                  pull.state === "merged"
                    ? "devArea.word.merged"
                    : pull.state === "closed"
                      ? "devArea.closed"
                      : pull.draft
                        ? "devArea.word.draft"
                        : "devArea.word.open",
                )}
              </Chip>
              <PlusMinus added={pull.additions} removed={pull.deletions} />
            </>
          ) : (
            <h2>{t("devArea.noPullYet")}</h2>
          )}
        </div>
        {branch && (
          <p className="dev-pull__branch">
            <code>{branch}</code>
            {base && (
              <>
                <Icon name="arrowRight" size={14} />
                <code>{base}</code>
              </>
            )}
          </p>
        )}
        {/* Nothing of GitHub's to look at: the changes stand alone, with no tabs over them. */}
        {gh?.state !== "no_repo" && (
          <Segmented
            block
            size="sm"
            label={t("devArea.pull")}
            value={tab}
            onValueChange={setTab}
            options={[
              { value: "changes", label: t("devArea.changes") },
              { value: "checks", label: t("devArea.checks"), count: failing },
              { value: "review", label: t("devArea.review"), count: talks },
            ]}
          />
        )}
      </header>
      <div className="dev-pull__body">
        {tab === "changes" || gh?.state === "no_repo" ? (
          <Changes
            mission={m}
            folder={folder}
            agent={agent}
            onFile={onFile}
            onDiscard={(files) => setAsking({ kind: "discard", files })}
          />
        ) : !gh ? (
          error ? (
            <Said icon="alert" action={<Button onClick={onRetry}>{t("devArea.retry")}</Button>}>
              {errorText(t, error)}
            </Said>
          ) : (
            <Ghosts />
          )
        ) : tab === "checks" ? (
          <Checks mission={m} gh={gh} onLog={(check) => setAsking({ kind: "log", check })} />
        ) : (
          <Reviews pull={pull} agent={agent} onTell={m.canAct ? onTell : undefined} />
        )}
      </div>
      <Foot
        mission={m}
        agent={agent}
        folder={folder}
        gh={gh}
        onRetry={onRetry}
        onTell={onTell}
        onMerge={() => setAsking({ kind: "merge" })}
        onLog={(check) => setAsking({ kind: "log", check })}
      />
      {asking?.kind === "discard" && <Discard mission={m} files={asking.files} onClose={close} />}
      {asking?.kind === "merge" && pull && <Merge mission={m} pull={pull} onClose={close} />}
      {asking?.kind === "log" && <CheckLog mission={m} check={asking.check} onClose={close} />}
    </>
  );
}

// ── What changed ─────────────────────────────────────────────────────────────

function Changes({
  mission: m,
  folder,
  agent,
  onFile,
  onDiscard,
}: {
  mission: Mission;
  folder: DevChanges | undefined;
  agent: string;
  onFile: (path: string) => void;
  onDiscard: (files: string[]) => void;
}) {
  const { t } = useTranslation();
  if (!folder) return <Ghosts />;
  const c = folder.changes;
  if (!c) return <Said icon="code">{t(`devArea.folder.${folder.state}`, { computer: m.machine?.name ?? "" })}</Said>;
  const loose = c.files.filter((f) => f.loose);
  const saved = c.files.filter((f) => !f.loose);
  const drops = m.canAct && folder.state === "ready" && !folder.busy;
  if (c.files.length === 0 && c.commits.length === 0) {
    return <Said icon="code">{t("devArea.noChangesText", { name: agent })}</Said>;
  }
  return (
    <>
      {loose.length > 0 && (
        <section>
          <h3 className="dev-pull__heading">
            {t("devArea.notSaved")} <small>{loose.length}</small>
            {drops && (
              <Button size="sm" variant="ghost" onClick={() => onDiscard(loose.map((f) => f.path))}>
                {t("devArea.discard")}
              </Button>
            )}
          </h3>
          <Files files={loose} onFile={onFile} onDiscard={drops && loose.length > 1 ? onDiscard : undefined} />
        </section>
      )}
      {saved.length > 0 && (
        <section>
          <h3 className="dev-pull__heading">
            {t("devArea.inBranch")} <small>{saved.length}</small>
          </h3>
          <Files files={saved} onFile={onFile} />
        </section>
      )}
      {c.more && <p className="dev-pull__note">{t("devArea.moreFiles", { count: c.files.length })}</p>}
      {c.commits.length > 0 && (
        <section>
          <h3 className="dev-pull__heading">
            {t("devArea.commits")} <small>{c.commits.length}</small>
          </h3>
          <ul className="dev-commits">
            {c.commits.map((k) => (
              <li key={k.sha}>
                <code>{k.sha.slice(0, 7)}</code>
                <span>{k.subject}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

function Files({
  files,
  onFile,
  onDiscard,
}: {
  files: DevFile[];
  onFile: (path: string) => void;
  onDiscard?: (files: string[]) => void;
}) {
  const { t } = useTranslation();
  return (
    <ul className="dev-files">
      {files.map((f) => {
        const { dir, name } = splitPath(f.path);
        return (
          <li key={f.path}>
            <button type="button" className="dev-files__row" onClick={() => onFile(f.path)} title={f.path}>
              <span className="dev-files__name">
                <b>{name}</b> {dir && <small>{dir}</small>}
              </span>
              <PlusMinus added={f.additions} removed={f.deletions} />
              <i data-status={f.status}>{f.status}</i>
            </button>
            {onDiscard && (
              <Button
                size="sm"
                variant="ghost"
                iconOnly
                icon="undo"
                aria-label={`${t("devArea.discard")}: ${f.path}`}
                title={t("devArea.discard")}
                onClick={() => onDiscard([f.path])}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

// ── GitHub ───────────────────────────────────────────────────────────────────

const CHECK_ICON: Record<DevCheck["status"], IconName> = {
  queued: "clock",
  running: "clock",
  passed: "check",
  failed: "close",
  skipped: "dash",
  canceled: "block",
};

function Checks({ mission: m, gh, onLog }: { mission: Mission; gh: DevPull; onLog: (check: DevCheck) => void }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const { rerun } = useDevActions(org.id, m.id);
  if (gh.state === "no_github") return <Miss gh={gh} agent="" mission={m} />;
  if (gh.checks.length === 0) return <Said icon="checks">{t("devArea.noChecks")}</Said>;
  return (
    <ul className="dev-checks">
      {gh.checks.map((c) => (
        <li key={c.id} data-status={c.status}>
          {c.status === "running" ? <Spinner size={16} /> : <Icon name={CHECK_ICON[c.status]} size={16} />}
          <div className="dev-checks__text">
            <b>{c.name}</b>
            <small>{c.summary ?? t(`devArea.checkState.${c.status}`)}</small>
            <span className="dev-checks__do">
              {c.actions && (c.status === "passed" || c.status === "failed") && (
                <Button size="sm" variant="link" onClick={() => onLog(c)}>
                  {t("devArea.log")}
                </Button>
              )}
              {c.actions && m.canAct && gh.can.rerun && (c.status === "failed" || c.status === "canceled") && (
                <Button
                  size="sm"
                  variant="link"
                  disabled={rerun.isPending}
                  onClick={() =>
                    rerun.mutate(c.id, {
                      onSuccess: () => toast.show(t("devArea.rerunning")),
                      onError: (e) => toast.show(errorText(t, e), "error"),
                    })
                  }
                >
                  {t("devArea.rerun")}
                </Button>
              )}
              {!c.actions && c.url && (
                <Button size="sm" variant="link" asChild>
                  <a href={c.url} target="_blank" rel="noreferrer">
                    {t("devArea.onGithub")}
                  </a>
                </Button>
              )}
            </span>
          </div>
        </li>
      ))}
    </ul>
  );
}

function Reviews({
  pull,
  agent,
  onTell,
}: {
  pull: DevPullRequest | null;
  agent: string;
  onTell?: (body: string) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const rows = pull
    ? [
        ...pull.reviews.map((r) => ({ ...r, key: `r${r.id}`, where: null as string | null, state: r.state })),
        ...pull.comments.map((c) => ({
          ...c,
          key: `c${c.id}`,
          where: `${c.path}${c.line === null ? "" : `:${c.line}`}`,
          state: null,
        })),
      ].sort((a, b) => b.at.localeCompare(a.at))
    : [];
  if (rows.length === 0) return <Said icon="comment">{t("devArea.noReview")}</Said>;
  return (
    <ul className="dev-reviews">
      {rows.map((r) => (
        <li key={r.key}>
          <p className="dev-reviews__who">
            <a href={r.url} target="_blank" rel="noreferrer">
              {r.login}
            </a>
            {r.state && <span data-state={r.state}>{t(`devArea.reviewState.${r.state}`)}</span>}
          </p>
          {r.where && <code>{r.where}</code>}
          {r.body && <p className="dev-reviews__body">{r.body}</p>}
          {onTell && r.body && r.state !== "approved" && pull?.state === "open" && (
            <Button
              size="sm"
              onClick={() =>
                void onTell(
                  t("devArea.toAgentAsk", {
                    who: r.login,
                    where: r.where ? `\`${r.where}\`` : t("devArea.thePull"),
                    text: r.body,
                  }),
                )
              }
            >
              {t("devArea.toAgent", { name: agent })}
            </Button>
          )}
        </li>
      ))}
    </ul>
  );
}

/** Why GitHub isn't there, with the way in. */
function Miss({
  gh,
  agent,
  mission: m,
  onRetry,
}: {
  gh: DevPull;
  agent: string;
  mission: Mission;
  onRetry?: () => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const miss = gh.miss ?? "not_connected";
  const words = t(`devArea.github.${miss}`, { name: agent, repo: gh.repo ?? "" });
  if (miss === "unreachable") {
    return (
      <Said icon="alert" action={onRetry && <Button onClick={onRetry}>{t("devArea.retry")}</Button>}>
        {words}
      </Said>
    );
  }
  return (
    <Said
      icon="plug"
      action={
        <Button asChild>
          {miss === "not_connected" || miss === "not_installed" ? (
            <Link to="/org/$orgId/settings/$section" params={{ orgId: org.id, section: "connectors" }}>
              {t("devArea.connect")}
            </Link>
          ) : (
            <Link
              to="/org/$orgId/agents/$agentId"
              params={{ orgId: org.id, agentId: m.agentId }}
              search={{ tab: "access" }}
            >
              {t("devArea.access")}
            </Link>
          )}
        </Button>
      }
    >
      {words}
    </Said>
  );
}

// ── The next thing to do ─────────────────────────────────────────────────────

function Foot({
  mission: m,
  agent,
  folder,
  gh,
  onRetry,
  onTell,
  onMerge,
  onLog,
}: {
  mission: Mission;
  agent: string;
  folder: DevChanges | undefined;
  gh: DevPull | undefined;
  onRetry: () => void;
  onTell: (body: string) => Promise<boolean>;
  onMerge: () => void;
  onLog: (check: DevCheck) => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const act = useDevActions(org.id, m.id);
  const [message, setMessage] = useState("");
  const [telling, setTelling] = useState(false);
  const failed = (e: unknown) => toast.show(errorText(t, e), "error");
  const pull = gh?.pull ?? null;
  const base = pull?.baseBranch ?? gh?.baseBranch ?? m.baseBranch ?? "main";
  const step: DevStep = devStep(folder, gh);
  const onGitHub = pull ? (
    <Button block icon="external" asChild>
      <a href={pull.url} target="_blank" rel="noreferrer">
        {t("devArea.onGithub")}
      </a>
    </Button>
  ) : null;
  const push = (text?: string) =>
    act.commit.mutate(
      { message: text, push: gh?.state === "ready" && gh.can.push },
      {
        onSuccess: (out) => {
          setMessage("");
          toast.show(t(out.pushed ? "devArea.pushed" : "devArea.committed"));
        },
        onError: failed,
      },
    );

  if (gh?.state === "no_github" && step.kind === "nothing") {
    return (
      <footer className="dev-pull__foot">
        <Miss gh={gh} agent={agent} mission={m} onRetry={onRetry} />
      </footer>
    );
  }
  const said = footWords((key, options) => t(key as "devArea.busy", options) as string, step, { agent, base });
  let action: ReactNode = null;
  if (!m.canAct) action = pull?.state === "open" ? onGitHub : null;
  else if (step.kind === "commit") {
    action = (
      <>
        <Textarea
          rows={1}
          value={message}
          aria-label={t("devArea.commitPlaceholder")}
          placeholder={t("devArea.commitPlaceholder")}
          onChange={(e) => setMessage(e.target.value)}
        />
        <Button
          block
          variant="primary"
          loading={act.commit.isPending}
          onClick={() => push(message.trim() || undefined)}
        >
          {t(step.push ? "devArea.commitPush" : "devArea.commit")}
        </Button>
      </>
    );
  } else if (step.kind === "push" && gh?.can.push) {
    action = (
      <Button block variant="primary" icon="arrowUp" loading={act.commit.isPending} onClick={() => push()}>
        {t("devArea.push", { count: step.commits })}
      </Button>
    );
  } else if (step.kind === "open") {
    const open = (draft: boolean) =>
      act.openPull.mutate(
        { draft },
        {
          onSuccess: (out) => out.pull && toast.show(t("devArea.opened", { number: out.pull.number })),
          onError: failed,
        },
      );
    action = gh?.can.open ? (
      <>
        <Button block variant="primary" icon="gitPull" loading={act.openPull.isPending} onClick={() => open(false)}>
          {t("devArea.open")}
        </Button>
        <Button block variant="ghost" disabled={act.openPull.isPending} onClick={() => open(true)}>
          {t("devArea.openDraft")}
        </Button>
      </>
    ) : gh?.compareUrl ? (
      <Button block icon="external" asChild>
        <a href={gh.compareUrl} target="_blank" rel="noreferrer">
          {t("devArea.open")}
        </a>
      </Button>
    ) : null;
  } else if (step.kind === "failed") {
    const check = step.check;
    action = (
      <>
        <Button
          block
          variant="primary"
          loading={act.fix.isPending}
          onClick={() =>
            act.fix.mutate(check.id, {
              onSuccess: () => toast.show(t("devArea.asked", { name: agent })),
              onError: failed,
            })
          }
        >
          {t("devArea.fix", { name: agent })}
        </Button>
        {check.actions && (
          <Button block variant="ghost" onClick={() => onLog(check)}>
            {t("devArea.log")}
          </Button>
        )}
      </>
    );
  } else if (step.kind === "conflict") {
    action = (
      <Button
        block
        variant="primary"
        loading={telling}
        onClick={async () => {
          setTelling(true);
          await onTell(t("devArea.resolveAsk", { branch: base }));
          setTelling(false);
        }}
      >
        {t("devArea.resolve", { name: agent })}
      </Button>
    );
  } else if (step.kind === "behind" && gh?.can.update && pull) {
    action = (
      <Button
        block
        variant="primary"
        icon="refresh"
        loading={act.update.isPending}
        onClick={() =>
          act.update.mutate(
            { number: pull.number, headSha: pull.headSha },
            { onSuccess: () => toast.show(t("devArea.updated")), onError: failed },
          )
        }
      >
        {t("devArea.update")}
      </Button>
    );
  } else if (step.kind === "merge" && gh?.can.merge && pull) {
    action = (
      <Button block variant="primary" icon="gitPull" onClick={onMerge}>
        {t("devArea.merge", { number: pull.number })}
      </Button>
    );
  } else if (step.kind === "blocked" || step.kind === "draft" || step.kind === "merge" || step.kind === "behind") {
    action = onGitHub;
  }
  if (!said && !action) {
    if (gh?.state !== "no_repo") return null;
    return (
      <footer className="dev-pull__foot">
        <p className="dev-pull__said">
          {t("devArea.noRepo")}. {t("devArea.noRepoText")}
        </p>
      </footer>
    );
  }
  return (
    <footer className="dev-pull__foot">
      {said && (
        <p className={cx("dev-pull__said", (step.kind === "failed" || step.kind === "conflict") && "is-bad")}>
          {(step.kind === "checking" || step.kind === "busy") && <Spinner size={14} />}
          {(step.kind === "failed" || step.kind === "conflict") && <Icon name="alert" size={14} />}
          {step.kind === "merged" && <Icon name="check" size={14} />}
          {said}
        </p>
      )}
      {action}
    </footer>
  );
}

function footWords(
  t: (key: string, options?: Record<string, string | number>) => string,
  step: DevStep,
  o: { agent: string; base: string },
): string | null {
  switch (step.kind) {
    case "busy":
      return t("devArea.writing", { name: o.agent });
    case "checking":
      return step.total > 0
        ? t("devArea.checking", { done: step.done, total: step.total })
        : t("devArea.checkingMerge");
    case "failed":
      return t("devArea.failedCheck", { name: step.check.name });
    case "conflict":
      return t("devArea.conflict", { branch: o.base });
    case "behind":
      return t("devArea.behind", { branch: o.base });
    case "blocked":
      return t("devArea.blocked");
    case "draft":
      return t("devArea.isDraft");
    case "merged":
      return t("devArea.word.merged");
    default:
      return null;
  }
}

// ── Dialogs ──────────────────────────────────────────────────────────────────

function Discard({ mission: m, files, onClose }: { mission: Mission; files: string[]; onClose: () => void }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const { discard } = useDevActions(org.id, m.id);
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={t("devArea.discardTitle", { count: files.length })}
      description={t("devArea.discardText")}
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

function Merge({ mission: m, pull, onClose }: { mission: Mission; pull: DevPullRequest; onClose: () => void }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const { merge } = useDevActions(org.id, m.id);
  // The tip the person saw as it opened: a commit that lands meanwhile is refused by the server, never merged unseen.
  const [seen] = useState({ number: pull.number, headSha: pull.headSha });
  const [method, setMethod] = useState<DevMergeMethod>(pull.methods[0] ?? "merge");
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={t("devArea.mergeTitle", { number: pull.number, branch: pull.baseBranch })}
      description={t("devArea.mergeText", { count: pull.files, branch: pull.baseBranch })}
      closeLabel={t("common.close")}
    >
      {pull.methods.length > 1 && (
        <DialogBody>
          <Segmented
            block
            label={t("devArea.method")}
            value={method}
            onValueChange={setMethod}
            options={pull.methods.map((v) => ({ value: v, label: t(`devArea.methods.${v}`) }))}
          />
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

function CheckLog({ mission: m, check, onClose }: { mission: Mission; check: DevCheck; onClose: () => void }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const log = useDevCheckLog(org.id, m.id, check.id);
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
          <p className="dev-pull__said">{errorText(t, log.error)}</p>
        ) : (
          <pre className="dev-log">{log.data.log}</pre>
        )}
      </DialogBody>
    </Dialog>
  );
}

const Said = ({ icon, action, children }: { icon: IconName; action?: ReactNode; children: ReactNode }) => (
  <div className="dev-said">
    <Icon name={icon} size={20} />
    <p>{children}</p>
    {action}
  </div>
);

const Ghosts = () => (
  <div className="dev-wait" aria-hidden="true">
    {[80, 60, 70].map((w) => (
      <Skeleton key={w} width={`${w}%`} height={14} />
    ))}
  </div>
);
