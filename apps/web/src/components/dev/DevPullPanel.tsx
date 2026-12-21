import {
  type DevChanges,
  type DevCheck,
  type DevFile,
  type DevLand,
  type DevMergeMethod,
  type DevPull,
  type DevPullRequest,
  type Mission,
  useDevActions,
  useDevCheckLog,
  useDevProjects,
} from "@dougbot/client";
import { askedChanges, checksInOrder, type DevStep, devLanding, devStep, splitPath } from "@dougbot/client/dev";
import { errorText } from "@dougbot/client/lib/errors";
import { timeAgo } from "@dougbot/client/lib/format";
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
import { useMissionControls } from "@/components/missions/MissionHeader";
import { useOrg } from "@/components/org-context";
import { copyText } from "@/lib/context-menu";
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
  folderError,
  onRetry,
  onRetryFolder,
  onFile,
  onTell,
}: {
  mission: Mission;
  agent: string;
  folder: DevChanges | undefined;
  gh: DevPull | undefined;
  /** GitHub's read failed and nothing of it is here. */
  error: unknown;
  folderError: unknown;
  onRetry: () => void;
  onRetryFolder: () => void;
  onFile: (path: string) => void;
  onTell: (body: string) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const [chosen, setTab] = useState<Tab>("changes");
  const [asking, setAsking] = useState<Asking | null>(null);
  const pull = gh?.pull ?? null;
  const branch = folder?.changes?.branch ?? gh?.branch ?? m.branch;
  const base = pull?.baseBranch ?? gh?.baseBranch ?? m.baseBranch;
  const failing = gh?.checks.filter((c) => c.status === "failed").length ?? 0;
  const talks = (pull?.reviews.length ?? 0) + (pull?.comments.length ?? 0);
  const close = () => setAsking(null);
  // Nothing of GitHub's to look at: the changes stand alone, with no tabs over them.
  const tabbed = gh ? gh.state === "ready" || gh.state === "no_branch" : !error && Boolean(m.repo);
  const tab = tabbed ? chosen : "changes";
  const named = gh?.state === "no_repo" || (!gh && !error && !m.repo) ? "changes" : "github";
  return (
    <>
      <header className="dev-pull__head">
        <div className="dev-pull__title">
          {named === "github" ? <GitHubMark size={18} /> : <Icon name="code" size={18} />}
          {named === "changes" ? (
            <h2>{t("devArea.changes")}</h2>
          ) : !gh && !error ? (
            <Skeleton width="45%" height={16} />
          ) : !gh || gh.state === "no_github" ? (
            <h2>GitHub</h2>
          ) : pull ? (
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
        {tabbed && (
          <Segmented
            block
            size="sm"
            label={t("devArea.pull")}
            value={tab}
            onValueChange={setTab}
            options={[
              { value: "changes", label: t("devArea.changes") },
              {
                value: "checks",
                label: (
                  <>
                    {t("devArea.checks")}
                    {failing > 0 && (
                      <span className="dev-pull__failing">
                        <span aria-hidden="true">{failing}</span>
                        <span className="ac-visually-hidden">{t("devArea.failing", { count: failing })}</span>
                      </span>
                    )}
                  </>
                ),
              },
              { value: "review", label: t("devArea.review"), count: talks },
            ]}
          />
        )}
      </header>
      <div className="dev-pull__body">
        {tab === "changes" ? (
          <Changes
            mission={m}
            folder={folder}
            error={folderError}
            agent={agent}
            // With GitHub's read gone too, the foot's one button asks for both again.
            onRetry={error ? undefined : onRetryFolder}
            onFile={onFile}
            onDiscard={(files) => setAsking({ kind: "discard", files })}
          />
        ) : !gh ? (
          <Ghosts />
        ) : tab === "checks" ? (
          <Checks mission={m} gh={gh} onLog={(check) => setAsking({ kind: "log", check })} />
        ) : (
          <Reviews pull={pull} agent={agent} onFile={onFile} onTell={m.canAct ? onTell : undefined} />
        )}
      </div>
      <Foot
        mission={m}
        agent={agent}
        folder={folder}
        gh={gh}
        error={error}
        onRetry={() => {
          onRetry();
          if (folderError) onRetryFolder();
        }}
        onTell={onTell}
        onMerge={() => setAsking({ kind: "merge" })}
        // The list of checks has each one's log beside it already.
        onLog={tab === "checks" ? undefined : (check) => setAsking({ kind: "log", check })}
      />
      {asking?.kind === "discard" && <Discard mission={m} files={asking.files} onClose={close} />}
      {asking?.kind === "merge" && pull && <Merge mission={m} pull={pull} onClose={close} />}
      {asking?.kind === "log" && (
        <CheckLog mission={m} agent={agent} check={asking.check} reruns={Boolean(gh?.can.rerun)} onClose={close} />
      )}
    </>
  );
}

// ── What changed ─────────────────────────────────────────────────────────────

function Changes({
  mission: m,
  folder,
  error,
  agent,
  onRetry,
  onFile,
  onDiscard,
}: {
  mission: Mission;
  folder: DevChanges | undefined;
  error: unknown;
  agent: string;
  onRetry?: () => void;
  onFile: (path: string) => void;
  onDiscard: (files: string[]) => void;
}) {
  const { t } = useTranslation();
  const retry = <Button onClick={onRetry}>{t("devArea.retry")}</Button>;
  if (!folder) {
    return error ? (
      <Said icon="computer" action={onRetry && retry}>
        {t("devArea.away")}
      </Said>
    ) : (
      <Ghosts />
    );
  }
  const c = folder.changes;
  if (!c) {
    // Why they aren't here is said once, where the code would be; this says what to expect of the list.
    const { state } = folder;
    if (state === "offline" || state === "outdated" || state === "unreadable") {
      return (
        <Said icon="computer" action={state === "unreadable" && retry}>
          {t("devArea.away")}
        </Said>
      );
    }
    return (
      <Said icon="code">
        {state === "not_started" || state === "preparing"
          ? t("devArea.noChangesText", { name: agent })
          : t("devArea.noChanges")}
      </Said>
    );
  }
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
              <Button size="sm" onClick={() => onDiscard(loose.map((f) => f.path))}>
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
                <time dateTime={k.at}>{timeAgo(t, k.at)}</time>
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
                {f.from && <small className="dev-from">{t("devArea.wasNamed", { path: f.from })}</small>}
              </span>
              <PlusMinus added={f.additions} removed={f.deletions} />
              <i data-status={f.status} title={t(`devArea.fileFate.${f.status}`)}>
                <span aria-hidden="true">{f.status}</span>
                <span className="ac-visually-hidden">{t(`devArea.fileFate.${f.status}`)}</span>
              </i>
            </button>
            {onDiscard && (
              <Button
                size="sm"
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
  if (gh.checks.length === 0) return <Said icon="checks">{t("devArea.noChecks")}</Said>;
  return (
    <ul className="dev-checks">
      {checksInOrder(gh.checks).map((c) => (
        <li key={c.id} className="ac-iconline" data-status={c.status}>
          {c.status === "running" ? <Spinner size={16} /> : <Icon name={CHECK_ICON[c.status]} size={16} />}
          <div className="dev-checks__text">
            <b>{c.name}</b>
            <small>{c.summary ?? t(`devArea.checkState.${c.status}`)}</small>
            <span className="dev-checks__do">
              {c.actions && (c.status === "passed" || c.status === "failed") && (
                <Button size="sm" onClick={() => onLog(c)}>
                  {t("devArea.log")}
                </Button>
              )}
              {c.actions && m.canAct && gh.can.rerun && (c.status === "failed" || c.status === "canceled") && (
                <Button
                  size="sm"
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
                <Button size="sm" asChild>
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
  onFile,
  onTell,
}: {
  pull: DevPullRequest | null;
  agent: string;
  onFile: (path: string) => void;
  onTell?: (body: string) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const rows = pull
    ? [
        ...pull.reviews.map((r) => ({ ...r, key: `r${r.id}`, path: null, where: null, state: r.state })),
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
            <time dateTime={r.at}>{timeAgo(t, r.at)}</time>
          </p>
          {r.path && (
            <button type="button" className="dev-reviews__where" onClick={() => onFile(r.path)}>
              <code>{r.where}</code>
            </button>
          )}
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
  error,
  onRetry,
  onTell,
  onMerge,
  onLog,
}: {
  mission: Mission;
  agent: string;
  folder: DevChanges | undefined;
  gh: DevPull | undefined;
  error: unknown;
  onRetry: () => void;
  onTell: (body: string) => Promise<boolean>;
  onMerge: () => void;
  onLog?: (check: DevCheck) => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const act = useDevActions(org.id, m.id);
  const mission = useMissionControls(m);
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

  // GitHub out of reach is said here once, with its way back, over whatever can still be done on the computer.
  const miss =
    gh?.state === "no_github" ? (
      <Miss gh={gh} agent={agent} mission={m} onRetry={onRetry} />
    ) : !gh && error ? (
      <Said icon="alert" action={<Button onClick={onRetry}>{t("devArea.retry")}</Button>}>
        {errorText(t, error)}
      </Said>
    ) : null;
  const stuck = gh?.state === "ready" && !gh.can.push && (step.kind === "commit" || step.kind === "push");
  const said = stuck
    ? t("devArea.noPush", { name: agent })
    : footWords((key, options) => t(key as "devArea.writing", options) as string, step, { agent, base });
  // The project is the person's own folder: with no GitHub, bringing the work into it is the one thing to do.
  const landing = devLanding(m, folder);
  const alone = landing !== null && gh?.state !== "ready";
  let action: ReactNode = null;
  if (alone) action = null;
  else if (step.kind === "busy") {
    action = m.canAct && (
      <Button block icon="stop" loading={mission.pending} onClick={() => mission.act("stop")}>
        {t("devArea.stop")}
      </Button>
    );
  } else if (!m.canAct) action = pull?.state === "open" ? onGitHub : null;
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
        <Button block disabled={act.openPull.isPending} onClick={() => open(true)}>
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
        {check.actions && onLog && (
          <Button block onClick={() => onLog(check)}>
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
  if (landing) {
    return (
      <footer className="dev-pull__foot">
        {miss}
        {!alone && said && <FootSaid step={step}>{said}</FootSaid>}
        {action}
        <Landing mission={m} agent={agent} landing={landing} primary={alone} onTell={onTell} />
      </footer>
    );
  }
  if (!miss && !said && !action) {
    if (gh?.state !== "no_repo") return null;
    return (
      <footer className="dev-pull__foot">
        <p className="dev-pull__said ac-iconline">
          {t("devArea.noRepo")}. {t("devArea.noRepoText")}
        </p>
      </footer>
    );
  }
  return (
    <footer className="dev-pull__foot">
      {miss}
      {said && <FootSaid step={step}>{said}</FootSaid>}
      {action}
    </footer>
  );
}

function FootSaid({ step, children }: { step: DevStep; children: ReactNode }) {
  const bad = step.kind === "failed" || step.kind === "conflict";
  return (
    <p className={cx("dev-pull__said ac-iconline", bad && "is-bad")}>
      {(step.kind === "checking" || step.kind === "busy") && <Spinner size={14} />}
      {bad && <Icon name="alert" size={14} />}
      {step.kind === "merged" && <Icon name="check" size={14} />}
      {children}
    </p>
  );
}

/**
 * The work into the person's own folder (docs/adr/doug-0218-local-folder-and-cli.md): what is in the way of it stays said
 * here, the folder as it was, until it is tried again.
 */
function Landing({
  mission: m,
  agent,
  landing,
  primary,
  onTell,
}: {
  mission: Mission;
  agent: string;
  landing: { kind: "land" | "landed"; branch: string };
  primary: boolean;
  onTell: (body: string) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const { land } = useDevActions(org.id, m.id);
  // Only who connected the computer, or an admin, changes its folders: for anyone else there is no button.
  const mine = useDevProjects(org.id, m.agentId, m.repoDir).data?.state;
  const [held, setHeld] = useState<DevLand | null>(null);
  const [telling, setTelling] = useState(false);
  if (landing.kind === "landed") {
    return (
      <p className="dev-pull__said ac-iconline">
        <Icon name="check" size={14} />
        {t("devArea.local.landed", { branch: landing.branch })}
      </p>
    );
  }
  if (!m.canAct || !mine || mine === "not_yours") return null;
  const files = held ? held.files.slice(0, 3).join(", ") + (held.files.length > 3 ? "…" : "") : "";
  const why =
    held?.state === "conflict"
      ? t("devArea.local.conflict", { branch: held.branch, files })
      : held?.state === "local_changes"
        ? t("devArea.local.localChanges", { files })
        : held?.state === "in_progress"
          ? t("devArea.local.inProgress")
          : held?.state === "no_branch"
            ? t("devArea.local.noBranch")
            : null;
  return (
    <>
      {why ? (
        <p className="dev-pull__said ac-iconline is-bad" role="alert">
          <Icon name="alert" size={14} />
          {why}
        </p>
      ) : (
        primary &&
        landing.branch && <p className="dev-pull__said">{t("devArea.local.landText", { branch: landing.branch })}</p>
      )}
      {held?.state === "conflict" && (
        <Button
          block
          variant="primary"
          loading={telling}
          onClick={async () => {
            setTelling(true);
            if (await onTell(t("devArea.local.resolveAsk", { branch: held.branch }))) setHeld(null);
            setTelling(false);
          }}
        >
          {t("devArea.resolve", { name: agent })}
        </Button>
      )}
      <Button
        block
        variant={primary && held?.state !== "conflict" ? "primary" : "default"}
        icon="folder"
        loading={land.isPending}
        onClick={() =>
          land.mutate(undefined, {
            onSuccess: ({ land: got }) => {
              const done = got.state === "landed" || got.state === "already";
              setHeld(done ? null : got);
              if (done) toast.show(t("devArea.local.landed", { branch: got.branch }));
            },
            onError: (e) => toast.show(errorText(t, e), "error"),
          })
        }
      >
        {t("devArea.local.land")}
      </Button>
    </>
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

function Merge({ mission: m, pull, onClose }: { mission: Mission; pull: DevPullRequest; onClose: () => void }) {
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

function CheckLog({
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

const Said = ({ icon, action, children }: { icon: IconName; action?: ReactNode; children: ReactNode }) => (
  <div className="dev-said ac-iconline">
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
