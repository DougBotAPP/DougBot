import { type MeetingActionProgress, useApi } from "@dougbot/client";
import { dueLabel } from "@dougbot/client/lib/format";
import { Button } from "@dougbot/ui";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useActors } from "@/components/actors";
import { useOrg } from "@/components/org-context";
import "./meeting-progress.css";

export function useMeetingProgress(sessionId: string, live = false, enabled = true) {
  const progress = useApi().meetings?.progress;
  const { org, me } = useOrg();
  return useQuery({
    queryKey: ["meetings", org.id, "progress", me.user.id, sessionId],
    queryFn: () => progress?.(org.id, sessionId) ?? Promise.resolve([]),
    enabled: enabled && Boolean(progress),
    refetchInterval: live ? 30_000 : false,
    staleTime: live ? 15_000 : 30_000,
    retry: false,
  });
}

/** Read per viewer. A recording never announces this to outside participants. */
export function LiveMeetingProgress({ sessionId }: { sessionId: string }) {
  const query = useMeetingProgress(sessionId, true);
  return query.isError || !query.data?.length ? null : <MeetingProgress items={query.data} />;
}

export function MeetingProgress({ items }: { items: MeetingActionProgress[] }) {
  const { org } = useOrg();
  const { t, i18n } = useTranslation();
  const actors = useActors();
  const [all, setAll] = useState(false);
  const closed = (item: MeetingActionProgress) => item.status === "done" || item.status === "canceled";
  const waiting = items.filter((item) => !closed(item));
  const ordered = [...waiting, ...items.filter(closed)];
  return (
    <section className="meeting-progress" aria-label={t("meetings.hub.briefing.progress")}>
      <strong>{t("meetings.hub.briefing.progress")}</strong>
      <span className="muted">
        {t("meetings.hub.briefing.counts", {
          open: waiting.length,
          done: items.filter((i) => i.status === "done").length,
          total: items.length,
        })}
      </span>
      <ul>
        {ordered.slice(0, all ? ordered.length : 3).map((item) => (
          <li key={item.issueNumber}>
            <Link
              className="ac-link"
              to="/org/$orgId/issues/$number"
              params={{ orgId: org.id, number: String(item.issueNumber) }}
            >
              #{item.issueNumber} {item.title}
            </Link>
            <div className="small muted">
              {t(`issues.status.${item.status}`)} ·{" "}
              {item.assignees.map(actors.name).join(", ") || t("issues.noAssignee")}
              {item.dueDate && <> · {dueLabel(t, i18n.language, item.dueDate)}</>}
            </div>
          </li>
        ))}
      </ul>
      {items.length > 3 && (
        <Button variant="ghost" size="sm" aria-expanded={all} onClick={() => setAll(!all)}>
          {t(all ? "meetings.hub.briefing.less" : "meetings.hub.briefing.all")}
        </Button>
      )}
    </section>
  );
}

/** A meeting task has a wider potential audience than its minutes. Read the protected text only here. */
export function MeetingTaskContext({ sessionId, number }: { sessionId: string; number: number }) {
  const { org } = useOrg();
  const { t } = useTranslation();
  const query = useMeetingProgress(sessionId);
  const item = query.data?.find((i) => i.issueNumber === number);
  if (query.isError || !item) return null;
  return (
    <div className="meeting-progress">
      <strong>{item.title}</strong>
      <Link
        className="ac-link"
        to="/org/$orgId/meetings"
        params={{ orgId: org.id }}
        search={{ tab: "library", session: sessionId }}
      >
        {t("meetings.hub.briefing.minutes")}
      </Link>
    </div>
  );
}
