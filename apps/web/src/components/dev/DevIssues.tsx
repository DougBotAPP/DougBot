import { useDevIssues } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { Button, Dialog, DialogBody, Icon, Input, Select, Skeleton } from "@dougbot/ui";
import { useDeferredValue, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";

/** A request from a GitHub issue: the repositories a request here can be about, each read as its agent reaches it. */
export function DevIssues({
  repos: offered,
  first,
  onClose,
  onPick,
}: {
  repos: { repo: string; agentId: string }[];
  /** The one to open on: the project chosen for the request. */
  first?: string;
  onClose: () => void;
  onPick: (picked: { goal: string; agentId: string; repo: string }) => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const repos = new Map(offered.map((r) => [r.repo, r.agentId]));
  const [repo, setRepo] = useState(first && repos.has(first) ? first : (offered[0]?.repo ?? ""));
  const [q, setQ] = useState("");
  const agentId = repos.get(repo) ?? "";
  const issues = useDevIssues(org.id, { agentId, repo, q: useDeferredValue(q.trim()) });
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={t("devArea.issues")}
      description={t("devArea.issuesText")}
      closeLabel={t("common.close")}
    >
      <DialogBody>
        <div className="dev-issues__find">
          {repos.size > 1 && (
            <div className="ac-field">
              <span className="ac-field__label">{t("devArea.project")}</span>
              <Select
                aria-label={t("devArea.project")}
                value={repo}
                onValueChange={setRepo}
                options={[...repos.keys()].map((r) => ({ value: r, label: r }))}
              />
            </div>
          )}
          <Input
            type="search"
            value={q}
            placeholder={t("devArea.issuesSearch")}
            aria-label={t("devArea.issuesSearch")}
            onChange={(e) => setQ(e.target.value)}
          />
        </div>
        {issues.isError ? (
          <div className="dev-issues__none">
            <p>{errorText(t, issues.error)}</p>
            <Button onClick={() => void issues.refetch()}>{t("devArea.retry")}</Button>
          </div>
        ) : issues.isPending ? (
          <ul className="dev-issues" aria-hidden="true">
            {[70, 55, 80].map((w) => (
              <li key={w} className="dev-issues__row">
                <Skeleton width={`${w}%`} height={14} />
              </li>
            ))}
          </ul>
        ) : issues.data?.length === 0 ? (
          <p className="dev-issues__none">{t("devArea.noIssues")}</p>
        ) : (
          <ul className="dev-issues">
            {issues.data.map((i) => (
              <li key={i.number}>
                <button
                  type="button"
                  className="dev-issues__row ac-iconline"
                  onClick={() =>
                    onPick({
                      goal: [`${i.title} (#${i.number})`, i.body.trim().slice(0, 1400), i.url]
                        .filter(Boolean)
                        .join("\n\n"),
                      agentId,
                      repo,
                    })
                  }
                >
                  <Icon name="issue" size={16} />
                  <span>
                    <b>{i.title}</b>
                    <small>
                      #{i.number}
                      {i.labels.length > 0 && ` · ${i.labels.slice(0, 3).join(", ")}`}
                    </small>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </DialogBody>
    </Dialog>
  );
}
