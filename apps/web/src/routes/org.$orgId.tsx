import { keys, labShape, type Me, useBoot, useMe } from "@dougbot/client/boot";
import { accentColors, paletteColors } from "@dougbot/client/lib/appearance";
import { simpleModeOf } from "@dougbot/client/lib/chat-look";
import { membershipIn, settingUp } from "@dougbot/client/lib/guards";
import { can } from "@dougbot/client/lib/permissions";
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Outlet, redirect, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  lazy,
  type ReactNode,
  type RefObject,
  Suspense,
  useEffect,
  useInsertionEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { requireUserIn } from "@/app/guards";
import { conversationReady, KeptChannels } from "@/chat/channel-keep-alive";
import { usePageTextSize } from "@/chat/page-text-size";
import { ArtifactViewerProvider } from "@/components/artifacts/artifact-viewer-context";
import { ConnectAiProvider } from "@/components/ConnectAiProvider";
import { ComputerDialogProvider } from "@/components/computer/ComputerDialogProvider";
import { DetailsHost } from "@/components/DetailsHost";
import { InviteDialogProvider } from "@/components/invite/InviteDialog";
import type { LeavingChannel } from "@/components/LeaveChannelDialog";
import { RefetchBar } from "@/components/LoadingPrimitives";
import { LayoutContext, useCustomLayout, useLayoutEditor } from "@/components/lab/custom-layout";
import { railClass } from "@/components/lab/rail-class";
import { NavDrawerProvider, NavScrim, ShellBar, useNavDrawer } from "@/components/NavDrawer";
import { NewAgentProvider } from "@/components/new-agent/NewAgentDialog";
import { OrgProvider } from "@/components/org-context";
import { PlacesTabBar } from "@/components/PlacesTabBar";
import { RemoveMemberProvider } from "@/components/RemoveMember";
import { ghostOnScreen, ShellGhost } from "@/components/ShellGhost";
import { SidebarResizer } from "@/components/SidebarResizer";
import { isPaletteShortcut, RAIL_SETUP_EVENT } from "@/components/shell-events";
import { useWebPushClear, useWebPushRefresh } from "@/components/web-push-hooks";
import { DeferredHeaderSearchProvider } from "@/hooks/DeferredHeaderSearchProvider";
import { useServerLocale } from "@/i18n";
import { useAfterBoot } from "@/lib/after-boot";
import { inDesktopApp } from "@/lib/desktop-env";
import { isTextFocusTarget, useDomFlag } from "@/lib/dom-flag";
import { inExtension } from "@/lib/extension-env";
import { allReady, readyLazy } from "@/lib/ready-lazy";
import { notePlace } from "@/lib/return-to";
import { rememberNonSettings } from "@/lib/settings-return";
import { rememberPlace, showWorkspace } from "@/lib/start";
import { STORAGE_KEYS, storage } from "@/lib/storage";
import { useTheme } from "@/lib/theme";
import { markFirstRows } from "@/lib/vitals";
import { DeferredLiveVoiceProvider } from "@/live-voice/DeferredLiveVoiceProvider";
import { DeferredRealtimeProvider } from "@/realtime/DeferredRealtimeProvider";

/** A live file's own page (`org.$orgId.drive_.$fileId`): `/org/<org>/drive/<file>`. */
const LIVE_FILE_PATH = /\/drive\/[^/]+\/?$/;
/** That page presenting (`?present`): the slide takes the window, the sidebar steps aside (ADR 0196 §9). */
const PRESENTING = /[?&]present=(true|1)(&|$)/;

