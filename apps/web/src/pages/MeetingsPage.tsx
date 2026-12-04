import { useApi } from "@dougbot/client";
import { Button, Icon, PageHeader, Tabs } from "@dougbot/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useOrg } from "@/components/org-context";
import { ACTIVE_STATES, PLATFORM_NAMES, SESSION_STATUS_NAMES } from "@/meetings/hub-format";
import { InsightsTab } from "@/meetings/InsightsTab";
import { LibraryTab } from "@/meetings/LibraryTab";
import { UpcomingTab } from "@/meetings/UpcomingTab";
import "./meetings.css";

type HubTab = "upcoming" | "library" | "insights";

/**
 * Reuniões (docs/adr/doug-0127-meetings-hub.md): the call the bot is in now, the person's upcoming meetings, the
 * transcripts and minutes, and the numbers of them. Project boards stay in Tarefas and Quadros, never here.
 */
export function MeetingsPage({ tab, onTab }: { tab: HubTab; onTab: (tab: HubTab) => void }) {
  return (
    <div className="page page--full mh">
      <PageHeader title="Reuniões" meta="Agenda, transcrições e atas das chamadas com o Doug" />
      <ActiveCallBanner />
      <div className="tabs-bar">
        <Tabs
          value={tab}
          onValueChange={onTab}
          label="Reuniões"
          items={[
            { value: "upcoming", label: "Próximas" },
            { value: "library", label: "Transcrições & Atas" },
            { value: "insights", label: "Insights" },
          ]}
        >
          {null}
        </Tabs>
      </div>
      <div className="mh-body">
        {tab === "upcoming" && <UpcomingTab />}
        {tab === "library" && <LibraryTab />}
        {tab === "insights" && <InsightsTab />}
      </div>
    </div>
  );
}

/** The call the meeting bot is in right now, with a way to take it out. */
function ActiveCallBanner() {
  const api = useApi();
  const { org } = useOrg();
  const qc = useQueryClient();
  const [left, setLeft] = useState<string | null>(null);
  const list = useQuery({
    queryKey: ["meetings", org.id, "list"],
    enabled: Boolean(api.meetings),
    queryFn: () => api.meetings!.list(org.id, { limit: 10 }),
    refetchInterval: 8_000,
  });
  const leave = useMutation({
    mutationFn: (sessionId: string) => api.meetings!.leave(org.id, sessionId),
    onSuccess: (s) => {
      setLeft(s.id);
      qc.invalidateQueries({ queryKey: ["meetings", org.id] });
    },
  });
  const active = (list.data?.sessions ?? []).filter((s) => ACTIVE_STATES.has(s.status));
  if (active.length === 0) return null;
  return (
    <div className="mh-live" role="status">
      {active.map((s) => (
        <div key={s.id} className="mh-live__row">
          <span className="mh-live__dot" aria-hidden="true" />
          <Icon name="sound" />
          <span className="mh-live__title">
            {s.title || s.urlLabel}
            <span className="mh-muted">
              {" "}
              · {PLATFORM_NAMES[s.platform]} · {SESSION_STATUS_NAMES[s.status] ?? s.status}
            </span>
          </span>
          <Button
            size="sm"
            variant="danger"
            disabled={s.status === "leaving" || left === s.id}
            loading={leave.isPending && leave.variables === s.id}
            onClick={() => leave.mutate(s.id)}
          >
            Sair da reunião
          </Button>
        </div>
      ))}
    </div>
  );
}
