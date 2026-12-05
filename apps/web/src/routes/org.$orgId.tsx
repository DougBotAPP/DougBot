import { keys, useBoot, useMe } from "@dougbot/client";
import { membershipIn, settingUp } from "@dougbot/client/lib/guards";
import { can } from "@dougbot/client/lib/permissions";
import { labShape } from "@dougbot/client/lib/simple-mode";
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Outlet, redirect, useNavigate, useRouterState } from "@tanstack/react-router";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { requireUserIn } from "@/app/guards";
import { usePageTextSize } from "@/chat/look";
import { AiLimitNotices } from "@/components/AiLimitNotices";
import { useFollowPickedAgent } from "@/components/AppIconPicker";
import { JevCourtesyBanner } from "@/components/ai/JevCourtesyBanner";
import { Arrival } from "@/components/arrival/Arrival";
import { FeedbackHost } from "@/components/arrival/FeedbackDialog";
import { ArtifactViewerProvider } from "@/components/artifacts/ArtifactViewer";
import { ConnectAiProvider } from "@/components/ConnectAi";
import { ComputerDialogProvider } from "@/components/computer/ComputerDialog";
import { MenuBarActions } from "@/components/DesktopMenus";
import { DesktopTitleBar } from "@/components/DesktopTitleBar";
import { DesktopDragStrip } from "@/components/DesktopWindow";
import { DetailsHost } from "@/components/DetailsHost";
import { BootSplash } from "@/components/DougScreens";
import { HouseTextsNotice } from "@/components/HouseTexts";
import { InviteDialogProvider } from "@/components/invite/InviteDialog";
import { LeaveChannelDialog } from "@/components/LeaveChannelDialog";
import { RefetchBar } from "@/components/Loading";
import { LabSidebar, PageRail } from "@/components/lab/LabShell";
import { MacAppOutdatedBanner } from "@/components/MacAppOutdated";
import { OutageNotices } from "@/components/MachineOutages";
import { NavDrawerProvider, NavScrim, ShellBar } from "@/components/NavDrawer";
import { NoticeIsland } from "@/components/NoticeIsland";
import { PushOpens } from "@/components/NotificationOpen";
import { NotMember } from "@/components/NotMember";
import { NewAgentProvider } from "@/components/new-agent/NewAgentDialog";
import { OrgProvider } from "@/components/org-context";
import { TabLinkBridge } from "@/components/PageBits";
import { PlacesTabBar } from "@/components/Places";
import { RemoveMemberProvider } from "@/components/RemoveMember";
import { ServerOutdatedBanner } from "@/components/ServerOutdated";
import { ghostOnScreen, ShellGhost } from "@/components/ShellGhost";
import { SidebarResizer } from "@/components/SidebarResizer";
import { DeletingBanner, HoldBanner, SuspendedScreen, UpdatingBanner } from "@/components/Standing";
import { isPaletteShortcut } from "@/components/shell-events";
import { useWebPushClear, useWebPushRefresh } from "@/components/WebPush";
import { ComputerSetupNotice } from "@/components/WorkspaceComputer";
import { HeaderSearchProvider } from "@/hooks/useWorkspaceSearch";
import { useServerLocale } from "@/i18n";
import { inDesktopApp } from "@/lib/desktop";
import { notePlace } from "@/lib/return-to";
import { rememberPlace, showWorkspace } from "@/lib/start";
import { STORAGE_KEYS, storage } from "@/lib/storage";
import { markFirstRows } from "@/lib/vitals";
import { LiveVoiceProvider } from "@/live-voice/LiveVoice";
import { RealtimeProvider } from "@/realtime/context";

/** A live file's own page (`org.$orgId.drive_.$fileId`): `/org/<org>/drive/<file>`. */
const LIVE_FILE_PATH = /\/drive\/[^/]+\/?$/;
/** That page presenting (`?present`): the slide takes the window, the sidebar steps aside (ADR 0196 §9). */
const PRESENTING = /[?&]present=(true|1)(&|$)/;

const LazySidebar = lazy(() => import("@/components/Sidebar").then((m) => ({ default: m.Sidebar })));
const LazyCommandMenu = lazy(() => import("@/components/CommandMenu").then((m) => ({ default: m.CommandMenu })));

/** Mounts the ⌘K palette bundle only after the shortcut or palette event fires. */
function PaletteHost() {
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    if (loaded) return;
    const onKey = (e: KeyboardEvent) => {
      if (!isPaletteShortcut(e)) return;
      e.preventDefault();
      setLoaded(true);
    };
    const onOpen = () => setLoaded(true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("agentes:palette", onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("agentes:palette", onOpen);
    };
  }, [loaded]);
  if (!loaded) return null;
  return (
    <Suspense fallback={null}>
      <LazyCommandMenu initialOpen />
    </Suspense>
  );
}