const LazySidebar = lazy(() => import("@/components/Sidebar").then((m) => ({ default: m.Sidebar })));
const LazyLabSidebar = readyLazy(() => import("@/components/lab/LabShell").then((m) => ({ default: m.LabSidebar })));
/** DEV has its own list in the conversations' place (docs/adr/doug-0217-dev-area.md). */
const DEV_PATH = /^\/org\/[^/]+\/dev\/?$/;
const LazyDevSidebar = lazy(() => import("@/components/dev/DevSidebar").then((m) => ({ default: m.DevSidebar })));
const LazyPageRail = readyLazy(() => import("@/components/lab/LabShell").then((m) => ({ default: m.PageRail })));
const LazyLayoutPanel = lazy(() => import("@/components/lab/LabShell").then((m) => ({ default: m.LayoutPanel })));
const LazyRailSetup = lazy(() => import("@/components/lab/LabShell").then((m) => ({ default: m.RailSetup })));
const LazyCommandMenu = lazy(() => import("@/components/CommandMenu").then((m) => ({ default: m.CommandMenu })));
const LazyTabLinkBridge = lazy(() => import("@/components/PageBits").then((m) => ({ default: m.TabLinkBridge })));
const LazyLeaveChannelDialog = lazy(() =>
  import("@/components/LeaveChannelDialog").then((m) => ({ default: m.LeaveChannelDialog })),
);
const LazyDesktopTitleBar = lazy(() =>
  import("@/components/DesktopTitleBar").then((m) => ({ default: m.DesktopTitleBar })),
);
const LazyMenuBarActions = lazy(() => import("@/components/DesktopMenus").then((m) => ({ default: m.MenuBarActions })));
const LazyDesktopDragStrip = lazy(() =>
  import("@/components/DesktopWindow").then((m) => ({ default: m.DesktopDragStrip })),
);
const LazyNotMember = lazy(() => import("@/components/NotMember").then((m) => ({ default: m.NotMember })));
const LazySuspendedScreen = lazy(() => import("@/components/Standing").then((m) => ({ default: m.SuspendedScreen })));
const LazyDeletingBanner = lazy(() => import("@/components/Standing").then((m) => ({ default: m.DeletingBanner })));
const LazyShellTopBanners = lazy(() =>
  import("@/components/ShellDeferredBanners").then((m) => ({ default: m.ShellTopBanners })),
);
const LazyDougCentralOffer = lazy(() =>
  import("@/components/doug-central/Offer").then((m) => ({ default: m.DougCentralOfferHost })),
);
const LazyShellWorkOverlays = lazy(() =>
  import("@/components/ShellDeferredBanners").then((m) => ({ default: m.ShellWorkOverlays })),
);

/** Mounts LabSidebar immediately on desktop and only once the mobile drawer opens on compact viewports. */
function OrgLabSidebarSlot() {
  const drawer = useNavDrawer();
  const custom = useCustomLayout();
  const dev = useRouterState({ select: (s) => DEV_PATH.test(s.location.pathname) });
  if (drawer?.compact && !drawer.open) return null;
  return (
    <Suspense fallback={drawer?.compact ? null : <nav className="sidebar lab-side" aria-hidden="true" />}>
      {dev && !custom?.editing ? <LazyDevSidebar /> : <LazyLabSidebar />}
    </Suspense>
  );
}

