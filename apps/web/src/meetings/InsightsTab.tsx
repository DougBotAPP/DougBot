import { useApi } from "@dougbot/client";
import { Card, CardHeader, Skeleton } from "@dougbot/ui";
import { useQuery } from "@tanstack/react-query";
import { useOrg } from "@/components/org-context";
import { minutesLabel, PLATFORM_NAMES } from "./hub-format";

/**
 * Insights (docs/adr/doug-0127-meetings-hub.md): phase 1 shows the numbers already kept (meetings, minutes, per
 * platform, people heard most); questions across meetings and the summaries' themes arrive in phase 3.
 */
export function InsightsTab() {
  const api = useApi();
  const { org } = useOrg();
  const query = useQuery({
    queryKey: ["meetings", org.id, "library", "", "all"],
    enabled: Boolean(api.meetings?.library),
    queryFn: () => api.meetings!.library!(org.id, { limit: 100 }),
  });
  if (query.isPending) return <Skeleton height={120} />;
  const sessions = query.data?.sessions ?? [];
  const totals = query.data?.totals ?? { meetings: 0, minutes: 0 };
  const perPlatform = (["google_meet", "microsoft_teams"] as const).map((p) => ({
    platform: p,
    count: sessions.filter((s) => s.platform === p).length,
  }));
  const people = new Map<string, number>();
  for (const s of sessions) for (const p of s.participants) people.set(p.name, (people.get(p.name) ?? 0) + 1);
  const frequent = [...people.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  const average = sessions.length > 0 ? sessions.reduce((n, s) => n + s.durationSeconds, 0) / sessions.length : 0;

  return (
    <div className="mh-insights">
      <dl className="mh-stats">
        <div className="mh-stat">
          <dt>Reuniões</dt>
          <dd>{totals.meetings}</dd>
        </div>
        <div className="mh-stat">
          <dt>Minutos transcritos</dt>
          <dd>{totals.minutes}</dd>
        </div>
        <div className="mh-stat">
          <dt>Duração média</dt>
          <dd>{average > 0 ? minutesLabel(average) : "—"}</dd>
        </div>
        {perPlatform.map((p) => (
          <div key={p.platform} className="mh-stat">
            <dt>{PLATFORM_NAMES[p.platform]}</dt>
            <dd>{p.count}</dd>
          </div>
        ))}
      </dl>
      {frequent.length > 0 && (
        <Card>
          <CardHeader icon="members" title="Quem mais aparece nas reuniões" />
          <ol className="mh-people">
            {frequent.map(([name, n]) => (
              <li key={name}>
                <span>{name}</span>
                <span className="mh-muted">
                  {n} {n === 1 ? "reunião" : "reuniões"}
                </span>
              </li>
            ))}
          </ol>
        </Card>
      )}
      <Card>
        <CardHeader icon="sparkle" title="Em breve: perguntas entre reuniões" />
        <p className="mh-muted mh-soon">
          Pergunte ao Doug o que foi decidido sobre um cliente em todas as reuniões, veja os temas que se repetem e os
          compromissos em aberto. As atas com modelos, o briefing antes da chamada e o envio para projetos chegam antes
          disso.
        </p>
      </Card>
    </div>
  );
}
