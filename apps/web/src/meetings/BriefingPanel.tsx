import { useApi } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { Button, Skeleton } from "@dougbot/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { dateTime } from "./hub-format";

/**
 * "Briefing pré-call" (docs/adr/doug-0127-meetings-hub.md, phase 2): past meetings with the same people or about the
 * same thing, the next steps still open and the decisions taken. Loaded when opened, written again on request.
 */
export function BriefingPanel({ eventId, id }: { eventId: string; id: string }) {
  const { t, i18n } = useTranslation();
  const api = useApi();
  const { org } = useOrg();
  const qc = useQueryClient();
  const [refreshing, setRefreshing] = useState(false);
  const key = ["meetings", org.id, "briefing", eventId];
  const query = useQuery({
    queryKey: key,
    enabled: Boolean(api.meetings?.briefing),
    queryFn: () => api.meetings!.briefing!(org.id, eventId),
    staleTime: 5 * 60_000,
  });
  const refresh = async () => {
    setRefreshing(true);
    try {
      qc.setQueryData(key, await api.meetings!.briefing!(org.id, eventId, { refresh: true }));
    } finally {
      setRefreshing(false);
    }
  };

  const b = query.data;
  return (
    <div className="mh-brief" id={id}>
      {query.isPending ? (
        <Skeleton height={64} />
      ) : !b ? (
        <p className="mh-error">{errorText(t, query.error)}</p>
      ) : (
        <>
          <div className="mh-brief__head">
            <span className="mh-meeting__meta">
              <span>
                {b.relatedSessions.length === 0
                  ? "Nenhuma reunião anterior com essas pessoas ou esse assunto"
                  : `${b.relatedSessions.length} ${b.relatedSessions.length === 1 ? "reunião anterior" : "reuniões anteriores"}`}
              </span>
              <span>Atualizado {dateTime(b.generatedAt, i18n.language)}</span>
            </span>
            <Button size="sm" variant="ghost" icon="refresh" loading={refreshing} onClick={refresh}>
              Atualizar
            </Button>
          </div>
          {b.relatedSessions.length > 0 && (
            <ul className="mh-brief__list">
              {b.relatedSessions.map((s) => (
                <li key={s.id}>
                  <strong>{s.title}</strong>
                  {s.endedAt && <span className="mh-brief__when"> · {dateTime(s.endedAt, i18n.language)}</span>}
                  {s.overview && <p className="mh-brief__text">{s.overview}</p>}
                </li>
              ))}
            </ul>
          )}
          {b.openActionItems.length > 0 && (
            <div className="mh-brief__block">
              <h3 className="mh-summary__heading">Próximos passos em aberto</h3>
              <ul className="mh-summary__list">
                {b.openActionItems.map((a) => (
                  <li key={`${a.sessionId}-${a.itemId}`}>
                    {a.title}
                    <span className="mh-summary__cite">
                      {[a.ownerHint, a.dueHint ? `prazo: ${a.dueHint}` : null, a.sessionTitle]
                        .filter(Boolean)
                        .map((x) => ` · ${x}`)
                        .join("")}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {b.recentDecisions.length > 0 && (
            <div className="mh-brief__block">
              <h3 className="mh-summary__heading">Decisões anteriores</h3>
              <ul className="mh-summary__list">
                {b.recentDecisions.map((d) => (
                  <li key={`${d.sessionId}-${d.text}`}>
                    {d.text}
                    <span className="mh-summary__cite"> · {d.sessionTitle}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </div>
  );
}
