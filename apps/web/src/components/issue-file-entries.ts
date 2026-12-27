import type { Issue, IssueActivity } from "@dougbot/client";
import { whenAt } from "@dougbot/client/lib/format";
import { useTranslation } from "react-i18next";
import { useActors } from "@/components/actors";

/** A file of the task and where it came from ("Na criação · ontem às 17:40", "Comentário de Ana · …"). */
export interface IssueFileEntry {
  id: string;
  title: string;
  origin: string;
}

/**
 * Every file of a task, in the order they came: the ones it was created with, each comment's, the ones an agent
 * attached, then the ones linked later (sent in its conversation, an agent's report). Only what is still linked: one
 * taken off (Desfazer) or in the trash isn't.
 */
export function useIssueFileEntries(issue: Issue, activity: IssueActivity[]): IssueFileEntry[] {
  const { t, i18n } = useTranslation();
  const actors = useActors();
  const linked = new Set(issue.artifacts.map((f) => f.id));
  const seen = new Set<string>();
  const out: IssueFileEntry[] = [];
  for (const a of activity) {
    const when = whenAt(t, i18n.language, a.createdAt);
    for (const f of a.attachments ?? []) {
      if (seen.has(f.id) || !linked.has(f.id)) continue;
      seen.add(f.id);
      out.push({
        id: f.id,
        title: f.title,
        origin:
          a.kind === "comment"
            ? t("issues.files.fromComment", { name: actors.name(a.author), when })
            : a.event === "artifact_linked"
              ? t("issues.files.linked", { name: actors.name(a.author) })
              : t("issues.files.fromCreation", { when }),
      });
    }
  }
  for (const f of issue.artifacts) {
    if (seen.has(f.id)) continue;
    seen.add(f.id);
    out.push({ id: f.id, title: f.title, origin: t("issues.files.linked", { name: actors.name(f.createdBy) }) });
  }
  return out;
}