/** The workspace shell of an organization: sidebar + page, and its WebSocket. */
export const Route = createFileRoute("/org/$orgId")({
  beforeLoad: async ({ context, location, params }) => {
    const me = await requireUserIn(context, location.href, params.orgId);
    const membership = membershipIn(me, params.orgId);
    if (!membership && storage.get(STORAGE_KEYS.lastOrg) === params.orgId) {
      storage.remove(STORAGE_KEYS.lastOrg);
    }
    // Back from its plan (`org.$orgId.onboarding.tsx`, ADR 0079) goes on to the onboarding with what it brings back.
    if (membership && settingUp(membership) && location.pathname !== `/org/${params.orgId}/onboarding`)
      throw redirect({ to: "/onboarding" });
    return { me, membership };
  },
  component: OrgLayout,
  // Opening the workspace takes a moment (the session check): the sky rises meanwhile. In the desktop app, whose cover
  // already played the opening, the workspace's skeleton stands there at once instead (docs/adr/doug-0055-redesign-
  // vidro.md, "Abrir leve"): never an empty window between the cover and the workspace, and never a second Doug.
  pendingComponent: WorkspacePending,
  ...(inDesktopApp() ? { pendingMs: 0, pendingMinMs: 0 } : {}),
});

function WorkspacePending() {
  return inDesktopApp() ? <ShellGhost /> : <BootSplash />;
}