/** Keyed columns keep the conversation and the sidebar mounted when the keyboard order changes. */
function WorkspaceColumns({
  orgId,
  lab,
  focused,
  shellRef,
  children,
}: {
  orgId: string;
  lab: boolean;
  focused: boolean;
  shellRef: RefObject<HTMLDivElement | null>;
  children: ReactNode;
}) {
  const editor = useLayoutEditor(orgId);
  const compact = useNavDrawer()?.compact;
  const wide = lab && !compact && !focused;
  const { layout, editing } = editor;
  const chatRight = wide && layout.chatSide === "right";
  const railLeft = layout.railSide === "left";
  useLayoutEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;
    if (wide && railLeft) shell.setAttribute("data-rail-side", "left");
    else shell.removeAttribute("data-rail-side");
    return () => shell.removeAttribute("data-rail-side");
  }, [shellRef, wide, railLeft]);
  useLayoutEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;
    shell.toggleAttribute("data-layout-editing", wide && editing);
    return () => shell.removeAttribute("data-layout-editing");
  }, [shellRef, wide, editing]);
  const side =
    !focused &&
    (lab ? (
      <OrgLabSidebarSlot key="side" />
    ) : (
      <Suspense key="side" fallback={null}>
        <LazySidebar />
      </Suspense>
    ));
  const rail = wide && (
    <Suspense key="rail" fallback={<nav className={railClass(layout)} aria-hidden="true" />}>
      <LazyPageRail />
    </Suspense>
  );
  const edge = !focused && <SidebarResizer key="edge" shape={lab ? "lab" : "classic"} />;
  const work = (
    <div key="work" className={focused ? "shell__work shell__work--bare" : "shell__work"}>
      {wide && editing && (
        <Suspense fallback={null}>
          <LazyLayoutPanel />
        </Suspense>
      )}
      {children}
    </div>
  );
  return (
    <LayoutContext.Provider value={wide ? editor : null}>
      {!focused && (
        <>
          <NavScrim />
          <ShellBar />
          <PlacesTabBar />
        </>
      )}
      {[
        railLeft && rail,
        !chatRight && side,
        !chatRight && edge,
        work,
        chatRight && edge,
        chatRight && side,
        !railLeft && rail,
      ]}
    </LayoutContext.Provider>
  );
}

/** Loads and mounts the leave-channel confirmation dialog only once triggered. */
function LeaveChannelHost() {
  const [initial, setInitial] = useState<LeavingChannel | null>(null);
  useEffect(() => {
    if (initial) return;
    const onAsk = (e: Event) => setInitial((e as CustomEvent<LeavingChannel>).detail);
    window.addEventListener("dougbot:channel-leave", onAsk);
    return () => window.removeEventListener("dougbot:channel-leave", onAsk);
  }, [initial]);
  if (!initial) return null;
  return (
    <Suspense fallback={null}>
      <LazyLeaveChannelDialog initialChannel={initial} />
    </Suspense>
  );
}

/** "Personalizar a barra lateral", from the rail's "…" (`openRailSetup`): kept here, over a rail it redraws. */
function RailSetupHost() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onAsk = () => setOpen(true);
    window.addEventListener(RAIL_SETUP_EVENT, onAsk);
    return () => window.removeEventListener(RAIL_SETUP_EVENT, onAsk);
  }, []);
  if (!open) return null;
  return (
    <Suspense fallback={null}>
      <LazyRailSetup onClose={() => setOpen(false)} />
    </Suspense>
  );
}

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
    window.addEventListener("dougbot:palette", onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("dougbot:palette", onOpen);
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
  // Synchronous with the person in the cache (`requireUserIn`): a switch between workspaces waits for no turn.
  beforeLoad: ({ context, location, params }) => {
    const opened = (me: Me) => {
      const membership = membershipIn(me, params.orgId);
      if (!membership && storage.get(STORAGE_KEYS.lastOrg) === params.orgId) {
        storage.remove(STORAGE_KEYS.lastOrg);
      }
      // Back from its plan (`org.$orgId.onboarding.tsx`, ADR 0079) goes on to the onboarding with what it brings back.
      if (membership && settingUp(membership) && location.pathname !== `/org/${params.orgId}/onboarding`)
        throw redirect({ to: "/onboarding" });
      return { me, membership };
    };
    // The workspace's first screen draws whole, with no skeleton of a page whose code is arriving beside this answer.
    const pages = allReady([conversationReady(location.pathname), LazyLabSidebar.ready(), LazyPageRail.ready()]);
    const me = requireUserIn(context, location.href, params.orgId);
    if (pages) return Promise.all([me, pages]).then(([m]) => opened(m));
    return me instanceof Promise ? me.then(opened) : opened(me);
  },
  component: OrgLayout,
  // Opening the workspace takes a moment (the session check): the sky rises meanwhile. In the desktop app, whose cover
  // already played the opening, the workspace's skeleton stands there at once instead (docs/adr/doug-0055-redesign-
  // vidro.md, "Abrir leve"): never an empty window between the cover and the workspace, and never a second Doug.
  pendingComponent: WorkspacePending,
  pendingMinMs: 0,
  ...(inDesktopApp() ? { pendingMs: 0 } : {}),
});

