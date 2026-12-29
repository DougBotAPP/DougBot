import { useApi } from "@dougbot/client/boot";
import { Button, Icon, PageHeader, Tabs } from "@dougbot/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, lazy, Suspense, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { ACTIVE_STATES, type MeetingFocus, platformName, sessionStatusName } from "@/meetings/hub-format";
import { UpcomingTab } from "@/meetings/UpcomingTab";
import { useCapture } from "@/meetings/useCapture";
import "./meetings.css";

const InsightsTab = lazy(() => import("@/meetings/InsightsTab").then((m) => ({ default: m.InsightsTab })));
const LibraryTab = lazy(() => import("@/meetings/LibraryTab").then((m) => ({ default: m.LibraryTab })));
const MeetingCaptureDialog = lazy(() =>
  import("@/meetings/MeetingCaptureDialog").then((m) => ({ default: m.MeetingCaptureDialog })),
);
const LiveMeetingProgress = lazy(() =>
  import("@/meetings/MeetingProgress").then((m) => ({ default: m.LiveMeetingProgress })),
);

type HubTab = "upcoming" | "library" | "insights";

/**
 * Reuniões (docs/adr/doug-0127-meetings-hub.md): the call the bot is in now, the person's upcoming meetings, the
 * transcripts and minutes, and the questions and insights across them. A citation or a decision on Insights opens
 * Transcrições & Atas at its line. Project boards stay in Tarefas and Quadros, never here.
 */
export function MeetingsPage({ tab, onTab, session }: { tab: HubTab; session?: string; onTab: (tab: HubTab) => void }) {
  const { t } = useTranslation();
  const [focus, setFocus] = useState<MeetingFocus | null>(
    session ? { sessionId: session, seq: null, excerpt: "", speakerName: null } : null,
  );
  const [recording, setRecording] = useState(false);
  const capture = useCapture();
  const openAt = (next: MeetingFocus) => {
    setFocus(next);
    onTab("library");
  };
  return (
    <div className="page page--full mh">
      <PageHeader
        title={t("meetings.hub.title")}
        meta={t("meetings.hub.meta")}
        actions={
          !capture && (
            <Button icon="mic" onClick={() => setRecording(true)}>
              {t("meetings.capture.action")}
            </Button>
          )
        }
      />
      <ActiveCallBanner />
      {capture && (
        <Suspense fallback={null}>
          <LiveMeetingProgress sessionId={capture.sessionId} />
        </Suspense>
      )}
      <div className="tabs-bar">
        <Tabs
          value={tab}
          onValueChange={(next) => {
            setFocus(null);
            onTab(next);
          }}
          label={t("meetings.hub.title")}
          items={[
            { value: "upcoming", label: t("meetings.hub.tabs.upcoming") },
            { value: "library", label: t("meetings.hub.tabs.library") },
            { value: "insights", label: t("meetings.hub.tabs.insights") },
          ]}
        >
          {null}
        </Tabs>
      </div>
      <div className="mh-body">
        {tab === "upcoming" && <UpcomingTab />}
        {tab === "library" && (
          <Suspense fallback={null}>
            <LibraryTab focus={focus} />
          </Suspense>
        )}
        {tab === "insights" && (
          <Suspense fallback={null}>
            <InsightsTab onOpen={openAt} />
          </Suspense>
        )}
      </div>
      {recording && (
        <Suspense fallback={null}>
          <MeetingCaptureDialog onClose={() => setRecording(false)} />
        </Suspense>
      )}
    </div>
  );
}

/**
 * The call the meeting bot is in right now, with a way to take it out, and the meetings others record. This browser's
 * own recording has its bar on every page.
 */
function ActiveCallBanner() {
  const { t } = useTranslation();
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
  const mine = useCapture()?.sessionId;
  const active = (list.data?.sessions ?? []).filter((s) => ACTIVE_STATES.has(s.status) && s.id !== mine);
  if (active.length === 0) return null;
  return (
    <div className="mh-live" role="status">
      {active.map((s) => (
        <Fragment key={s.id}>
          <div className="mh-live__row">
            <span className="mh-live__dot" aria-hidden="true" />
            <Icon name="sound" />
            <span className="mh-live__title">
              {s.title || s.urlLabel}
              <span className="mh-muted">
                {" "}
                · {platformName(t, s.platform)} ·{" "}
                {s.platform === "computer" && s.status === "leaving"
                  ? t("meetings.capture.saving")
                  : sessionStatusName(t, s.status)}
              </span>
            </span>
            <Button
              size="sm"
              variant="danger"
              disabled={s.status === "leaving" || left === s.id}
              loading={leave.isPending && leave.variables === s.id}
              onClick={() => leave.mutate(s.id)}
            >
              {t(s.platform === "computer" ? "meetings.capture.stop" : "meetings.card.leave")}
            </Button>
          </div>
          <Suspense fallback={null}>
            <LiveMeetingProgress sessionId={s.id} />
          </Suspense>
        </Fragment>
      ))}
    </div>
  );
}
