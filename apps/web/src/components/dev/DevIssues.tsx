import { type Mission, useDevIssues } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { Dialog, DialogBody, Icon, Input, Select } from "@dougbot/ui";
import { useDeferredValue, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";

/** "Novo pedido" from a GitHub issue: the repositories the missions here work on, read as their agents reach them. */
export function DevIssues({
  missions,
  onClose,
  onPick,
}: {
  missions: Mission[];
  onClose: () => void;
  onPick: (goal: string, agentId: string) => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  // One agent per repository: the one on it most recently.
  const repos = new Map<string, string>();
  for (const m of missions) if (m.repo && !repos.has(m.repo)) repos.set(m.repo, m.agentId);
  const [repo, setRepo] = useState([...repos.keys()][0] ?? "");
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
            <Select
              aria-label={t("devArea.project")}
              value={repo}
              onValueChange={setRepo}
              options={[...repos.keys()].map((r) => ({ value: r, label: r }))}
            />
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
          <p className="dev-issues__none">{errorText(t, issues.error)}</p>
        ) : issues.data?.length === 0 ? (
          <p className="dev-issues__none">{t("devArea.noIssues")}</p>
        ) : (
          <ul className="dev-issues" aria-busy={issues.isPending || undefined}>
            {(issues.data ?? []).map((i) => (
              <li key={i.number}>
                <button
                  type="button"
                  className="dev-issues__row"
                  onClick={() =>
                    onPick(
                      [`${i.title} (#${i.number})`, i.body.trim().slice(0, 1400), i.url].filter(Boolean).join("\n\n"),
                      agentId,
                    )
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