function OrgLayout() {
  const loaded = Route.useRouteContext();
  const { orgId } = Route.useParams();
  // The cached person, so a new logo or workspace name shows at once, not at the next navigation.
  const me = useMe().data ?? loaded.me;
  const membership = membershipIn(me, orgId);
  useBoot(membership ? orgId : "");
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!membership) return;
    const hasRows = () =>
      Boolean(
        (queryClient.getQueryData<unknown[]>(keys.channels(orgId))?.length ?? 0) > 0 ||
          (queryClient.getQueryData<unknown[]>(keys.dms(orgId))?.length ?? 0) > 0,
      );
    if (hasRows()) {
      markFirstRows();
      return;
    }
    const off = queryClient.getQueryCache().subscribe(() => {
      if (!hasRows()) return;
      markFirstRows();
      off();
    });
    return off;
  }, [membership, orgId, queryClient]);
  const path = useRouterState({ select: (s) => s.location.pathname });
  const href = useRouterState({ select: (s) => s.location.href });
  // "Criar agente" is a focused flow with its own rail: no sidebar while it's open (admins only; others see why not).
  // A live file's page is a page of the app with the sidebar (ADR 0199), but presenting takes the whole window.
  const focused =
    (/\/agents\/new\/?$/.test(path) && can(membership, "create_agents")) ||
    (LIVE_FILE_PATH.test(path) && PRESENTING.test(href));
  // Notifications in this browser (ADR 0071), when already on: the server hears of them again, quietly.
  useWebPushRefresh(me.user.id);
  useServerLocale(me.user);
  // …and the ones it still shows for what was already read elsewhere close.
  useWebPushClear();
  usePageTextSize(membership?.chatPrefs);
  // An agent picked as the app icon follows its name and look in its workspace (ADR 0179).
  useFollowPickedAgent(orgId);
  useEffect(() => {
    if (!membership) {
      if (storage.get(STORAGE_KEYS.lastOrg) === orgId) storage.remove(STORAGE_KEYS.lastOrg);
      return;
    }
    storage.set(STORAGE_KEYS.lastOrg, membership.id);
    // Where "Onde você parou" opens, and the workspace on screen: its bare address now means Início (ADR 0108).
    showWorkspace(membership.id);
    rememberPlace(membership.id, path);
  }, [membership, orgId, path]);
  // Where "Criar agente" and the other flows go back to when left.
  useEffect(() => notePlace(href), [href]);
  // A workspace shown as being deleted that leaves `GET /me` was deleted for good: on to the person's start.
  const closing = useRef<string | null>(null);
  if (membership) closing.current = membership.deletion ? orgId : null;
  const gone = !membership && closing.current === orgId;
  // A workspace on screen that leaves `GET /me` otherwise: they were taken out of it (`membership_revoked`).
  const shown = useRef<{ id: string; name: string } | null>(null);
  if (membership) shown.current = { id: orgId, name: membership.name };
  const removedFrom = !membership && shown.current?.id === orgId ? shown.current.name : null;
  const navigate = useNavigate();
  useEffect(() => {
    if (gone) void navigate({ to: "/", replace: true });
  }, [gone, navigate]);
  // A workspace its owner reset (`org.reset` reads `GET /me` again) is theirs to set up again, as opening it would be.
  const restart = Boolean(membership && settingUp(membership)) && path !== `/org/${orgId}/onboarding`;
  useEffect(() => {
    if (restart) void navigate({ to: "/onboarding", replace: true });
  }, [restart, navigate]);
  // The lab's shape (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26): the conversations on the left, the pages
  // in a slim rail on the right, flat panes. Everyone's by default; Modo Dev keeps the full sidebar, and so does a
  // personal workspace (its own simpler sidebar, ADR 0159) and a server from before the choice (`showsAdvanced`).
  const lab = labShape(membership);
  useEffect(() => {
    const root = document.documentElement;
    if (lab) root.dataset.shape = "lab";
    else delete root.dataset.shape;
    return () => {
      delete root.dataset.shape;
    };
  }, [lab]);
  // Taking the skeleton's place (ShellGhost): what fills the panels fades up over its shapes, the conversations first.
  const [arrives] = useState(ghostOnScreen);
  // Outside the shell the app's window has no title bar: the page's top drags it.
  const strip = inDesktopApp() && <DesktopDragStrip />;

  if (gone) return strip || null;
  if (!membership) return <NotMember me={me} orgId={orgId} removedFrom={removedFrom} strip={strip} />;

  // Suspended: its own screen, the socket still open so lifting it brings the workspace back at once.
  if (membership.standing?.state === "suspended") {
    return (
      <OrgProvider org={membership} me={me}>
        <RealtimeProvider orgId={membership.id}>
          {strip}
          <SuspendedScreen org={membership} me={me} />
        </RealtimeProvider>
      </OrgProvider>
    );
  }

  return (
    <OrgProvider org={membership} me={me}>
      <RealtimeProvider orgId={membership.id}>
        <TabLinkBridge orgId={membership.id} />
        <HeaderSearchProvider>
          <ArtifactViewerProvider>
            <NavDrawerProvider>
              {inDesktopApp() && <DesktopTitleBar />}
              {inDesktopApp() && <MenuBarActions orgId={membership.id} />}
              {/* One invite dialog for the workspace (ADR 0090): the menu, ⌘K, Members and a channel open it. */}
              <InviteDialogProvider>
                <RemoveMemberProvider>
                  {/* Connect AI for every page, and over the new agent's dialog (ADR 0164), which sits under it. */}
                  <ConnectAiProvider>
                    {/* One new agent's dialog for every way in (ADR 0164): the sidebar, the pages and the menus. */}
                    <NewAgentProvider>
                      <div className="shell" data-shape={lab ? "lab" : undefined} data-arrives={arrives || undefined}>
                        <RefetchBar />
                        <PaletteHost />
                        <LeaveChannelDialog />
                        {!focused && (
                          <>
                            <NavScrim />
                            {lab ? (
                              <LabSidebar />
                            ) : (
                              <Suspense fallback={null}>
                                <LazySidebar />
                              </Suspense>
                            )}
                            {/* Its edge: dragged, the sidebar's width (the owner, 28 November 2026). */}
                            <SidebarResizer shape={lab ? "lab" : "classic"} />
                            <ShellBar />
                            <PlacesTabBar />
                          </>
                        )}
                        {/* The work area: notices on top (agents paused, the workspace's computer on its way, a computer
                    the agents run on went offline), then the page. Being deleted, it reads as ever under one line that
                    says so (ADR 0088 §7), in the Criar agente flow too: its work stopped, nothing else is news. */}
                        <div className={focused ? "shell__work shell__work--bare" : "shell__work"}>
                          {membership.deletion && <DeletingBanner />}
                          {!focused && !membership.deletion && (
                            <>
                              <UpdatingBanner />
                              <ServerOutdatedBanner />
                              <MacAppOutdatedBanner />
                              <JevCourtesyBanner />
                              <HoldBanner />
                              <ComputerSetupNotice />
                              <HouseTextsNotice />
                              <OutageNotices />
                              <AiLimitNotices />
                            </>
                          )}
                          <div className="shell__pages">
                            {/* Voice rooms and Ouvir (ADR doug-0006): a call goes on while the person moves around. */}
                            <LiveVoiceProvider>
                              <ComputerDialogProvider>
                                <DetailsHost>
                                  <PushOpens />
                                  {/* What reaches me while I'm here, at the top of the work area (ADR 0071 §9). */}
                                  {!focused && <NoticeIsland />}
                                  <Arrival />
                                  <FeedbackHost />
                                  <Outlet />
                                </DetailsHost>
                              </ComputerDialogProvider>
                            </LiveVoiceProvider>
                          </div>
                        </div>
                        {lab && !focused && <PageRail />}
                      </div>
                    </NewAgentProvider>
                  </ConnectAiProvider>
                </RemoveMemberProvider>
              </InviteDialogProvider>
            </NavDrawerProvider>
          </ArtifactViewerProvider>
        </HeaderSearchProvider>
      </RealtimeProvider>
    </OrgProvider>
  );
}