function WorkspacePending() {
  return <ShellGhost />;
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
  // …and where the settings' "Voltar" goes.
  useEffect(() => rememberNonSettings(href), [href]);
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
  // Keep the same conversations, sessions and page rail in either appearance, including in floating panels.
  const lab = labShape(membership);
  const { resolved } = useTheme();
  const accent = membership?.chatPrefs?.accent;
  const palette = membership?.chatPrefs?.palette;
  const simpleMode = simpleModeOf(membership?.chatPrefs);
  // Install the workspace styles before the sidebar and conversation measure their boxes in layout effects.
  useInsertionEffect(() => {
    const root = document.documentElement;
    root.toggleAttribute("data-simple-mode", simpleMode);
    if (lab) root.dataset.shape = "lab";
    else delete root.dataset.shape;
    return () => {
      root.removeAttribute("data-simple-mode");
      delete root.dataset.shape;
    };
  }, [lab, simpleMode]);
  useInsertionEffect(() => {
    const root = document.documentElement;
    const action = accentColors(accent, resolved);
    const colors = simpleMode ? paletteColors(palette, resolved) : null;
    root.toggleAttribute("data-custom-accent", Boolean(action));
    const tokens: Record<string, string> = {};
    if (action)
      Object.assign(tokens, {
        "--vd-accent": action.fill,
        "--lab-lime-bg": action.fill,
        "--lab-lime-ink": action.ink,
        "--vd-green": action.fill,
        "--vd-on-green": action.ink,
        "--focus-color": action.fill,
      });
    if (colors)
      Object.assign(tokens, {
        "--lab-pane": colors.pane,
        "--lab-ground": colors.pane,
        "--lab-theirs": colors.card,
        "--lab-raised": colors.card,
        "--lab-composer-bg": colors.card,
        "--lab-mine": colors.own,
        "--lab-active": colors.own,
      });
    for (const [name, value] of Object.entries(tokens)) root.style.setProperty(name, value);
    return () => {
      root.removeAttribute("data-custom-accent");
      for (const name of Object.keys(tokens)) root.style.removeProperty(name);
    };
  }, [accent, palette, resolved, simpleMode]);
  // Taking the skeleton's place (ShellGhost): what fills the panels fades up over its shapes, the conversations first.
  const [arrives] = useState(ghostOnScreen);
  const shellRef = useRef<HTMLDivElement>(null);
  const shellActive = !gone && Boolean(membership) && membership?.standing?.state !== "suspended";
  useDomFlag("html", "data-shell", shellActive);
  useDomFlag("html", "data-shell-arrives", shellActive && !simpleMode && arrives);
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-check focus containment on route changes
  useLayoutEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;
    if (!shell.contains(document.activeElement)) shell.removeAttribute("data-text-focus");
  }, [path]);
  // The banners and the overlays come at the first quiet moment after the first screen (`afterBoot`).
  const deferredReady = useAfterBoot();
  // Outside the shell the app's window has no title bar: the page's top drags it.
  const strip = inDesktopApp() && (
    <Suspense fallback={null}>
      <LazyDesktopDragStrip />
    </Suspense>
  );

  if (gone) return strip || null;
  if (!membership) {
    return (
      <Suspense fallback={null}>
        <LazyNotMember me={me} orgId={orgId} removedFrom={removedFrom} strip={strip} />
      </Suspense>
    );
  }

  // Suspended: its own screen, the socket still open so lifting it brings the workspace back at once.
  if (membership.standing?.state === "suspended") {
    return (
      <OrgProvider org={membership} me={me}>
        <DeferredRealtimeProvider orgId={membership.id}>
          {strip}
          <Suspense fallback={null}>
            <LazySuspendedScreen org={membership} me={me} />
          </Suspense>
        </DeferredRealtimeProvider>
      </OrgProvider>
    );
  }

  return (
    <OrgProvider org={membership} me={me}>
      <DeferredRealtimeProvider orgId={membership.id}>
        {inExtension() && (
          <Suspense fallback={null}>
            <LazyTabLinkBridge orgId={membership.id} />
          </Suspense>
        )}
        <DeferredHeaderSearchProvider>
          <ArtifactViewerProvider>
            <NavDrawerProvider>
              {inDesktopApp() && (
                <Suspense fallback={null}>
                  <LazyDesktopTitleBar focused={focused} />
                  <LazyMenuBarActions orgId={membership.id} />
                </Suspense>
              )}
              {/* One invite dialog for the workspace (ADR 0090): the menu, ⌘K, Members and a channel open it. */}
              <InviteDialogProvider>
                <RemoveMemberProvider>
                  {/* Connect AI for every page, and over the new agent's dialog (ADR 0164), which sits under it. */}
                  <ConnectAiProvider>
                    {/* One new agent's dialog for every way in (ADR 0164): the sidebar, the pages and the menus. */}
                    <NewAgentProvider>
                      <div
                        ref={shellRef}
                        className="shell"
                        data-shape={lab ? "lab" : undefined}
                        data-arrives={(!simpleMode && arrives) || undefined}
                        onFocusCapture={(e) => {
                          e.currentTarget.toggleAttribute(
                            "data-text-focus",
                            isTextFocusTarget(e.target instanceof Element ? e.target : null),
                          );
                        }}
                        onBlurCapture={(e) => {
                          const next =
                            e.relatedTarget instanceof Element && e.currentTarget.contains(e.relatedTarget)
                              ? e.relatedTarget
                              : null;
                          e.currentTarget.toggleAttribute("data-text-focus", isTextFocusTarget(next));
                        }}
                      >
                        <RefetchBar />
                        <PaletteHost />
                        <LeaveChannelHost />
                        {lab && <RailSetupHost />}
                        <WorkspaceColumns orgId={membership.id} lab={lab} focused={focused} shellRef={shellRef}>
                          {membership.deletion && (
                            <Suspense fallback={null}>
                              <LazyDeletingBanner />
                            </Suspense>
                          )}
                          {deferredReady && !focused && !membership.deletion && (
                            <Suspense fallback={null}>
                              <LazyShellTopBanners />
                            </Suspense>
                          )}
                          {/* Doug Central's offer, once there are two workspaces to gather (doug-0212 §8). */}
                          {deferredReady && !focused && me.dougCentral?.shouldOffer && (
                            <Suspense fallback={null}>
                              <LazyDougCentralOffer workspaces={me.organizations.length} />
                            </Suspense>
                          )}
                          <div className="shell__pages">
                            {/* Voice rooms and Ouvir (ADR doug-0006): inside ComputerDialogProvider so call tiles can open an agent's computer. */}
                            <ComputerDialogProvider>
                              <DeferredLiveVoiceProvider>
                                <DetailsHost>
                                  {deferredReady && (
                                    <Suspense fallback={null}>
                                      <LazyShellWorkOverlays focused={focused} />
                                    </Suspense>
                                  )}
                                  {/* The last conversations stay mounted beside the page, hidden (chat/channel-keep-alive.tsx). */}
                                  <KeptChannels orgId={membership.id}>
                                    <Outlet />
                                  </KeptChannels>
                                </DetailsHost>
                              </DeferredLiveVoiceProvider>
                            </ComputerDialogProvider>
                          </div>
                        </WorkspaceColumns>
                      </div>
                    </NewAgentProvider>
                  </ConnectAiProvider>
                </RemoveMemberProvider>
              </InviteDialogProvider>
            </NavDrawerProvider>
          </ArtifactViewerProvider>
        </DeferredHeaderSearchProvider>
      </DeferredRealtimeProvider>
    </OrgProvider>
  );
}
