import { useCentralFollowUps, useDougCentralActivity } from "@dougbot/client";
import { ApiError, useMe } from "@dougbot/client/boot";
import { centralWorkspaces, dougCentralCounts } from "@dougbot/client/lib/doug-central-view";
import { errorCode } from "@dougbot/client/lib/errors";
import { Button, DougTileLogo, Segmented, SettingNote, Skeleton } from "@dougbot/ui";
import { useNavigate } from "@tanstack/react-router";
import { lazy, Suspense, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { DispatchResults, type DispatchShown, GlobalCommand } from "@/components/doug-central/GlobalCommand";
import { CentralHeader } from "@/components/doug-central/Header";
import { HERE, type RemoteDoug, useCentralModel } from "@/components/doug-central/model";
import { DougCentralOffer } from "@/components/doug-central/Offer";
import { Roster } from "@/components/doug-central/Roster";
import { Triage, type TriageTab } from "@/components/doug-central/Triage";
import { useToast } from "@/lib/toast";
import "./doug-central.css";
import "./central-tools.css";

const LazyBriefingDialog = lazy(() =>
  import("@/components/doug-central/Briefing").then((m) => ({ default: m.BriefingDialog })),
);
const LazyCouncil = lazy(() => import("@/components/doug-central/Council").then((m) => ({ default: m.Council })));
const LazyDay = lazy(() => import("@/components/doug-central/Day").then((m) => ({ default: m.Day })));
const LazyDougChat = lazy(() => import("@/components/doug-central/DougChat").then((m) => ({ default: m.DougChat })));
const openRemoteWorkspace = (
  api: ReturnType<typeof useApi>,
  doug: RemoteDoug,
  t: ReturnType<typeof useTranslation>["t"],
) =>
  void import("@/components/WorkspaceSwitcher").then((m) => m.openElsewhere(api, doug.group, doug.orgId, doug.name, t));

type CentralView = "overview" | "day" | "council";

/**
 * Doug Central (docs/adr/doug-0212-doug-central.md, addendum 2026-12-18): the person's Dougs over every workspace in
 * one place. Their live pulse, one triage of what waits on them, a box that writes to one Doug, several or all, and
 * each Doug's conversation without leaving (`?ws=`). Outside any workspace's shell: nothing here is one workspace's.
 */
export function DougCentralPage({
  ws,
  onWs,
  view,
  onView,
}: {
  ws: string | null;
  onWs: (orgId: string | null) => void;
  view: CentralView;
  onView: (view: CentralView) => void;
}) {
  const { t } = useTranslation();
  const me = useMe().data;
  const supported = Boolean(me?.dougCentral);
  const { overview, merged, remote, prefs } = useCentralModel(supported);
  const activity = useDougCentralActivity(supported && Boolean(merged) && view === "overview");
  const navigate = useNavigate();
  const api = useApi();
  const toast = useToast();
  const [tab, setTab] = useState<TriageTab>("decisions");
  const [listening, setListening] = useState(false);
  const [results, setResults] = useState<DispatchShown | null>(null);
  const [councilMounted, setCouncilMounted] = useState(view === "council");
  useEffect(() => {
    if (view === "council") setCouncilMounted(true);
  }, [view]);

  const enter = (orgId: string) => void navigate({ to: "/org/$orgId", params: { orgId } });
  const openRemote = (doug: RemoteDoug) => openRemoteWorkspace(api, doug, t);
  const workspaces = merged?.workspaces ?? [];
  const decisions = merged?.decisions ?? [];
  const followUps = useCentralFollowUps(workspaces, HERE);
  const chatting = ws ? workspaces.find((w) => w.orgId === ws) : undefined;

  // Live voice is the workspace's own (its key, its voice): the Doug's conversation there starts the call.
  const voice = (orgId: string | null) => {
    const w = orgId ? workspaces.find((x) => x.orgId === orgId) : undefined;
    if (!w) {
      toast.show(t("dougCentral.composer.voicePick"), "info");
      return;
    }
    if (!w.doug?.dmChannelId || !w.canTalk) {
      toast.show(t("dougCentral.composer.voiceUnavailable"), "warning");
      return;
    }
    void navigate({
      to: "/org/$orgId/dm/agent/$agentId",
      params: { orgId: w.orgId, agentId: w.doug.agentId },
      search: { call: w.doug.dmChannelId },
    });
  };

  if (!me) return null;
  const notOnServer =
    !supported ||
    errorCode(overview.error) === "doug_central.off" ||
    (overview.error instanceof ApiError && overview.error.status === 404);
  const counts = dougCentralCounts(merged ?? undefined, activity.data);
  // A workspace from the desktop switcher can have the same id on another account or server.
  const memberships = new Set(centralWorkspaces(me).map((w) => w.id));
  const local = new Map(
    workspaces
      .filter((w) => w.source === HERE && memberships.has(w.orgId) && w.standing !== "suspended")
      .map((w) => [w.orgId, w]),
  );
  const offerCard =
    prefs && !prefs.enabled && !prefs.offerDismissed && memberships.size >= 2 ? (
      <DougCentralOffer variant="card" workspaces={memberships.size} />
    ) : null;

  return (
    <div className="dgc" data-chat={chatting ? "" : undefined} data-view={view}>
      <div className="dgc__page">
        <CentralHeader
          workspaces={workspaces}
          remote={remote}
          onEnter={enter}
          onRemote={openRemote}
          onListen={() => setListening(true)}
        >
          {!notOnServer && merged && !chatting && (
            <Segmented
              className="dgc-head__views"
              label={t("dougCentral.title")}
              value={view}
              onValueChange={onView}
              options={[
                { value: "overview", label: t("centralTools.overview") },
                { value: "day", label: t("centralTools.day") },
                { value: "council", label: t("centralTools.council") },
              ]}
            />
          )}
        </CentralHeader>
        {!notOnServer && merged && overview.isError && (
          <SettingNote
            icon="alert"
            live
            action={
              <Button size="sm" onClick={() => void overview.refetch()}>
                {t("dougCentral.retry")}
              </Button>
            }
          >
            {t("dougCentral.loadFailed")}
          </SettingNote>
        )}
        {!notOnServer && merged && !chatting && (view === "council" || councilMounted) && (
          <Suspense fallback={null}>
            <LazyCouncil key={`council:${me.user.id}`} enabled={view === "council"} workspaces={local} />
          </Suspense>
        )}
        {notOnServer ? (
          <CentralState
            title={t("dougCentral.notOnServer")}
            action={<Button onClick={() => void navigate({ to: "/" })}>{t("dougCentral.chat.back")}</Button>}
          />
        ) : overview.isPending ? (
          <div className="dgc__loading" aria-busy="true">
            <span className="ac-visually-hidden">{t("dougCentral.loading")}</span>
            <div className="dgc-roster__list">
              <Skeleton height={84} />
              <Skeleton height={84} />
              <Skeleton height={84} />
              <Skeleton height={84} />
            </div>
            <Skeleton height={240} />
          </div>
        ) : !merged ? (
          <CentralState
            title={t("dougCentral.loadFailed")}
            action={
              <Button icon="refresh" onClick={() => void overview.refetch()}>
                {t("dougCentral.retry")}
              </Button>
            }
          />
        ) : chatting ? (
          <Suspense fallback={null}>
            <LazyDougChat
              workspace={chatting}
              workspaces={workspaces}
              onSwitch={(orgId) => onWs(orgId)}
              onBack={() => onWs(null)}
              onEnter={enter}
            />
          </Suspense>
        ) : view === "day" ? (
          <Suspense fallback={null}>
            <LazyDay key={me.user.id} workspaces={local} />
          </Suspense>
        ) : (
          view === "overview" && (
            <>
              {offerCard}
              <Roster
                workspaces={workspaces}
                remote={remote}
                activeOrgId={ws}
                onTalk={(orgId) => onWs(orgId)}
                onEnter={enter}
                onRemote={openRemote}
              />
              {results && (
                <DispatchResults
                  shown={results}
                  workspaces={workspaces}
                  onOpenChat={(orgId) => onWs(orgId)}
                  onClose={() => setResults(null)}
                />
              )}
              <Triage
                followUps={followUps}
                decisions={decisions}
                workspaces={workspaces}
                unavailable={counts.unavailable}
                tab={tab}
                onTab={setTab}
                activityCounts={activity.data ? { inProgress: counts.inProgress, done: counts.done } : null}
                onTalk={(orgId) => onWs(orgId)}
              />
            </>
          )
        )}
      </div>
      {!notOnServer && merged && !chatting && (
        <div className="dgc__dock" hidden={view !== "overview"}>
          <GlobalCommand workspaces={workspaces} onResults={setResults} onVoice={voice} />
        </div>
      )}
      {listening && (
        <Suspense fallback={null}>
          <LazyBriefingDialog
            onClose={() => setListening(false)}
            onGoTo={(orgId) => {
              setListening(false);
              onWs(orgId);
            }}
          />
        </Suspense>
      )}
    </div>
  );
}

/** A whole-page state (an older server, a failed read): the mark, the words and the way on. */
function CentralState({ title, action }: { title: string; action: React.ReactNode }) {
  return (
    <div className="dgc-empty dgc-empty--page" role="status">
      <span className="dgc-empty__mark vd-card" aria-hidden="true">
        <DougTileLogo color="green" size={40} />
      </span>
      <p>{title}</p>
      <div className="dgc-empty__acts">{action}</div>
    </div>
  );
}
