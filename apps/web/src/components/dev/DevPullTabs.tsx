import { type DevCheck, type DevPull, type DevPullRequest, type Mission, useDevActions } from "@dougbot/client";
import { checksInOrder } from "@dougbot/client/dev";
import { errorText } from "@dougbot/client/lib/errors";
import { timeAgo } from "@dougbot/client/lib/format";
import { Button, Icon, type IconName, Spinner } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";
import { Said } from "./dev-pull-shared";

const CHECK_ICON: Record<DevCheck["status"], IconName> = {
  queued: "clock",
  running: "clock",
  passed: "check",
  failed: "close",
  skipped: "dash",
  canceled: "block",
};

export function DevChecksTab({
  mission: m,
  gh,
  onLog,
}: {
  mission: Mission;
  gh: DevPull;
  onLog: (check: DevCheck) => void;
}) {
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

export function DevReviewsTab({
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
